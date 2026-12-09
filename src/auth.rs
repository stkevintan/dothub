//! Built-in admin password authentication with HMAC-SHA256 signed HttpOnly session cookies.
//! Cookie value format: `<base64url(payload_json)>.<base64url(hmac_sha256)>`

use crate::config::OidcConfig;
use anyhow::{anyhow, Result};
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::http::{header, HeaderMap};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "sw_session";
pub const SESSION_TTL_SECS: i64 = 30 * 24 * 3600; // 30 days

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionKind {
    Password,
    Oidc,
}

fn default_session_kind() -> SessionKind {
    SessionKind::Password
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionPayload {
    email: String,
    #[serde(default = "default_session_kind")]
    kind: SessionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sub: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email_verified: Option<bool>,
    exp: i64,
}

fn signing_key(domain: &[u8], session_secret: &str, admin_password: &str, encryption_key: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(domain);
    h.update(session_secret.as_bytes());
    h.update(b":");
    h.update(admin_password.as_bytes());
    h.update(b":");
    h.update(encryption_key.as_bytes());
    let out = h.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&out);
    key
}

pub fn sign_token(
    domain: &[u8],
    payload_bytes: &[u8],
    session_secret: &str,
    admin_password: &str,
    encryption_key: &str,
) -> String {
    let encoded = URL_SAFE_NO_PAD.encode(payload_bytes);
    let key = signing_key(domain, session_secret, admin_password, encryption_key);
    let mut mac = HmacSha256::new_from_slice(&key).expect("HMAC key");
    mac.update(encoded.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{encoded}.{sig}")
}

pub fn verify_token(
    domain: &[u8],
    raw: &str,
    session_secret: &str,
    admin_password: &str,
    encryption_key: &str,
) -> Option<Vec<u8>> {
    let (encoded, sig_b64) = raw.split_once('.')?;
    let sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let key = signing_key(domain, session_secret, admin_password, encryption_key);
    let mut mac = HmacSha256::new_from_slice(&key).ok()?;
    mac.update(encoded.as_bytes());
    mac.verify_slice(&sig).ok()?;
    URL_SAFE_NO_PAD.decode(encoded).ok()
}

pub fn verify_password(candidate: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let a = Sha256::digest(candidate.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    bool::from(a.ct_eq(&b))
}

pub fn hash_password(password: &str) -> Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    let hash = Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map_err(|e| anyhow!("failed to hash password: {e}"))?;
    Ok(hash.to_string())
}

pub fn verify_password_hash(candidate: &str, phc_hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(phc_hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(candidate.as_bytes(), &parsed)
        .is_ok()
}

struct RateLimiterState {
    entries: HashMap<String, Vec<Instant>>,
    global: Vec<Instant>,
    trusted: HashMap<String, Instant>,
}

/// Sliding-window rate limiter for authentication & first-run setup endpoints.
/// Enforces both a per-client cap and a bounded global failure cap so rotating
/// client keys cannot bypass rate limiting or grow memory without bound, while
/// exempting recently authenticated client keys from the global cap.
pub struct AuthRateLimiter {
    window: Duration,
    trusted_ttl: Duration,
    max_failures: usize,
    global_max_failures: usize,
    max_keys: usize,
    state: Mutex<RateLimiterState>,
}

impl Default for AuthRateLimiter {
    fn default() -> Self {
        Self::with_limits(Duration::from_secs(15 * 60), 10, 30, 1024)
    }
}

impl AuthRateLimiter {
    #[cfg(test)]
    pub fn new(window: Duration, max_failures: usize) -> Self {
        Self::with_limits(window, max_failures, max_failures.saturating_mul(3).max(max_failures), 1024)
    }

    pub fn with_limits(
        window: Duration,
        max_failures: usize,
        global_max_failures: usize,
        max_keys: usize,
    ) -> Self {
        Self {
            window,
            trusted_ttl: Duration::from_secs(24 * 60 * 60),
            max_failures,
            global_max_failures,
            max_keys: max_keys.max(1),
            state: Mutex::new(RateLimiterState {
                entries: HashMap::new(),
                global: Vec::new(),
                trusted: HashMap::new(),
            }),
        }
    }

    pub fn check(&self, key: &str) -> std::result::Result<(), u64> {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        state
            .global
            .retain(|t| now.saturating_duration_since(*t) < self.window);

        if let Some(times) = state.entries.get_mut(key) {
            times.retain(|t| now.saturating_duration_since(*t) < self.window);
            if times.is_empty() {
                state.entries.remove(key);
            } else if times.len() >= self.max_failures {
                let oldest = times[0];
                let retry_after = self
                    .window
                    .saturating_sub(now.saturating_duration_since(oldest))
                    .as_secs()
                    .max(1);
                return Err(retry_after);
            }
        }

        if state.global.len() >= self.global_max_failures {
            let is_trusted = match state.trusted.get(key).copied() {
                Some(ts) if now.saturating_duration_since(ts) < self.trusted_ttl => true,
                Some(_) => {
                    state.trusted.remove(key);
                    false
                }
                None => false,
            };
            if !is_trusted {
                let oldest = state.global[0];
                let retry_after = self
                    .window
                    .saturating_sub(now.saturating_duration_since(oldest))
                    .as_secs()
                    .max(1);
                return Err(retry_after);
            }
        }
        Ok(())
    }

    pub fn record_failure(&self, key: &str) {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        state
            .global
            .retain(|t| now.saturating_duration_since(*t) < self.window);
        state.global.push(now);

        if !state.entries.contains_key(key) && state.entries.len() >= self.max_keys {
            state.entries.retain(|_, v| {
                v.retain(|t| now.saturating_duration_since(*t) < self.window);
                !v.is_empty()
            });
            if state.entries.len() >= self.max_keys {
                if let Some(oldest_key) = state
                    .entries
                    .iter()
                    .min_by_key(|(_, v)| v.last().copied().unwrap_or(now))
                    .map(|(k, _)| k.clone())
                {
                    state.entries.remove(&oldest_key);
                }
            }
        }
        let times = state.entries.entry(key.to_string()).or_default();
        times.retain(|t| now.saturating_duration_since(*t) < self.window);
        times.push(now);
    }

    pub fn clear(&self, key: &str) {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        state.entries.remove(key);
        if !state.trusted.contains_key(key) && state.trusted.len() >= self.max_keys {
            state
                .trusted
                .retain(|_, ts| now.saturating_duration_since(*ts) < self.trusted_ttl);
            if state.trusted.len() >= self.max_keys {
                if let Some(oldest_key) = state
                    .trusted
                    .iter()
                    .min_by_key(|(_, ts)| **ts)
                    .map(|(k, _)| k.clone())
                {
                    state.trusted.remove(&oldest_key);
                }
            }
        }
        state.trusted.insert(key.to_string(), now);
    }
}

fn is_trusted_proxy_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

fn normalize_client_ip(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return v4.to_string();
            }
            let s = v6.segments();
            let prefix = std::net::Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0);
            format!("{prefix}/64")
        }
    }
}

pub fn rate_limit_client_key(headers: &HeaderMap, peer: Option<SocketAddr>) -> String {
    let trust_forwarded = peer.is_none_or(|p| is_trusted_proxy_ip(p.ip()));
    if trust_forwarded {
        if let Some(xff_hdr) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            // Walk from right to left (proxy-appended side) and pick the first valid IP
            // that is not itself a trusted proxy, ignoring client-spoofed leftmost entries.
            if let Some(ip) = xff_hdr
                .rsplit(',')
                .filter_map(|part| part.trim().parse::<IpAddr>().ok())
                .find(|ip| !is_trusted_proxy_ip(*ip))
            {
                return normalize_client_ip(ip);
            }
        }
        if let Some(ip) = headers
            .get("x-real-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<IpAddr>().ok())
            .filter(|ip| !is_trusted_proxy_ip(*ip))
        {
            return normalize_client_ip(ip);
        }
    }
    peer.map(|p| normalize_client_ip(p.ip()))
        .unwrap_or_else(|| "global".to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn issue_session_cookie(
    email: &str,
    kind: SessionKind,
    sub: Option<&str>,
    email_verified: Option<bool>,
    session_secret: &str,
    admin_password: &str,
    encryption_key: &str,
    secure: bool,
) -> String {
    let now = chrono::Utc::now().timestamp();
    let payload = SessionPayload {
        email: email.to_string(),
        kind,
        sub: sub.map(str::to_string),
        email_verified,
        exp: now + SESSION_TTL_SECS,
    };
    let token = sign_token(
        b"sub-worker-session-v1:",
        &serde_json::to_vec(&payload).unwrap_or_default(),
        session_secret,
        admin_password,
        encryption_key,
    );
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{SESSION_COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}{secure_attr}"
    )
}

pub fn clear_session_cookie(secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!("{SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{secure_attr}")
}

pub fn read_cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let cookie_hdr = headers.get(header::COOKIE)?.to_str().ok()?;
    let prefix = format!("{name}=");
    cookie_hdr
        .split(';')
        .map(str::trim)
        .find_map(|kv| kv.strip_prefix(&prefix))
}

#[allow(clippy::too_many_arguments)]
pub fn authenticate_request(
    headers: &HeaderMap,
    session_secret: &str,
    env_admin_password: &str,
    password_key: &str,
    oidc: Option<&OidcConfig>,
    auth_disabled: bool,
    encryption_key: &str,
    default_email: &str,
) -> Option<String> {
    if auth_disabled {
        return Some(default_email.to_string());
    }
    if password_key.is_empty() && oidc.is_none() {
        return None;
    }
    if !env_admin_password.is_empty() {
        if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
            if let Some(tok) = auth.strip_prefix("Bearer ").map(str::trim) {
                if verify_password(tok, env_admin_password) {
                    return Some(default_email.to_string());
                }
            }
        }
    }
    let raw = read_cookie(headers, SESSION_COOKIE_NAME)?;
    let payload_bytes = verify_token(
        b"sub-worker-session-v1:",
        raw,
        session_secret,
        password_key,
        encryption_key,
    )?;
    let payload: SessionPayload = serde_json::from_slice(&payload_bytes).ok()?;
    if payload.exp < chrono::Utc::now().timestamp() {
        return None;
    }
    match payload.kind {
        SessionKind::Password => {
            if password_key.is_empty() {
                return None;
            }
        }
        SessionKind::Oidc => {
            let oidc_cfg = oidc?;
            let sub_allowed = payload
                .sub
                .as_deref()
                .is_some_and(|s| oidc_cfg.allowed_subs.iter().any(|allowed| allowed == s));
            let email_ok = payload.email_verified == Some(true)
                || (oidc_cfg.trust_unverified_email && payload.email_verified != Some(false));
            let email_allowed = email_ok
                && oidc_cfg
                    .allowed_emails
                    .iter()
                    .any(|allowed| allowed == &payload.email.trim().to_ascii_lowercase());
            if !sub_allowed && !email_allowed {
                return None;
            }
        }
    }
    Some(payload.email)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn sample_oidc(emails: &[&str], subs: &[&str]) -> OidcConfig {
        OidcConfig {
            issuer: "https://login.example.com/oidc".into(),
            client_id: "cid".into(),
            client_secret: String::new(),
            redirect_uri: None,
            allowed_emails: emails.iter().map(|s| s.to_string()).collect(),
            allowed_subs: subs.iter().map(|s| s.to_string()).collect(),
            allowed_tenants: vec![],
            trust_unverified_email: false,
            direct_sign_in: None,
            label: "Logto".into(),
        }
    }

    #[test]
    fn issue_and_verify_cookie() {
        let cookie = issue_session_cookie(
            "alice@example.com",
            SessionKind::Password,
            None,
            None,
            "",
            "secret-pass",
            "enc-key-1234567890",
            false,
        );
        let pair = cookie.split(';').next().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, HeaderValue::from_str(pair).unwrap());
        let who = authenticate_request(&headers, "", "secret-pass", "secret-pass", None, false, "enc-key-1234567890", "admin@local");
        assert_eq!(who.as_deref(), Some("alice@example.com"));
        assert!(authenticate_request(&headers, "", "other-pass", "other-pass", None, false, "enc-key-1234567890", "admin@local").is_none());
        // Fail closed when both admin_password and oidc are disabled
        assert!(authenticate_request(&HeaderMap::new(), "", "", "", None, false, "enc-key-1234567890", "admin@local").is_none());

        // OIDC-only mode accepts signed OIDC session cookie while user is in allowlist
        let oidc = sample_oidc(&["bob@outlook.com"], &["sub-99"]);
        let oidc_cookie = issue_session_cookie(
            "bob@outlook.com",
            SessionKind::Oidc,
            Some("sub-1"),
            Some(true),
            "sess-sec",
            "",
            "enc-key-1234567890",
            false,
        );
        let oidc_pair = oidc_cookie.split(';').next().unwrap();
        let mut oidc_headers = HeaderMap::new();
        oidc_headers.insert(header::COOKIE, HeaderValue::from_str(oidc_pair).unwrap());
        assert_eq!(
            authenticate_request(&oidc_headers, "sess-sec", "", "", Some(&oidc), false, "enc-key-1234567890", "admin@local").as_deref(),
            Some("bob@outlook.com")
        );

        // Removing user from allowlist immediately invalidates existing OIDC cookie
        let shrunk_oidc = sample_oidc(&["someone-else@outlook.com"], &[]);
        assert!(
            authenticate_request(&oidc_headers, "sess-sec", "", "", Some(&shrunk_oidc), false, "enc-key-1234567890", "admin@local").is_none()
        );

        // Disabling OIDC immediately invalidates existing OIDC cookie even if password auth is enabled
        let oidc_with_pass_cookie = issue_session_cookie(
            "bob@outlook.com",
            SessionKind::Oidc,
            Some("sub-1"),
            Some(true),
            "sess-sec",
            "secret-pass",
            "enc-key-1234567890",
            false,
        );
        let mut oidc_with_pass_headers = HeaderMap::new();
        oidc_with_pass_headers.insert(
            header::COOKIE,
            HeaderValue::from_str(oidc_with_pass_cookie.split(';').next().unwrap()).unwrap(),
        );
        assert!(
            authenticate_request(&oidc_with_pass_headers, "sess-sec", "secret-pass", "secret-pass", None, false, "enc-key-1234567890", "admin@local").is_none()
        );

        // Explicit email_verified=false is still rejected when trust_unverified_email=true once sub is removed
        let mut trust_oidc = sample_oidc(&["bob@outlook.com"], &[]);
        trust_oidc.trust_unverified_email = true;
        let explicit_false_cookie = issue_session_cookie(
            "bob@outlook.com",
            SessionKind::Oidc,
            Some("sub-removed"),
            Some(false),
            "sess-sec",
            "",
            "enc-key-1234567890",
            false,
        );
        let mut explicit_false_headers = HeaderMap::new();
        explicit_false_headers.insert(
            header::COOKIE,
            HeaderValue::from_str(explicit_false_cookie.split(';').next().unwrap()).unwrap(),
        );
        assert!(
            authenticate_request(&explicit_false_headers, "sess-sec", "", "", Some(&trust_oidc), false, "enc-key-1234567890", "admin@local").is_none()
        );

        // Sub-based allowlist works without verified email, and revokes when sub is removed
        let sub_cookie = issue_session_cookie(
            "sub-99",
            SessionKind::Oidc,
            Some("sub-99"),
            None,
            "sess-sec",
            "",
            "enc-key-1234567890",
            false,
        );
        let mut sub_headers = HeaderMap::new();
        sub_headers.insert(
            header::COOKIE,
            HeaderValue::from_str(sub_cookie.split(';').next().unwrap()).unwrap(),
        );
        assert_eq!(
            authenticate_request(&sub_headers, "sess-sec", "", "", Some(&oidc), false, "enc-key-1234567890", "admin@local").as_deref(),
            Some("sub-99")
        );
        assert!(
            authenticate_request(&sub_headers, "sess-sec", "", "", Some(&shrunk_oidc), false, "enc-key-1234567890", "admin@local").is_none()
        );

        assert_eq!(
            authenticate_request(&HeaderMap::new(), "", "", "", None, true, "enc-key-1234567890", "admin@local").as_deref(),
            Some("admin@local")
        );
    }

    #[test]
    fn argon2_password_hash_roundtrip() {
        let hash = hash_password("correct-horse-battery-staple").unwrap();
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify_password_hash("correct-horse-battery-staple", &hash));
        assert!(!verify_password_hash("wrong-password", &hash));
        assert!(!verify_password_hash("anything", "not-a-valid-hash"));
    }

    #[test]
    fn rate_limiter_blocks_and_clears() {
        let limiter = AuthRateLimiter::new(Duration::from_secs(60), 3);
        assert!(limiter.check("1.2.3.4").is_ok());
        limiter.record_failure("1.2.3.4");
        limiter.record_failure("1.2.3.4");
        assert!(limiter.check("1.2.3.4").is_ok());
        limiter.record_failure("1.2.3.4");
        assert!(limiter.check("1.2.3.4").is_err());
        // Other clients are unaffected until global cap
        assert!(limiter.check("5.6.7.8").is_ok());
        // Clearing resets the per-client block
        limiter.clear("1.2.3.4");
        assert!(limiter.check("1.2.3.4").is_ok());
    }

    #[test]
    fn rate_limiter_enforces_global_cap_and_bounds_map() {
        let limiter = AuthRateLimiter::with_limits(Duration::from_secs(60), 2, 4, 2);
        // Simulate a recently authenticated admin IP
        limiter.clear("203.0.113.99");

        for i in 0..4 {
            let key = format!("198.51.100.{i}");
            assert!(limiter.check(&key).is_ok());
            limiter.record_failure(&key);
        }
        // Brand-new untrusted keys are blocked once the global cap is reached (no free guesses)
        assert!(limiter.check("203.0.113.100").is_err());
        assert!(limiter.check("203.0.113.101").is_err());
        assert!(limiter.check("198.51.100.3").is_err());

        // Recently authenticated admin IP is still exempt from the global cap...
        assert!(limiter.check("203.0.113.99").is_ok());
        // ...but still subject to its own per-client cap
        limiter.record_failure("203.0.113.99");
        assert!(limiter.check("203.0.113.99").is_ok());
        limiter.record_failure("203.0.113.99");
        assert!(limiter.check("203.0.113.99").is_err());

        // Tracked failure and trusted maps stay bounded to max_keys
        limiter.clear("203.0.113.10");
        limiter.clear("203.0.113.11");
        limiter.clear("203.0.113.12");
        let state = limiter.state.lock().unwrap();
        assert!(state.entries.len() <= 2);
        assert!(state.trusted.len() <= 2);
    }

    #[test]
    fn rate_limit_client_key_walks_xff_from_right_and_validates_ip() {
        let trusted_peer: SocketAddr = "172.17.0.1:43210".parse().unwrap();
        let public_peer: SocketAddr = "198.51.100.50:43210".parse().unwrap();

        // Spoofed leftmost XFF entry is ignored; rightmost untrusted IP wins
        let mut h1 = HeaderMap::new();
        h1.insert(
            "x-forwarded-for",
            HeaderValue::from_static("1.1.1.1, 203.0.113.7, 10.0.0.2"),
        );
        assert_eq!(rate_limit_client_key(&h1, Some(trusted_peer)), "203.0.113.7");

        // Rotating the leftmost spoofed entry still maps to the same real client IP
        let mut h2 = HeaderMap::new();
        h2.insert(
            "x-forwarded-for",
            HeaderValue::from_static("not-an-ip, 8.8.8.8, 203.0.113.7, 127.0.0.1"),
        );
        assert_eq!(rate_limit_client_key(&h2, Some(trusted_peer)), "203.0.113.7");

        // IPv6 addresses in the same /64 bucket together
        let mut h_v6a = HeaderMap::new();
        h_v6a.insert(
            "x-forwarded-for",
            HeaderValue::from_static("2001:db8:abcd:1234::1"),
        );
        let mut h_v6b = HeaderMap::new();
        h_v6b.insert(
            "x-forwarded-for",
            HeaderValue::from_static("2001:db8:abcd:1234:ffff:eeee::9"),
        );
        assert_eq!(
            rate_limit_client_key(&h_v6a, Some(trusted_peer)),
            "2001:db8:abcd:1234::/64"
        );
        assert_eq!(
            rate_limit_client_key(&h_v6a, Some(trusted_peer)),
            rate_limit_client_key(&h_v6b, Some(trusted_peer))
        );

        // Invalid XFF and X-Real-IP fall back to peer IP
        let mut h3 = HeaderMap::new();
        h3.insert("x-forwarded-for", HeaderValue::from_static("garbage"));
        h3.insert("x-real-ip", HeaderValue::from_static("also-garbage"));
        assert_eq!(rate_limit_client_key(&h3, Some(trusted_peer)), "172.17.0.1");

        // Untrusted (public) peer ignores forwarding headers completely
        assert_eq!(rate_limit_client_key(&h1, Some(public_peer)), "198.51.100.50");
    }
}
