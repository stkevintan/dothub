//! Axum HTTP router and shared application state.

pub mod portal_files;
pub mod portal_proxy;
pub mod portal_tools;
pub mod public;

use crate::auth::{self, AuthRateLimiter};
use crate::config::{AppConfig, CookieSecureMode};
use crate::db::Db;
use crate::lists::{collect_rule_sets, RuleSetEntry};
use crate::oidc::{self, OidcDiscoveryCache};
use crate::render::{dae::render_dae, mihomo::render_mihomo, singbox::render_singbox, RenderContext};
use crate::schema::{select_nodes, ProxyNode, RulesFile};
use crate::srs::SrsCompiler;
use crate::templates::{resolve_template_content, TemplateClient};
use crate::verify::Verifier;
use anyhow::{anyhow, bail, Result};
use axum::{
    extract::{ConnectInfo, Query, RawQuery, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use tower::ServiceExt;
use tower_http::services::ServeDir;
use tower_http::trace::TraceLayer;

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub email: String,
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub db: Db,
    pub http: reqwest::Client,
    pub srs: SrsCompiler,
    pub verifier: Verifier,
    pub oidc_cache: OidcDiscoveryCache,
    pub admin_password_hash: Arc<RwLock<Option<String>>>,
    pub setup_token: Arc<tokio::sync::Mutex<Option<String>>>,
    pub auth_limiter: Arc<AuthRateLimiter>,
}

#[derive(Debug, Clone)]
pub struct SubscriptionRenderMeta {
    pub userinfo: Option<String>,
    pub profile_update_interval: u32,
}

type SubBundle = (
    Vec<ProxyNode>,
    RulesFile,
    String,
    String,
    String,
    BTreeMap<String, RuleSetEntry>,
    BTreeMap<String, String>,
    SubscriptionRenderMeta,
);

fn forwarded_proto(headers: &HeaderMap) -> Option<String> {
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s == "http" || s == "https")
    {
        return Some(proto);
    }
    if let Some(fwd) = headers.get(header::FORWARDED).and_then(|v| v.to_str().ok()) {
        if let Some(first) = fwd.split(',').next() {
            for part in first.split(';') {
                if let Some((k, v)) = part.split_once('=') {
                    if k.trim().eq_ignore_ascii_case("proto") {
                        let p = v.trim().trim_matches('"').to_ascii_lowercase();
                        if p == "http" || p == "https" {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    None
}

impl AppState {
    pub fn effective_password_key(&self) -> String {
        if !self.config.admin_password.is_empty() {
            return self.config.admin_password.clone();
        }
        self.admin_password_hash
            .read()
            .unwrap()
            .clone()
            .unwrap_or_default()
    }

    pub fn is_password_enabled(&self) -> bool {
        !self.config.admin_password.is_empty()
            || self.admin_password_hash.read().unwrap().is_some()
    }

    pub fn is_setup_required(&self) -> bool {
        !self.config.auth_disabled
            && !self.is_password_enabled()
            && self.config.oidc.is_none()
    }

    pub fn is_request_secure(&self, headers: &HeaderMap) -> bool {
        match self.config.cookie_secure {
            CookieSecureMode::Always => true,
            CookieSecureMode::Never => false,
            CookieSecureMode::Auto => {
                if let Some(proto) = forwarded_proto(headers) {
                    return proto == "https";
                }
                self.config
                    .sub_base_url
                    .as_deref()
                    .is_some_and(|u| u.starts_with("https://"))
            }
        }
    }

    pub fn origin_from_headers(&self, headers: &HeaderMap) -> String {
        if let Some(ref base) = self.config.sub_base_url {
            return base.clone();
        }
        let proto = forwarded_proto(headers).unwrap_or_else(|| "http".to_string());
        let host = headers
            .get("x-forwarded-host")
            .or_else(|| headers.get(header::HOST))
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("localhost:8080");
        format!("{proto}://{host}")
    }

    pub fn load_sub_bundle(
        &self,
        sub_name: &str,
        override_rules: Option<&str>,
    ) -> Result<SubBundle> {
        let sub = self
            .db
            .get_subscription(sub_name)?
            .ok_or_else(|| anyhow!("subscription \"{sub_name}\" not found"))?;
        let (all_nodes, remote_map) = self.db.list_effective_nodes()?;
        let (indices, _) = select_nodes(
            &all_nodes,
            sub.nodes.as_ref(),
            |n| n.node.name(),
            |n| n.tags.as_slice(),
        )?;
        let mut contributing_remote_ids = std::collections::HashSet::new();
        let mut nodes = Vec::with_capacity(indices.len());
        for i in indices {
            if let Some(ref rid) = all_nodes[i].remote_sub_id {
                contributing_remote_ids.insert(rid.clone());
            }
            nodes.push(all_nodes[i].node.clone());
        }

        let mut userinfos = Vec::new();
        let mut min_interval: Option<u32> = None;
        for rid in &contributing_remote_ids {
            if let Some(remote) = remote_map.get(rid) {
                if let Some(ref ui) = remote.userinfo {
                    if let Some(parsed) = crate::remote_sub::parse_userinfo(ui) {
                        userinfos.push(parsed);
                    }
                }
                if let Some(hrs) = remote.profile_update_interval {
                    min_interval = Some(match min_interval {
                        Some(cur) => cur.min(hrs),
                        None => hrs,
                    });
                }
            }
        }
        let meta = SubscriptionRenderMeta {
            userinfo: crate::remote_sub::merge_userinfo(&userinfos)
                .and_then(|u| u.format_header()),
            profile_update_interval: min_interval.unwrap_or(24),
        };

        let files = self.db.get_all_files(&self.config.sub_space)?;
        let rules_yaml = if let Some(ov) = override_rules {
            ov.to_string()
        } else if let Some(ref ry) = sub.routing_yaml {
            ry.clone()
        } else {
            let rpath = format!("rules/{}.yaml", sub.rules);
            files
                .get(&rpath)
                .cloned()
                .ok_or_else(|| anyhow!("routing file \"{rpath}\" not found"))?
        };
        let rules = RulesFile::parse_yaml(&rules_yaml)?;
        let defaults = self.db.get_default_templates()?;
        let (_, base_mihomo) = resolve_template_content(
            TemplateClient::Mihomo,
            sub.mihomo_template.as_deref(),
            defaults.mihomo.as_deref(),
            &files,
        )?;
        let (_, base_singbox) = resolve_template_content(
            TemplateClient::Singbox,
            sub.singbox_template.as_deref(),
            defaults.singbox.as_deref(),
            &files,
        )?;
        let (_, base_dae) = resolve_template_content(
            TemplateClient::Dae,
            sub.dae_template.as_deref(),
            defaults.dae.as_deref(),
            &files,
        )?;

        let rule_sets = collect_rule_sets(files.iter().map(|(k, v)| (k.as_str(), v.as_str())))?;
        let mut lists = BTreeMap::new();
        for (p, c) in &files {
            if let Some(name) = p.strip_prefix("lists/").and_then(|s| s.strip_suffix(".yaml")) {
                lists.insert(name.to_string(), c.clone());
            }
        }
        Ok((nodes, rules, base_mihomo, base_singbox, base_dae, rule_sets, lists, meta))
    }

    pub fn render_for_subscription_with_meta(
        &self,
        sub_name: &str,
        target: &str,
        list_base_url: Option<&str>,
        mirror_origin: Option<&str>,
        singbox_http_clients: bool,
    ) -> Result<(String, SubscriptionRenderMeta)> {
        let (nodes, rules, base_mh, base_sb, base_dae, rule_sets, lists, meta) =
            self.load_sub_bundle(sub_name, None)?;
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: &base_mh,
            base_singbox_json: &base_sb,
            base_dae: &base_dae,
            rule_sets: &rule_sets,
            lists: &lists,
            list_base_url,
            mirror_origin,
            srs_enabled: self.srs.is_available(),
            singbox_http_clients,
        };
        let rendered = match target {
            "mihomo" => render_mihomo(&ctx)?,
            "singbox" => render_singbox(&ctx)?,
            "dae" => render_dae(&ctx)?,
            other => bail!("unknown target {other}"),
        };
        Ok((rendered, meta))
    }

    pub fn render_for_subscription(
        &self,
        sub_name: &str,
        target: &str,
        list_base_url: Option<&str>,
        mirror_origin: Option<&str>,
        singbox_http_clients: bool,
    ) -> Result<String> {
        let (rendered, _) = self.render_for_subscription_with_meta(
            sub_name,
            target,
            list_base_url,
            mirror_origin,
            singbox_http_clients,
        )?;
        Ok(rendered)
    }

    pub fn render_for_rules(
        &self,
        rules_name: &str,
        target: &str,
        list_base_url: Option<&str>,
        mirror_origin: Option<&str>,
        singbox_http_clients: bool,
    ) -> Result<String> {
        let files = self.db.get_all_files(&self.config.sub_space)?;
        let rpath = format!("rules/{rules_name}.yaml");
        let rules_yaml = files
            .get(&rpath)
            .ok_or_else(|| anyhow!("routing file \"{rpath}\" not found"))?;
        let rules = RulesFile::parse_yaml(rules_yaml)?;
        let (eff_nodes, _) = self.db.list_effective_nodes()?;
        let nodes: Vec<ProxyNode> = eff_nodes.into_iter().map(|n| n.node).collect();
        let defaults = self.db.get_default_templates()?;
        let (_, base_mh) = resolve_template_content(
            TemplateClient::Mihomo,
            None,
            defaults.mihomo.as_deref(),
            &files,
        )?;
        let (_, base_sb) = resolve_template_content(
            TemplateClient::Singbox,
            None,
            defaults.singbox.as_deref(),
            &files,
        )?;
        let (_, base_dae) = resolve_template_content(
            TemplateClient::Dae,
            None,
            defaults.dae.as_deref(),
            &files,
        )?;
        let rule_sets = collect_rule_sets(files.iter().map(|(k, v)| (k.as_str(), v.as_str())))?;
        let mut lists = BTreeMap::new();
        for (p, c) in &files {
            if let Some(name) = p.strip_prefix("lists/").and_then(|s| s.strip_suffix(".yaml")) {
                lists.insert(name.to_string(), c.clone());
            }
        }
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: &base_mh,
            base_singbox_json: &base_sb,
            base_dae: &base_dae,
            rule_sets: &rule_sets,
            lists: &lists,
            list_base_url,
            mirror_origin,
            srs_enabled: self.srs.is_available(),
            singbox_http_clients,
        };
        match target {
            "mihomo" => render_mihomo(&ctx),
            "singbox" => render_singbox(&ctx),
            "dae" => render_dae(&ctx),
            other => bail!("unknown target {other}"),
        }
    }
}

pub fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

pub fn check_portal_auth(
    state: &AppState,
    headers: &HeaderMap,
    method: &Method,
) -> std::result::Result<AuthUser, Response> {
    if !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        let has_hdr = headers
            .get("x-portal")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v == "1");
        if !has_hdr {
            return Err(json_err(StatusCode::FORBIDDEN, "missing X-Portal header"));
        }
    }
    let password_key = state.effective_password_key();
    match auth::authenticate_request(
        headers,
        &state.config.session_secret,
        &state.config.admin_password,
        &password_key,
        state.config.oidc.as_ref(),
        state.config.auth_disabled,
        &state.config.encryption_key,
        &state.config.admin_email,
    ) {
        Some(email) => Ok(AuthUser { email }),
        None => Err(json_err(StatusCode::UNAUTHORIZED, "unauthorized")),
    }
}

fn rate_limited_response(retry_after: u64) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::RETRY_AFTER, retry_after.to_string().parse().unwrap());
    (
        StatusCode::TOO_MANY_REQUESTS,
        headers,
        Json(json!({ "error": "too many failed attempts; please try again later" })),
    )
        .into_response()
}

#[derive(serde::Deserialize)]
struct LoginReq {
    password: String,
}

async fn api_login(
    State(state): State<AppState>,
    peer: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<LoginReq>,
) -> Response {
    let client_key = auth::rate_limit_client_key(&headers, peer.map(|c| c.0 .0));
    if let Err(retry_after) = state.auth_limiter.check(&client_key) {
        return rate_limited_response(retry_after);
    }

    let ok = if !state.config.admin_password.is_empty() {
        auth::verify_password(&body.password, &state.config.admin_password)
    } else {
        let db_hash = state.admin_password_hash.read().unwrap().clone();
        if let Some(hash) = db_hash {
            let candidate = body.password.clone();
            tokio::task::spawn_blocking(move || auth::verify_password_hash(&candidate, &hash))
                .await
                .unwrap_or(false)
        } else {
            false
        }
    };

    if !ok {
        state.auth_limiter.record_failure(&client_key);
        return json_err(StatusCode::UNAUTHORIZED, "invalid password");
    }
    state.auth_limiter.clear(&client_key);

    let password_key = state.effective_password_key();
    let secure = state.is_request_secure(&headers);
    let cookie = auth::issue_session_cookie(
        &state.config.admin_email,
        auth::SessionKind::Password,
        None,
        None,
        &state.config.session_secret,
        &password_key,
        &state.config.encryption_key,
        secure,
    );
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(header::SET_COOKIE, cookie.parse().unwrap());
    (
        StatusCode::OK,
        resp_headers,
        Json(json!({ "ok": true, "user": state.config.admin_email })),
    )
        .into_response()
}

#[derive(serde::Deserialize)]
struct SetupReq {
    setup_token: String,
    password: String,
}

async fn api_setup(
    State(state): State<AppState>,
    peer: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<SetupReq>,
) -> Response {
    let client_key = auth::rate_limit_client_key(&headers, peer.map(|c| c.0 .0));
    if let Err(retry_after) = state.auth_limiter.check(&client_key) {
        return rate_limited_response(retry_after);
    }

    let mut token_guard = state.setup_token.lock().await;
    let Some(ref expected_token) = *token_guard else {
        return json_err(StatusCode::FORBIDDEN, "initial setup is already completed");
    };
    if !oidc::constant_time_str_eq(body.setup_token.trim(), expected_token) {
        state.auth_limiter.record_failure(&client_key);
        return json_err(StatusCode::UNAUTHORIZED, "invalid setup token");
    }
    if body.password.len() < 8 {
        return json_err(
            StatusCode::BAD_REQUEST,
            "password must be at least 8 characters",
        );
    }
    if body.password.len() > 256 {
        return json_err(
            StatusCode::BAD_REQUEST,
            "password must be at most 256 characters",
        );
    }

    let pw = body.password.clone();
    let hash = match tokio::task::spawn_blocking(move || auth::hash_password(&pw)).await {
        Ok(Ok(h)) => h,
        Ok(Err(e)) => {
            tracing::error!(error = %e, "failed to hash admin password during setup");
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, "failed to hash password");
        }
        Err(e) => {
            tracing::error!(error = %e, "password hashing task failed");
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, "failed to hash password");
        }
    };

    if let Err(e) = state
        .db
        .set_admin_password_hash(&hash, &state.config.admin_email)
    {
        tracing::error!(error = %e, "failed to persist admin password hash");
        return json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "failed to save admin password",
        );
    }

    *state.admin_password_hash.write().unwrap() = Some(hash);
    *token_guard = None;
    drop(token_guard);

    state.auth_limiter.clear(&client_key);
    tracing::info!("initial admin password setup completed");

    let password_key = state.effective_password_key();
    let secure = state.is_request_secure(&headers);
    let cookie = auth::issue_session_cookie(
        &state.config.admin_email,
        auth::SessionKind::Password,
        None,
        None,
        &state.config.session_secret,
        &password_key,
        &state.config.encryption_key,
        secure,
    );
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(header::SET_COOKIE, cookie.parse().unwrap());
    (
        StatusCode::OK,
        resp_headers,
        Json(json!({ "ok": true, "user": state.config.admin_email })),
    )
        .into_response()
}

async fn api_logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::SET_COOKIE,
        auth::clear_session_cookie(state.is_request_secure(&headers))
            .parse()
            .unwrap(),
    );
    (StatusCode::OK, resp_headers, Json(json!({ "ok": true }))).into_response()
}

async fn api_me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let auth_required = !state.config.auth_disabled;
    let setup_required = state.is_setup_required();
    let password_enabled = state.is_password_enabled();
    let oidc_enabled = state.config.oidc.is_some();
    let oidc_label = state.config.oidc.as_ref().map(|c| c.label.as_str());
    let password_key = state.effective_password_key();
    match auth::authenticate_request(
        &headers,
        &state.config.session_secret,
        &state.config.admin_password,
        &password_key,
        state.config.oidc.as_ref(),
        state.config.auth_disabled,
        &state.config.encryption_key,
        &state.config.admin_email,
    ) {
        Some(email) => Json(json!({
            "email": email,
            "user": email,
            "auth_required": auth_required,
            "setup_required": setup_required,
            "password_enabled": password_enabled,
            "oidc_enabled": oidc_enabled,
            "oidc_label": oidc_label,
        }))
        .into_response(),
        None => (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": "unauthorized",
                "auth_required": auth_required,
                "setup_required": setup_required,
                "password_enabled": password_enabled,
                "oidc_enabled": oidc_enabled,
                "oidc_label": oidc_label,
            })),
        )
            .into_response(),
    }
}

fn redirect_ui_with_error(msg: &str, clear_tx: bool, secure: bool) -> Response {
    let mut target = url::Url::parse("http://placeholder.local/").unwrap();
    target.query_pairs_mut().append_pair("auth_error", msg);
    let loc = format!("/?{}", target.query().unwrap_or_default());
    let mut headers = HeaderMap::new();
    headers.insert(header::LOCATION, loc.parse().unwrap());
    if clear_tx {
        headers.append(
            header::SET_COOKIE,
            oidc::clear_tx_cookie(secure).parse().unwrap(),
        );
    }
    (StatusCode::FOUND, headers).into_response()
}

async fn oidc_login(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let secure = state.is_request_secure(&headers);
    let Some(ref oidc_cfg) = state.config.oidc else {
        return redirect_ui_with_error("OIDC login is not configured", false, secure);
    };
    let discovery = match state.oidc_cache.get_or_fetch(&state.http, &oidc_cfg.issuer).await {
        Ok(d) => d,
        Err(e) => {
            tracing::warn!(error = %e, "OIDC discovery failed");
            return redirect_ui_with_error("OIDC provider unavailable", false, secure);
        }
    };
    let redirect_uri = oidc_cfg
        .redirect_uri
        .clone()
        .unwrap_or_else(|| format!("{}/auth/callback", state.origin_from_headers(&headers)));
    let tx = oidc::OidcTx {
        state: oidc::random_b64url(24),
        nonce: oidc::random_b64url(24),
        code_verifier: oidc::random_b64url(32),
        redirect_uri,
        exp: chrono::Utc::now().timestamp() + oidc::OIDC_TX_TTL_SECS,
    };
    let auth_url = match oidc::build_authorize_url(&discovery, oidc_cfg, &tx) {
        Ok(u) => u,
        Err(e) => {
            tracing::warn!(error = %e, "failed to build OIDC authorize URL");
            return redirect_ui_with_error("OIDC authorize URL error", false, secure);
        }
    };
    let password_key = state.effective_password_key();
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::SET_COOKIE,
        oidc::issue_tx_cookie(&tx, &state.config, &password_key, secure)
            .parse()
            .unwrap(),
    );
    resp_headers.insert(header::LOCATION, auth_url.parse().unwrap());
    (StatusCode::FOUND, resp_headers).into_response()
}

#[derive(serde::Deserialize)]
struct OidcCallbackQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

async fn oidc_callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<OidcCallbackQuery>,
) -> Response {
    let secure = state.is_request_secure(&headers);
    let Some(ref oidc_cfg) = state.config.oidc else {
        return redirect_ui_with_error("OIDC login is not configured", true, secure);
    };
    if let Some(err) = q.error {
        let msg = q
            .error_description
            .filter(|s| !s.is_empty())
            .unwrap_or(err);
        return redirect_ui_with_error(&msg, true, secure);
    }
    let password_key = state.effective_password_key();
    let Some(tx) = oidc::verify_tx_cookie(&headers, &state.config, &password_key) else {
        return redirect_ui_with_error("Login session expired; please try again", true, secure);
    };
    let (Some(code), Some(cb_state)) = (q.code, q.state) else {
        return redirect_ui_with_error("Missing authorization code or state", true, secure);
    };
    if !oidc::constant_time_str_eq(&cb_state, &tx.state) {
        return redirect_ui_with_error("Invalid OAuth state; please try again", true, secure);
    }
    let discovery = match state.oidc_cache.get_or_fetch(&state.http, &oidc_cfg.issuer).await {
        Ok(d) => d,
        Err(e) => {
            tracing::warn!(error = %e, "OIDC discovery failed in callback");
            return redirect_ui_with_error("OIDC provider unavailable", true, secure);
        }
    };
    let user = match oidc::exchange_code_and_fetch_user(&state.http, &discovery, oidc_cfg, &tx, &code).await {
        Ok(u) => u,
        Err(e) => {
            tracing::warn!(error = %e, "OIDC code exchange failed");
            return redirect_ui_with_error("OIDC sign-in failed", true, secure);
        }
    };
    let identity = match oidc::authorize_user(oidc_cfg, &user) {
        Ok(id) => id,
        Err(e) => {
            tracing::warn!(sub = %user.sub, email = ?user.email, "OIDC user rejected by allowlist");
            return redirect_ui_with_error(&e.to_string(), true, secure);
        }
    };
    let session_email_verified = if user.untrusted_multi_tenant && user.email_verified != Some(true) {
        Some(false)
    } else {
        user.email_verified
    };
    let session_cookie = auth::issue_session_cookie(
        &identity,
        auth::SessionKind::Oidc,
        Some(&user.sub),
        session_email_verified,
        &state.config.session_secret,
        &password_key,
        &state.config.encryption_key,
        secure,
    );
    let mut resp_headers = HeaderMap::new();
    resp_headers.append(header::SET_COOKIE, session_cookie.parse().unwrap());
    resp_headers.append(
        header::SET_COOKIE,
        oidc::clear_tx_cookie(secure).parse().unwrap(),
    );
    resp_headers.insert(header::LOCATION, "/".parse().unwrap());
    (StatusCode::FOUND, resp_headers).into_response()
}

async fn legacy_oidc_callback_redirect(RawQuery(raw): RawQuery) -> Redirect {
    let target = match raw {
        Some(q) if !q.is_empty() => format!("/auth/callback?{q}"),
        _ => "/auth/callback".to_string(),
    };
    Redirect::temporary(&target)
}

async fn healthz() -> &'static str {
    "ok"
}

async fn spa_or_sub_auto(State(state): State<AppState>, req: axum::extract::Request) -> Response {
    let is_head = *req.method() == Method::HEAD;
    if matches!(*req.method(), Method::GET | Method::HEAD) {
        let path = req.uri().path();
        if let Some(token) = path.strip_prefix('/') {
            if !token.is_empty() && !token.contains('/') && !token.contains('.') {
                match state.db.find_subscription_by_token(token) {
                    Ok(Some(sub)) => {
                        let target_param = req.uri().query().and_then(|q| {
                            url::form_urlencoded::parse(q.as_bytes())
                                .find(|(k, _)| k == "target")
                                .map(|(_, v)| v.into_owned())
                        });
                        let resp = public::sub_auto_for_loaded(
                            &state,
                            &sub,
                            token,
                            target_param.as_deref(),
                            req.headers(),
                        );
                        if is_head {
                            let (parts, _) = resp.into_parts();
                            return Response::from_parts(parts, axum::body::Body::empty());
                        }
                        return resp;
                    }
                    Ok(None) => {}
                    Err(e) => {
                        tracing::error!("find_subscription_by_token failed: {e}");
                        return (StatusCode::INTERNAL_SERVER_ERROR, "internal error").into_response();
                    }
                }
            }
        }
    }
    let spa = ServeDir::new(&state.config.static_dir);
    match spa.oneshot(req).await {
        Ok(resp) => resp.into_response(),
        Err(infallible) => match infallible {},
    }
}

pub fn build_router(state: AppState) -> Router {
    let api = Router::new()
        .route("/login", post(api_login))
        .route("/setup", post(api_setup))
        .route("/logout", post(api_logout))
        .route("/me", get(api_me))
        .route("/spaces", get(portal_files::get_spaces))
        .route(
            "/files",
            get(portal_files::get_files)
                .put(portal_files::put_file)
                .delete(portal_files::delete_file),
        )
        .route("/files/rename", post(portal_files::rename_file))
        .route("/folders/rename", post(portal_files::rename_folder))
        .route("/folders/delete", post(portal_files::delete_folder))
        .route("/history", get(portal_files::get_history))
        .route("/templates", get(portal_files::get_templates))
        .route(
            "/templates/defaults",
            axum::routing::put(portal_files::put_template_defaults),
        )
        .route(
            "/nodes",
            get(portal_proxy::list_nodes).post(portal_proxy::create_nodes),
        )
        .route(
            "/nodes/{id}",
            get(portal_proxy::get_node)
                .put(portal_proxy::update_node)
                .patch(portal_proxy::patch_node)
                .delete(portal_proxy::delete_node),
        )
        .route(
            "/remote-subs",
            get(portal_proxy::list_remote_subs).post(portal_proxy::create_remote_sub),
        )
        .route(
            "/remote-subs/refresh-all",
            post(portal_proxy::refresh_all_remote_subs),
        )
        .route(
            "/remote-subs/{id}",
            axum::routing::patch(portal_proxy::patch_remote_sub)
                .delete(portal_proxy::delete_remote_sub),
        )
        .route(
            "/remote-subs/{id}/refresh",
            post(portal_proxy::refresh_remote_sub),
        )
        .route(
            "/subscriptions",
            get(portal_proxy::list_subscriptions).post(portal_proxy::create_subscription),
        )
        .route(
            "/subscriptions/{name}",
            axum::routing::put(portal_proxy::update_subscription)
                .delete(portal_proxy::delete_subscription),
        )
        .route(
            "/subscriptions/{name}/token",
            post(portal_proxy::rotate_subscription_token),
        )
        .route(
            "/subscriptions/{name}/preview",
            get(portal_proxy::preview_subscription),
        )
        .route(
            "/dotfiles/tokens",
            get(portal_tools::list_dotfiles_tokens).post(portal_tools::create_dotfiles_token),
        )
        .route(
            "/dotfiles/tokens/{name}/rotate",
            post(portal_tools::rotate_dotfiles_token),
        )
        .route(
            "/dotfiles/tokens/{name}",
            axum::routing::delete(portal_tools::delete_dotfiles_token),
        )
        .route(
            "/check",
            get(portal_tools::get_checks).post(portal_tools::post_check),
        )
        .route("/remote-preview", post(portal_tools::post_remote_preview))
        .route("/export/{space_tar}", get(portal_tools::export_space))
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" }))) });

    Router::new()
        .route("/healthz", get(healthz))
        .route("/gh/{*rest}", get(public::mirror_gh))
        .route("/d/{token}/{system}/manifest.json", get(public::legacy_dotfiles_manifest))
        .route("/d/{token}/{system}/bundle.tar", get(public::legacy_dotfiles_bundle))
        .route("/d/{token}/{system}/install.sh", get(public::legacy_dotfiles_install_sh))
        .route("/d/{token}/{system}/install.ps1", get(public::legacy_dotfiles_install_ps1))
        .route("/d/{token}/{system}/dothub-sync", get(public::legacy_dotfiles_sync_sh))
        .route("/d/{token}/{system}/raw/{*path}", get(public::legacy_dotfiles_raw))
        .route("/dotfiles/{token}/manifest", get(public::dotfiles_manifest))
        .route("/dotfiles/{token}/manifest.json", get(public::dotfiles_manifest))
        .route("/dotfiles/{token}/bundle.tar", get(public::dotfiles_bundle))
        .route("/dotfiles/{token}/install.sh", get(public::dotfiles_install_sh))
        .route("/dotfiles/{token}/install.ps1", get(public::dotfiles_install_ps1))
        .route("/dotfiles/{token}/dothub-sync", get(public::dotfiles_sync_sh))
        .route("/dotfiles/{token}/raw/{*path}", get(public::dotfiles_raw))
        .route("/{token}/mihomo", get(public::sub_mihomo))
        .route("/{token}/singbox", get(public::sub_singbox))
        .route("/{token}/dae", get(public::sub_dae))
        .route("/{token}/lists/{*rest}", get(public::sub_list))
        .route("/auth/login", get(oidc_login))
        .route("/auth/callback", get(oidc_callback))
        .route("/ui/auth/callback", get(legacy_oidc_callback_redirect))
        .route("/ui", get(|| async { Redirect::temporary("/") }))
        .route("/ui/{*rest}", get(|| async { Redirect::temporary("/") }))
        .nest("/v1", api)
        .fallback(spa_or_sub_auto)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, SpaceConfig};
    use crate::db::Db;
    use crate::srs::SrsCompiler;
    use crate::verify::Verifier;

    fn test_state(tmp: &std::path::Path) -> AppState {
        let enc_key = "test-encryption-key-0123456789abcdef".to_string();
        let db = Db::open(&tmp.join("test.sqlite"), enc_key.clone()).unwrap();
        let cfg = AppConfig {
            bind: "127.0.0.1:0".parse().unwrap(),
            data_dir: tmp.to_path_buf(),
            database_path: tmp.join("test.sqlite"),
            cache_dir: tmp.join("cache"),
            static_dir: tmp.join("portal"),
            defaults_dir: tmp.join("defaults"),
            encryption_key: enc_key,
            session_secret: String::new(),
            admin_password: "secret-password".to_string(),
            auth_disabled: false,
            admin_email: "admin@test.local".to_string(),
            oidc: None,
            oidc_error: None,
            sub_base_url: None,
            sub_space: "sub".to_string(),
            spaces: vec![
                SpaceConfig {
                    name: "sub".into(),
                    paths: vec!["templates/".into(), "base/".into(), "rules/".into(), "rule-sets/".into()],
                    validate: "sub".into(),
                },
                SpaceConfig {
                    name: "dotfiles".into(),
                    paths: vec!["common/".into(), "linux/".into(), "openwrt/".into()],
                    validate: "none".into(),
                },
            ],
            export_spaces: vec!["dotfiles".into()],
            singbox_bin: std::env::var("SINGBOX_BIN").unwrap_or_else(|_| "sing-box".into()),
            mihomo_bin: std::env::var("MIHOMO_BIN").unwrap_or_else(|_| "mihomo".into()),
            cookie_secure: CookieSecureMode::Auto,
        };
        let srs = SrsCompiler::new(&cfg.singbox_bin, &cfg.cache_dir.join("srs"));
        let verifier = Verifier::new(&cfg.singbox_bin, &cfg.mihomo_bin);
        let http = reqwest::Client::new();
        AppState {
            config: Arc::new(cfg),
            db,
            srs,
            verifier,
            http,
            oidc_cache: OidcDiscoveryCache::default(),
            admin_password_hash: Arc::new(RwLock::new(None)),
            setup_token: Arc::new(tokio::sync::Mutex::new(None)),
            auth_limiter: Arc::new(AuthRateLimiter::default()),
        }
    }

    async fn read_json(r: reqwest::Response) -> serde_json::Value {
        let text = r.text().await.unwrap();
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("invalid json ({e}): {text}"))
    }

    fn with_json(rb: reqwest::RequestBuilder, v: serde_json::Value) -> reqwest::RequestBuilder {
        rb.header("content-type", "application/json")
            .body(serde_json::to_string(&v).unwrap())
    }

    #[tokio::test]
    async fn full_portal_and_subscription_http_flow() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("portal")).unwrap();
        std::fs::write(tmp.path().join("portal/index.html"), "<!doctype html><title>DotHub</title>").unwrap();
        let state = test_state(tmp.path());
        let app = build_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::builder().build().unwrap();
        let no_redirect = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // 1. Healthz works without auth; / serves SPA; /ui redirects to /; unknown /v1/* returns JSON 404
        let r = client.get(format!("{base}/healthz")).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.text().await.unwrap(), "ok");

        let r = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert!(r.text().await.unwrap().contains("DotHub"));

        let r = no_redirect.get(format!("{base}/ui")).send().await.unwrap();
        assert_eq!(r.status(), 307);
        assert_eq!(r.headers().get(reqwest::header::LOCATION).unwrap().to_str().unwrap(), "/");

        let r = client.get(format!("{base}/v1/nonexistent")).send().await.unwrap();
        assert_eq!(r.status(), 404);
        assert_eq!(read_json(r).await["error"], "not found");

        let r = client.get(format!("{base}/does-not-exist/clash")).send().await.unwrap();
        assert_eq!(r.status(), 404);

        // 2. /v1/me returns 401 before login
        let r = client.get(format!("{base}/v1/me")).send().await.unwrap();
        assert_eq!(r.status(), 401);

        // 3. Wrong password returns 401, right password sets session cookie
        let r = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "wrong" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 401);

        let r = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);
        let cookie = r
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // 4. /v1/me and /v1/spaces succeed with cookie
        let r = client
            .get(format!("{base}/v1/me"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let me = read_json(r).await;
        assert_eq!(me["email"], "admin@test.local");

        let spaces = read_json(
            client
                .get(format!("{base}/v1/spaces"))
                .header("Cookie", &cookie)
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert!(spaces.is_array());
        assert_eq!(spaces[0]["name"], "sub");

        // 5. PUT rule-set + routing file (requires X-Portal: 1)
        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=rule-sets/my-local.yaml"))
                .header("Cookie", &cookie),
            json!({ "content": "domain_suffix:\n  - example.com\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 403);

        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=rule-sets/my-local.yaml"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "domain_suffix:\n  - example.com\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=rules/default.yaml"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "groups:\n  - name: Proxy\n    type: select\nrules:\n  - rule_set: [my-local]\n    target: Proxy\nfinal: DIRECT\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        // 6. Add a node + create subscription
        let r = with_json(
            client
                .post(format!("{base}/v1/nodes"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({
                "text": "ss://YWVzLTI1Ni1nY206cGFzcw@1.2.3.4:8388#JP-1",
                "tags": ["jp"]
            }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 201);

        let sub_resp = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "name": "phone", "rules": "default" }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let token = sub_resp["token"].as_str().unwrap().to_string();

        // 7. Fetch rendered mihomo + singbox configs + local rule-set JSON
        let mh = client
            .get(format!("{base}/{token}/mihomo"))
            .send()
            .await
            .unwrap();
        assert_eq!(mh.status(), 200);
        let mh_text = mh.text().await.unwrap();
        assert!(mh_text.contains("JP-1"));
        assert!(mh_text.contains("my-local"));

        let sb = client
            .get(format!("{base}/{token}/singbox"))
            .send()
            .await
            .unwrap();
        assert_eq!(sb.status(), 200);
        let sb_json = read_json(sb).await;
        assert!(sb_json["route"]["rules"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["clash_mode"] == "Direct"));

        let list_json = read_json(
            client
                .get(format!("{base}/{token}/lists/my-local.json"))
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(list_json["rules"][0]["domain_suffix"][0], "example.com");

        // 8. Dotfiles token + manifest.json
        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=dotfiles&path=common/.bashrc"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "export EDITOR=vim\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        let dt_resp = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/dotfiles/tokens"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "name": "devbox", "system": "linux" }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let dtok = dt_resp["token"].as_str().unwrap().to_string();

        let manifest = read_json(
            client
                .get(format!("{base}/dotfiles/{dtok}/manifest.json"))
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(manifest["files"].as_array().unwrap().len(), 1);

        // 9. Space paths enforcement: sub space rejects foo.yaml (403)
        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=foo.yaml"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "nope" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 403);

        // 10. Dotfiles legacy /d/{token}/{system}/... & system isolation
        state
            .db
            .put_file("dotfiles", "linux/.zshrc", "export LINUX=1\n", "test", None)
            .unwrap();
        state
            .db
            .put_file("dotfiles", "macos/.zprofile", "export MACOS=1\n", "test", None)
            .unwrap();

        let leg = read_json(
            client
                .get(format!("{base}/d/{dtok}/linux/manifest.json"))
                .send()
                .await
                .unwrap(),
        )
        .await;
        let targets: Vec<&str> = leg["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["target"].as_str().unwrap())
            .collect();
        assert!(targets.contains(&".bashrc"));
        assert!(targets.contains(&".zshrc"));
        assert!(!targets.contains(&".zprofile"));

        let bundle = client
            .get(format!("{base}/d/{dtok}/linux/bundle.tar"))
            .send()
            .await
            .unwrap();
        assert_eq!(bundle.status(), 200);
        let bundle_etag = bundle
            .headers()
            .get(reqwest::header::ETAG)
            .expect("bundle.tar should return ETag")
            .to_str()
            .unwrap()
            .to_string();
        let bundle_bytes = bundle.bytes().await.unwrap();
        let bundle_str = String::from_utf8_lossy(&bundle_bytes);
        assert!(bundle_str.contains(".bashrc"));
        assert!(bundle_str.contains(".zshrc"));
        assert!(!bundle_str.contains(".zprofile"));

        let bundle_304 = client
            .get(format!("{base}/d/{dtok}/linux/bundle.tar"))
            .header(reqwest::header::IF_NONE_MATCH, &bundle_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(bundle_304.status(), 304);

        // Wrong system on legacy route -> 404
        let wrong_sys = client
            .get(format!("{base}/d/{dtok}/macos/manifest.json"))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong_sys.status(), 404);

        // Raw endpoint rejects files outside token's system -> 404, allows own -> 200
        let cross_raw = client
            .get(format!("{base}/dotfiles/{dtok}/raw/macos/.zprofile"))
            .send()
            .await
            .unwrap();
        assert_eq!(cross_raw.status(), 404);
        let own_raw = client
            .get(format!("{base}/dotfiles/{dtok}/raw/linux/.zshrc"))
            .send()
            .await
            .unwrap();
        assert_eq!(own_raw.status(), 200);
        assert_eq!(own_raw.text().await.unwrap(), "export LINUX=1\n");

        // 11. Inline mihomo-only remote rule set -> rendered sing-box URL returns 200
        let mock_app = Router::new().route(
            "/mh.yaml",
            get(|| async { "payload:\n  - '+.inline-test.example'\n" }),
        );
        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(mock_listener, mock_app).await.unwrap() });
        let mh_url = format!("http://{mock_addr}/mh.yaml");

        let inline_sub = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({
                    "name": "inline-test",
                    "rules": "default",
                    "routing_yaml": format!(
                        "groups:\n  - name: Proxy\n    type: select\nrule_sets:\n  inline-mh:\n    behavior: domain\n    mihomo: \"{mh_url}\"\nrules:\n  - rule_set: [inline-mh]\n    target: Proxy\nfinal: Proxy\n"
                    )
                }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let inline_tok = inline_sub["token"].as_str().unwrap().to_string();
        let sb_inline = read_json(
            client
                .get(format!("{base}/{inline_tok}/singbox"))
                .header("Host", addr.to_string())
                .header("X-Forwarded-Proto", "http")
                .send()
                .await
                .unwrap(),
        )
        .await;
        let rs_url = sb_inline["route"]["rule_set"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["tag"] == "inline-mh")
            .unwrap()["url"]
            .as_str()
            .unwrap()
            .to_string();
        let fetched = client.get(&rs_url).send().await.unwrap();
        assert_eq!(fetched.status(), 200, "inline rule set URL {rs_url} failed");
    }

    #[tokio::test]
    async fn templates_crud_defaults_and_subscription_override_flow() {
        let tmp = tempfile::tempdir().unwrap();
        let state = test_state(tmp.path());
        let app = build_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::builder().build().unwrap();

        // Login
        let r = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);
        let cookie = r
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Seed minimal rules + node
        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=rules/default.yaml"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "groups:\n  - name: Proxy\n    type: select\nrules: []\nfinal: Proxy\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        let r = with_json(
            client
                .post(format!("{base}/v1/nodes"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "text": "ss://YWVzLTI1Ni1nY206cGFzcw@1.2.3.4:8388#HK-1" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 201);

        // 1. GET /v1/templates exposes read-only built-in templates
        let tpls = read_json(
            client
                .get(format!("{base}/v1/templates"))
                .header("Cookie", &cookie)
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(tpls["builtIn"].as_array().unwrap().len(), 3);
        assert!(tpls["defaults"]["mihomo"].is_null());
        assert!(tpls["defaults"]["dae"].is_null());

        // 2. Built-in templates under templates/base/ are read-only (403 on PUT/DELETE)
        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=templates/base/mihomo.yaml"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "mixed-port: 9999\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 403);

        let r = client
            .delete(format!("{base}/v1/files?space=sub&path=templates/base/mihomo.yaml"))
            .header("Cookie", &cookie)
            .header("X-Portal", "1")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);

        // 3. Create custom templates in subfolders
        let global_mh = "mixed-port: 17890\nallow-lan: false\nmode: rule\n";
        let sub_mh = "mixed-port: 27890\nallow-lan: true\nmode: rule\n";
        let global_sb = r#"{"log":{"level":"debug"},"inbounds":[],"outbounds":[],"route":{"rules":[],"rule_set":[]}}"#;
        let sub_sb = r#"{"log":{"level":"error"},"inbounds":[],"outbounds":[],"route":{"rules":[],"rule_set":[]}}"#;

        for (p, c) in [
            ("templates/home/global.yaml", global_mh),
            ("templates/home/custom.yaml", sub_mh),
            ("templates/home/global.json", global_sb),
            ("templates/home/custom.json", sub_sb),
        ] {
            let r = with_json(
                client
                    .put(format!("{base}/v1/files?space=sub&path={p}"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "content": c }),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(r.status(), 200, "failed creating {p}");
        }

        // 4. Set global defaults
        let r = with_json(
            client
                .put(format!("{base}/v1/templates/defaults"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({
                "mihomo": "templates/home/global.yaml",
                "singbox": "templates/home/global.json",
            }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        // 5. Create 3 subscriptions: inherit global, custom override, explicit built-in base override
        let sub_inherit = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "name": "inherit", "rules": "default" }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let tok_inherit = sub_inherit["token"].as_str().unwrap().to_string();

        let sub_override = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({
                    "name": "override",
                    "rules": "default",
                    "mihomoTemplate": "templates/home/custom.yaml",
                    "singboxTemplate": "templates/home/custom.json",
                }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let tok_override = sub_override["token"].as_str().unwrap().to_string();

        let sub_builtin = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({
                    "name": "pinned-base",
                    "rules": "default",
                    "mihomoTemplate": "templates/base/mihomo.yaml",
                }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let tok_builtin = sub_builtin["token"].as_str().unwrap().to_string();

        // Verify render precedence
        let mh_inherit = client.get(format!("{base}/{tok_inherit}/mihomo")).send().await.unwrap().text().await.unwrap();
        assert!(mh_inherit.contains("mixed-port: 17890"), "expected global template: {mh_inherit}");
        let sb_inherit = read_json(client.get(format!("{base}/{tok_inherit}/singbox")).send().await.unwrap()).await;
        assert_eq!(sb_inherit["log"]["level"], "debug");

        let mh_override = client.get(format!("{base}/{tok_override}/mihomo")).send().await.unwrap().text().await.unwrap();
        assert!(mh_override.contains("mixed-port: 27890"), "expected sub override: {mh_override}");
        let sb_override = read_json(client.get(format!("{base}/{tok_override}/singbox")).send().await.unwrap()).await;
        assert_eq!(sb_override["log"]["level"], "error");

        let mh_builtin = client.get(format!("{base}/{tok_builtin}/mihomo")).send().await.unwrap().text().await.unwrap();
        assert!(mh_builtin.contains("mixed-port: 7890"), "expected built-in base: {mh_builtin}");

        // 6. Moving folder templates/home -> templates/prod auto-updates global default & sub refs
        let mv = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/folders/rename?space=sub"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "fromDir": "templates/home", "toDir": "templates/prod" }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(mv["ok"], true);
        assert_eq!(mv["updatedReferences"], 4);

        // Rendering still succeeds after folder move
        let mh_after_mv = client.get(format!("{base}/{tok_override}/mihomo")).send().await.unwrap().text().await.unwrap();
        assert!(mh_after_mv.contains("mixed-port: 27890"));

        // 7. Deleting a referenced template or folder is rejected (400)
        let r = client
            .delete(format!("{base}/v1/files?space=sub&path=templates/prod/global.yaml"))
            .header("Cookie", &cookie)
            .header("X-Portal", "1")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 400);

        let r = with_json(
            client
                .post(format!("{base}/v1/folders/delete?space=sub"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "dir": "templates/prod" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 400);

        // 8. Clearing references allows deleting the folder
        let r = with_json(
            client
                .put(format!("{base}/v1/templates/defaults"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "mihomo": null, "singbox": null }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        let r = with_json(
            client
                .put(format!("{base}/v1/subscriptions/override"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "mihomoTemplate": null, "singboxTemplate": null }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        let r = with_json(
            client
                .post(format!("{base}/v1/folders/delete?space=sub"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "dir": "templates/prod" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);
    }

    #[tokio::test]
    async fn subscription_clients_capability_is_immutable_and_enforced() {
        let tmp = tempfile::tempdir().unwrap();
        let state = test_state(tmp.path());
        let app = build_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::builder().build().unwrap();

        let r = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);
        let cookie = r
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Seed minimal rules + node
        let r = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=rules/default.yaml"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "groups:\n  - name: Proxy\n    type: select\nrules: []\nfinal: Proxy\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        let r = with_json(
            client
                .post(format!("{base}/v1/nodes"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "text": "ss://YWVzLTI1Ni1nY206cGFzcw@1.2.3.4:8388#JP-1" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 201);

        // Reject empty clients
        let r = with_json(
            client
                .post(format!("{base}/v1/subscriptions"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "name": "bad-empty", "rules": "default", "clients": [] }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 400);

        // Reject template override for disabled client
        let r = with_json(
            client
                .post(format!("{base}/v1/subscriptions"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({
                "name": "bad-tpl",
                "rules": "default",
                "clients": ["singbox"],
                "mihomoTemplate": "templates/base/mihomo.yaml",
            }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 400);

        // Create singbox-only subscription
        let r = with_json(
            client
                .post(format!("{base}/v1/subscriptions"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({
                "name": "sb-only",
                "rules": "default",
                "clients": ["singbox"],
            }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 201);
        let created = read_json(r).await;
        assert_eq!(created["subscription"]["clients"], json!(["singbox"]));
        assert!(created["links"]["auto"].is_string());
        assert!(created["links"]["singbox"].is_string());
        assert!(created["links"]["mihomo"].is_null());
        assert!(created["links"]["dae"].is_null());
        let tok = created["token"].as_str().unwrap().to_string();

        // Immutability: changing clients via PUT is rejected (400)
        let r = with_json(
            client
                .put(format!("{base}/v1/subscriptions/sb-only"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "clients": ["mihomo", "singbox"] }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 400);

        // Idempotent PUT with same clients succeeds
        let r = with_json(
            client
                .put(format!("{base}/v1/subscriptions/sb-only"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "clients": ["singbox"] }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 200);

        // Public endpoints: /singbox and auto /<tok> succeed; /mihomo and /dae return 400
        let r = client.get(format!("{base}/{tok}/singbox")).send().await.unwrap();
        assert_eq!(r.status(), 200);
        let r = client.get(format!("{base}/{tok}")).send().await.unwrap();
        assert_eq!(r.status(), 200);
        let auto_json: serde_json::Value = serde_json::from_str(&r.text().await.unwrap()).unwrap();
        assert!(auto_json["outbounds"].is_array());

        let r = client.get(format!("{base}/{tok}/mihomo")).send().await.unwrap();
        assert_eq!(r.status(), 400);
        let r = client.get(format!("{base}/{tok}/dae")).send().await.unwrap();
        assert_eq!(r.status(), 400);

        // Preview endpoint enforces capability
        let r = client
            .get(format!("{base}/v1/subscriptions/sb-only/preview?format=mihomo"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 400);

        let r = client
            .get(format!("{base}/v1/subscriptions/sb-only/preview?format=singbox"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }

    #[tokio::test]
    async fn empty_admin_password_fails_closed() {
        let tmp = tempfile::tempdir().unwrap();
        let mut state = test_state(tmp.path());
        let mut cfg = (*state.config).clone();
        cfg.admin_password = String::new();
        cfg.auth_disabled = false;
        state.config = Arc::new(cfg);

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let client = reqwest::Client::new();
        let r = client
            .get(format!("http://{addr}/v1/spaces"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 401);
    }

    #[test]
    fn seed_from_defaults_dir_is_idempotent() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("seed.sqlite"), "k".into()).unwrap();
        let defaults = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("defaults");
        let n1 = db.seed_from_dir("proxy", &defaults).unwrap();
        assert!(n1 > 0);
        assert!(db.get_file("proxy", "rules/default.yaml").unwrap().is_some());
        assert!(db
            .get_file("proxy", "rule-sets/geosite-cn.yaml")
            .unwrap()
            .is_some());
        // Second call is a no-op because space is non-empty
        let n2 = db.seed_from_dir("proxy", &defaults).unwrap();
        assert_eq!(n2, 0);
    }

    #[tokio::test]
    async fn oidc_login_and_callback_flow() {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
        use std::sync::Mutex;

        // Shared state between test and mock IdP
        let mock_nonce = Arc::new(Mutex::new(String::new()));
        let mock_email = Arc::new(Mutex::new("kevin@outlook.com".to_string()));
        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let issuer = format!("http://{mock_addr}/oidc");

        let disc_issuer = issuer.clone();
        let tok_issuer = issuer.clone();
        let tok_nonce = mock_nonce.clone();
        let ui_email = mock_email.clone();

        let mock_idp = Router::new()
            .route(
                "/oidc/.well-known/openid-configuration",
                get(move || {
                    let iss = disc_issuer.clone();
                    async move {
                        Json(json!({
                            "issuer": iss,
                            "authorization_endpoint": format!("{iss}/auth"),
                            "token_endpoint": format!("{iss}/token"),
                            "userinfo_endpoint": format!("{iss}/me"),
                        }))
                    }
                }),
            )
            .route(
                "/oidc/token",
                post(move |body: String| {
                    let iss = tok_issuer.clone();
                    let nonce = tok_nonce.lock().unwrap().clone();
                    async move {
                        assert!(body.contains("code_verifier="), "PKCE verifier missing: {body}");
                        let hdr = URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
                        let payload = URL_SAFE_NO_PAD.encode(
                            serde_json::to_vec(&json!({
                                "iss": iss,
                                "sub": "ms-user-1",
                                "aud": "sub-worker-app",
                                "nonce": nonce,
                            }))
                            .unwrap(),
                        );
                        Json(json!({
                            "access_token": "mock-at-123",
                            "id_token": format!("{hdr}.{payload}.sig"),
                        }))
                    }
                }),
            )
            .route(
                "/oidc/me",
                get(move |headers: HeaderMap| {
                    let email = ui_email.lock().unwrap().clone();
                    async move {
                        assert_eq!(
                            headers
                                .get(header::AUTHORIZATION)
                                .and_then(|v| v.to_str().ok()),
                            Some("Bearer mock-at-123")
                        );
                        Json(json!({
                            "sub": "ms-user-1",
                            "email": email,
                            "email_verified": true,
                        }))
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(mock_listener, mock_idp).await.unwrap() });

        let tmp = tempfile::tempdir().unwrap();
        let mut state = test_state(tmp.path());
        let mut cfg = (*state.config).clone();
        cfg.admin_password = String::new();
        cfg.oidc = Some(crate::config::OidcConfig {
            issuer: issuer.clone(),
            client_id: "sub-worker-app".into(),
            client_secret: "secret-123".into(),
            redirect_uri: None,
            allowed_emails: vec!["kevin@outlook.com".into()],
            allowed_subs: vec![],
            allowed_tenants: vec![],
            trust_unverified_email: false,
            direct_sign_in: Some("social:azuread".into()),
            label: "Logto (Microsoft)".into(),
        });
        state.config = Arc::new(cfg);

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // 1. /v1/me returns 401 with OIDC metadata
        let r = client.get(format!("{base}/v1/me")).send().await.unwrap();
        assert_eq!(r.status(), 401);
        let me_401 = read_json(r).await;
        assert_eq!(me_401["oidc_enabled"], true);
        assert_eq!(me_401["password_enabled"], false);
        assert_eq!(me_401["oidc_label"], "Logto (Microsoft)");

        // 2. /auth/login redirects to mock IdP and sets sw_oidc_tx
        let login_resp = client
            .get(format!("{base}/auth/login"))
            .header("Host", addr.to_string())
            .header("X-Forwarded-Proto", "http")
            .send()
            .await
            .unwrap();
        assert_eq!(login_resp.status(), 302);
        let loc = login_resp
            .headers()
            .get(reqwest::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let tx_cookie = login_resp
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let auth_url = url::Url::parse(&loc).unwrap();
        let params: std::collections::HashMap<String, String> = auth_url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(params.get("direct_sign_in").map(String::as_str), Some("social:azuread"));
        assert_eq!(params.get("code_challenge_method").map(String::as_str), Some("S256"));
        let cb_state = params.get("state").unwrap().clone();
        *mock_nonce.lock().unwrap() = params.get("nonce").unwrap().clone();

        // 3. Legacy /ui/auth/callback redirects to /auth/callback preserving query string
        let legacy_cb = client
            .get(format!("{base}/ui/auth/callback?code=x&state=y"))
            .send()
            .await
            .unwrap();
        assert_eq!(legacy_cb.status(), 307);
        assert_eq!(
            legacy_cb.headers().get(reqwest::header::LOCATION).unwrap().to_str().unwrap(),
            "/auth/callback?code=x&state=y"
        );

        // 4. Callback with allowed email issues sw_session cookie and redirects to /
        let cb_resp = client
            .get(format!("{base}/auth/callback?code=good-code&state={cb_state}"))
            .header("Cookie", &tx_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(cb_resp.status(), 302);
        assert_eq!(
            cb_resp.headers().get(reqwest::header::LOCATION).unwrap().to_str().unwrap(),
            "/"
        );
        let session_cookie = cb_resp
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find(|s| s.starts_with("sw_session="))
            .expect("sw_session cookie should be set")
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // 4. /v1/me succeeds with sw_session cookie
        let me_ok = client
            .get(format!("{base}/v1/me"))
            .header("Cookie", &session_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(me_ok.status(), 200);
        let me_json = read_json(me_ok).await;
        assert_eq!(me_json["email"], "kevin@outlook.com");

        // 5. Callback with disallowed email redirects with auth_error and sets no sw_session
        *mock_email.lock().unwrap() = "intruder@outlook.com".to_string();
        let denied_resp = client
            .get(format!("{base}/auth/callback?code=good-code&state={cb_state}"))
            .header("Cookie", &tx_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(denied_resp.status(), 302);
        let denied_loc = denied_resp
            .headers()
            .get(reqwest::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(denied_loc.starts_with("/?auth_error="), "got {denied_loc}");
        assert!(
            !denied_resp
                .headers()
                .get_all(reqwest::header::SET_COOKIE)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .any(|s| s.starts_with("sw_session=")),
            "disallowed user must not receive sw_session"
        );
    }

    #[tokio::test]
    async fn first_run_setup_flow_sets_password_and_disables_setup() {
        let tmp = tempfile::tempdir().unwrap();
        let mut state = test_state(tmp.path());
        let mut cfg = (*state.config).clone();
        cfg.admin_password = String::new();
        cfg.auth_disabled = false;
        state.config = Arc::new(cfg);
        state.setup_token = Arc::new(tokio::sync::Mutex::new(Some("setup-tok-123456".into())));

        let app = build_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // 1. /v1/me advertises setup_required = true
        let me = client.get(format!("{base}/v1/me")).send().await.unwrap();
        assert_eq!(me.status(), 401);
        let me_json = read_json(me).await;
        assert_eq!(me_json["setup_required"], true);
        assert_eq!(me_json["password_enabled"], false);

        // 2. Wrong setup token -> 401
        let bad_tok = with_json(
            client.post(format!("{base}/v1/setup")),
            json!({ "setup_token": "wrong-token", "password": "new-strong-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(bad_tok.status(), 401);

        // 3. Too-short password -> 400
        let short_pw = with_json(
            client.post(format!("{base}/v1/setup")),
            json!({ "setup_token": "setup-tok-123456", "password": "short" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(short_pw.status(), 400);

        // 4. Valid setup token + password -> 200 + session cookie + persisted hash
        let ok = with_json(
            client.post(format!("{base}/v1/setup")),
            json!({ "setup_token": "setup-tok-123456", "password": "new-strong-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(ok.status(), 200);
        let cookie = ok
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        assert!(state.db.get_admin_password_hash().unwrap().is_some());

        // 5. /v1/me succeeds with issued cookie and setup_required is now false
        let me2 = client
            .get(format!("{base}/v1/me"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(me2.status(), 200);
        let me2_json = read_json(me2).await;
        assert_eq!(me2_json["setup_required"], false);
        assert_eq!(me2_json["password_enabled"], true);

        // 6. Second setup attempt is rejected with 403
        let again = with_json(
            client.post(format!("{base}/v1/setup")),
            json!({ "setup_token": "setup-tok-123456", "password": "another-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(again.status(), 403);

        // 7. Login works with the newly configured DB password (and rejects wrong password)
        let bad_login = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "wrong-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(bad_login.status(), 401);

        let good_login = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "new-strong-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(good_login.status(), 200);
    }

    #[tokio::test]
    async fn login_rate_limiting_returns_429() {
        let tmp = tempfile::tempdir().unwrap();
        let mut state = test_state(tmp.path());
        state.auth_limiter = Arc::new(AuthRateLimiter::new(std::time::Duration::from_secs(60), 3));

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        for i in 0..3 {
            // Rotating a spoofed leftmost X-Forwarded-For entry must not bypass the limit
            let r = with_json(
                client
                    .post(format!("{base}/v1/login"))
                    .header("X-Forwarded-For", format!("198.51.100.{i}, 203.0.113.10, 10.0.0.1")),
                json!({ "password": "wrong" }),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(r.status(), 401);
        }

        // 4th attempt is rate-limited even with a new spoofed leftmost IP and correct password
        let blocked = with_json(
            client
                .post(format!("{base}/v1/login"))
                .header("X-Forwarded-For", "198.51.100.99, 203.0.113.10, 10.0.0.1"),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(blocked.status(), 429);
        assert!(blocked.headers().contains_key(reqwest::header::RETRY_AFTER));
    }

    #[tokio::test]
    async fn cookie_secure_auto_follows_forwarded_proto() {
        let tmp = tempfile::tempdir().unwrap();
        let state = test_state(tmp.path());
        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // Plain HTTP: no Secure attribute
        let r_http = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        let c_http = r_http
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(!c_http.contains("; Secure"), "got {c_http}");

        // Behind HTTPS proxy: Secure attribute set automatically
        let r_https = with_json(
            client
                .post(format!("{base}/v1/login"))
                .header("X-Forwarded-Proto", "https"),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        let c_https = r_https
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(c_https.contains("; Secure"), "got {c_https}");
    }

    #[tokio::test]
    async fn unified_subscription_url_ua_and_content_disposition() {
        let tmp = tempfile::tempdir().unwrap();
        let static_dir = tmp.path().join("portal");
        std::fs::create_dir_all(&static_dir).unwrap();
        std::fs::write(static_dir.join("index.html"), "<html>ok</html>").unwrap();
        std::fs::write(static_dir.join("favicon.ico"), "ico-bytes").unwrap();

        let state = test_state(tmp.path());
        state
            .db
            .put_file(
                "sub",
                "rules/default.yaml",
                "groups:\n  - name: Proxy\n    type: select\n    include: '.*'\nrules:\n  - { ip_is_private: true, target: DIRECT }\nfinal: Proxy\n",
                "test",
                None,
            )
            .unwrap();
        let node: crate::schema::ProxyNode = serde_json::from_value(json!({
            "name": "hk-1",
            "type": "ss",
            "server": "1.2.3.4",
            "port": 443,
            "method": "aes-256-gcm",
            "password": "pw"
        }))
        .unwrap();
        state.db.create_node(node, &[], true, "test").unwrap();

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // Static SPA files are not shadowed
        let root = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(root.status(), 200);
        assert_eq!(root.text().await.unwrap(), "<html>ok</html>");
        let fav = client.get(format!("{base}/favicon.ico")).send().await.unwrap();
        assert_eq!(fav.status(), 200);
        assert_eq!(fav.text().await.unwrap(), "ico-bytes");

        // Login and create subscription with CJK name
        let login = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        let cookie = login
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        let created = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "name": "香港专线", "rules": "default" }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let token = created["token"].as_str().unwrap();
        assert_eq!(created["links"]["auto"].as_str().unwrap(), format!("{base}/{token}"));

        // Clash UA -> Mihomo YAML + Content-Disposition + Vary
        let r_clash = client
            .get(format!("{base}/{token}"))
            .header("User-Agent", "clash-verge/v2.2.3")
            .send()
            .await
            .unwrap();
        assert_eq!(r_clash.status(), 200);
        assert!(r_clash
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("text/yaml"));
        assert_eq!(
            r_clash.headers().get(reqwest::header::VARY).unwrap().to_str().unwrap(),
            "User-Agent"
        );
        let cd_clash = r_clash
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(cd_clash.contains("filename=\"dothub.yaml\""), "got {cd_clash}");
        assert!(cd_clash.contains("filename*=UTF-8''%E9%A6%99%E6%B8%AF%E4%B8%93%E7%BA%BF.yaml"), "got {cd_clash}");
        let yaml_body = r_clash.text().await.unwrap();
        assert!(yaml_body.contains("proxies:"));

        // sing-box UA -> sing-box JSON + Content-Disposition
        let r_sb = client
            .get(format!("{base}/{token}"))
            .header("User-Agent", "SFA/1.14.6 (606; sing-box 1.14.6; language en)")
            .send()
            .await
            .unwrap();
        assert_eq!(r_sb.status(), 200);
        assert!(r_sb
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("application/json"));
        let cd_sb = r_sb
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(cd_sb.contains("filename*=UTF-8''%E9%A6%99%E6%B8%AF%E4%B8%93%E7%BA%BF.json"), "got {cd_sb}");
        let sb_json = read_json(r_sb).await;
        assert!(sb_json["outbounds"].is_array());

        // ?target=singbox overrides Clash UA; unknown target returns 400
        let r_override = client
            .get(format!("{base}/{token}?target=singbox"))
            .header("User-Agent", "clash-verge/v2.2.3")
            .send()
            .await
            .unwrap();
        assert_eq!(r_override.status(), 200);
        assert!(r_override
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("application/json"));

        let r_bad_target = client
            .get(format!("{base}/{token}?target=v2ray"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_bad_target.status(), 400);

        // HEAD /<token> returns 200 with Content-Disposition and empty body
        let r_head = client
            .head(format!("{base}/{token}"))
            .header("User-Agent", "sing-box/1.14.6")
            .send()
            .await
            .unwrap();
        assert_eq!(r_head.status(), 200);
        assert!(r_head.headers().get(reqwest::header::CONTENT_DISPOSITION).is_some());
        assert!(r_head.bytes().await.unwrap().is_empty());

        // Explicit /<token>/mihomo also sets Content-Disposition
        let r_mh = client
            .get(format!("{base}/{token}/mihomo"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_mh.status(), 200);
        assert!(r_mh.headers().get(reqwest::header::CONTENT_DISPOSITION).is_some());
    }

    #[tokio::test]
    async fn remote_subscription_end_to_end_flow() {
        let tmp = tempfile::tempdir().unwrap();
        let state = test_state(tmp.path());
        state
            .db
            .put_file(
                "sub",
                "rules/default.yaml",
                "groups:\n  - name: Proxy\n    type: select\n    include: '.*'\nrules:\n  - { ip_is_private: true, target: DIRECT }\nfinal: Proxy\n",
                "test",
                None,
            )
            .unwrap();

        // Start a mock upstream airport server returning Clash YAML + Subscription-Userinfo
        let upstream_router = Router::new().route(
            "/sub",
            get(|| async {
                let mut h = HeaderMap::new();
                h.insert(
                    "subscription-userinfo",
                    "upload=1024; download=2048; total=1048576; expire=1900000000"
                        .parse()
                        .unwrap(),
                );
                h.insert("profile-update-interval", "12".parse().unwrap());
                let body = r#"
proxies:
  - name: "剩余流量：100GB"
    type: ss
    server: 1.2.3.4
    port: 8388
    cipher: aes-256-gcm
    password: pw
  - name: "HK 01"
    type: ss
    server: 8.8.8.8
    port: 8388
    cipher: aes-256-gcm
    password: pw
    tfo: true
  - name: "JP 01"
    type: ss
    server: 9.9.9.9
    port: 8388
    cipher: aes-256-gcm
    password: pw
"#;
                (StatusCode::OK, h, body)
            }),
        );
        let up_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_addr = up_listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(up_listener, upstream_router).await.unwrap() });
        let upstream_url = format!("http://{up_addr}/sub");

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // Login
        let login = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        let cookie = login
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Create remote subscription with prefix + invalid filter + immediate fetch
        let r = with_json(
            client
                .post(format!("{base}/v1/remote-subs"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({
                "name": "ProviderA",
                "url": upstream_url,
                "tags": ["airport"],
                "filterInvalid": true,
                "renamePrefix": "[A] ",
                "fetchNow": true
            }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 201);
        let created = read_json(r).await;
        assert_eq!(created["fetch"]["ok"], true);
        assert_eq!(created["fetch"]["rawCount"], 3);
        assert_eq!(created["fetch"]["filteredCount"], 1);
        assert_eq!(created["remoteSub"]["nodeCount"], 2);
        assert_eq!(
            created["remoteSub"]["userinfoParsed"]["total"],
            1048576
        );
        let remote_id = created["remoteSub"]["id"].as_str().unwrap().to_string();

        // Create a DotHub subscription selecting only remote:ProviderA tag
        let sub_resp = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({
                    "name": "agg",
                    "rules": "default",
                    "nodes": { "tags": ["remote:ProviderA"] }
                }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let tok = sub_resp["token"].as_str().unwrap();

        // Fetch unified subscription URL and verify rendered nodes + Subscription-Userinfo + Profile-Update-Interval
        let r_sub = client
            .get(format!("{base}/{tok}"))
            .header("User-Agent", "clash.meta/1.19.0")
            .send()
            .await
            .unwrap();
        assert_eq!(r_sub.status(), 200);
        assert_eq!(
            r_sub
                .headers()
                .get("subscription-userinfo")
                .unwrap()
                .to_str()
                .unwrap(),
            "upload=1024; download=2048; total=1048576; expire=1900000000"
        );
        assert_eq!(
            r_sub
                .headers()
                .get("profile-update-interval")
                .unwrap()
                .to_str()
                .unwrap(),
            "12"
        );
        let yaml = r_sub.text().await.unwrap();
        assert!(yaml.contains("[A] HK 01"), "missing HK node: {yaml}");
        assert!(yaml.contains("[A] JP 01"), "missing JP node: {yaml}");
        assert!(!yaml.contains("剩余流量"), "info node leaked: {yaml}");

        // Manual refresh, PATCH clearing optional fields with null, and delete endpoints work
        let r_ref = client
            .post(format!("{base}/v1/remote-subs/{remote_id}/refresh"))
            .header("Cookie", &cookie)
            .header("X-Portal", "1")
            .send()
            .await
            .unwrap();
        assert_eq!(r_ref.status(), 200);

        let r_patch = with_json(
            client
                .patch(format!("{base}/v1/remote-subs/{remote_id}"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "renamePrefix": null, "refetch": true }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r_patch.status(), 200);
        let patched = read_json(r_patch).await;
        assert!(patched["remoteSub"]["renamePrefix"].is_null());
        let names: Vec<&str> = patched["remoteSub"]["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"HK 01"), "prefix was not cleared: {names:?}");

        let r_del = client
            .delete(format!("{base}/v1/remote-subs/{remote_id}"))
            .header("Cookie", &cookie)
            .header("X-Portal", "1")
            .send()
            .await
            .unwrap();
        assert_eq!(r_del.status(), 200);
    }

    #[tokio::test]
    async fn dae_subscription_endpoints_templates_and_openwrt_dotfiles_flow() {
        let tmp = tempfile::tempdir().unwrap();
        let state = test_state(tmp.path());
        state
            .db
            .put_file(
                "sub",
                "rules/default.yaml",
                "groups:\n  - name: Proxy\n    type: select\n    include: '.*'\nrules:\n  - { ip_is_private: true, target: DIRECT }\n  - { domain_suffix: [github.com], target: Proxy }\nfinal: Proxy\n",
                "test",
                None,
            )
            .unwrap();
        let node: crate::schema::ProxyNode = serde_json::from_value(json!({
            "name": "JP 01",
            "type": "ss",
            "server": "1.2.3.4",
            "port": 8388,
            "method": "aes-256-gcm",
            "password": "secret"
        }))
        .unwrap();
        state.db.create_node(node, &[], true, "test").unwrap();

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        let login = with_json(
            client.post(format!("{base}/v1/login")),
            json!({ "password": "secret-password" }),
        )
        .send()
        .await
        .unwrap();
        let cookie = login
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // 1. Built-in dae template is read-only (403 on PUT/DELETE)
        let r_ro = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=templates/base/dae.dae"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "global {\n  log_level: warn\n}\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r_ro.status(), 403);

        // 2. Invalid .dae template rejected (400)
        let r_bad = with_json(
            client
                .put(format!("{base}/v1/files?space=sub&path=templates/router/broken.dae"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "content": "global {\n  log_level: warn\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r_bad.status(), 400);

        // 3. Valid custom .dae templates (global default & per-sub override)
        let global_dae = "global {\n  tproxy_port: 12345\n  lan_interface: br-lan\n  wan_interface: auto\n  log_level: warn\n}\n";
        let custom_dae = "global {\n  tproxy_port: 54321\n  lan_interface: br-lan\n  wan_interface: eth0\n  log_level: debug\n}\n";
        for (p, c) in [
            ("templates/router/global.dae", global_dae),
            ("templates/router/ax6000.dae", custom_dae),
        ] {
            let r = with_json(
                client
                    .put(format!("{base}/v1/files?space=sub&path={p}"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "content": c }),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(r.status(), 200, "failed creating {p}");
        }

        // Set global default dae template
        let r_def = with_json(
            client
                .put(format!("{base}/v1/templates/defaults"))
                .header("Cookie", &cookie)
                .header("X-Portal", "1"),
            json!({ "dae": "templates/router/global.dae" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r_def.status(), 200);

        // Create subscription inheriting global dae template + one overriding to ax6000.dae
        let sub_inh = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "name": "router-inherit", "rules": "default" }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let tok_inh = sub_inh["token"].as_str().unwrap().to_string();
        assert_eq!(
            sub_inh["links"]["dae"].as_str().unwrap(),
            format!("{base}/{tok_inh}/dae")
        );

        let sub_ov = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/subscriptions"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({
                    "name": "router-ax6000",
                    "rules": "default",
                    "daeTemplate": "templates/router/ax6000.dae",
                }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let tok_ov = sub_ov["token"].as_str().unwrap().to_string();

        // Deleting a referenced dae template is refused (400)
        let r_del_guard = client
            .delete(format!("{base}/v1/files?space=sub&path=templates/router/ax6000.dae"))
            .header("Cookie", &cookie)
            .header("X-Portal", "1")
            .send()
            .await
            .unwrap();
        assert_eq!(r_del_guard.status(), 400);

        // 4. Explicit /<token>/dae uses global default template for inherit sub
        let r_dae = client
            .get(format!("{base}/{tok_inh}/dae"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_dae.status(), 200);
        assert!(r_dae
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("text/plain"));
        let cd_dae = r_dae
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(cd_dae.contains("router-inherit.dae"), "got {cd_dae}");
        let body_inh = r_dae.text().await.unwrap();
        assert!(body_inh.contains("tproxy_port: 12345"));
        assert!(body_inh.contains("domain(suffix: 'github.com') -> proxy"));

        // 5. Unified /<token> auto-detects dae & honk-core UAs, and ?target=dae overrides Clash UA
        let r_ua_honk = client
            .get(format!("{base}/{tok_ov}"))
            .header("User-Agent", "honk-core/0.4.2")
            .send()
            .await
            .unwrap();
        assert_eq!(r_ua_honk.status(), 200);
        let body_ov = r_ua_honk.text().await.unwrap();
        assert!(body_ov.contains("tproxy_port: 54321"));
        assert!(body_ov.contains("wan_interface: eth0"));

        let r_q_dae = client
            .get(format!("{base}/{tok_ov}?target=dae"))
            .header("User-Agent", "clash-verge/v2.2.3")
            .send()
            .await
            .unwrap();
        assert_eq!(r_q_dae.status(), 200);
        assert!(r_q_dae.text().await.unwrap().contains("tproxy_port: 54321"));

        // 6. Preview endpoint supports format=dae
        let prev = read_json(
            client
                .get(format!("{base}/v1/subscriptions/router-ax6000/preview?format=dae"))
                .header("Cookie", &cookie)
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(prev["format"], "dae");
        assert!(prev["content"].as_str().unwrap().contains("tproxy_port: 54321"));

        // 7. OpenWrt standalone dotfiles layer: skips common/, serves TSV & root-relative install.sh
        for (path, content) in [
            ("common/.bashrc", "export FOO=1\n"),
            ("openwrt/etc/config/dothub-sync", "config main 'main'\n"),
        ] {
            let r = with_json(
                client
                    .put(format!("{base}/v1/files?space=dotfiles&path={path}"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "content": content }),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(r.status(), 200);
        }

        let df_tok = read_json(
            with_json(
                client
                    .post(format!("{base}/v1/dotfiles/tokens"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "name": "ax6000", "system": "openwrt" }),
            )
            .send()
            .await
            .unwrap(),
        )
        .await;
        let tok = df_tok["token"].as_str().unwrap();

        let tsv_resp = client
            .get(format!("{base}/dotfiles/{tok}/manifest?format=tsv"))
            .send()
            .await
            .unwrap();
        assert_eq!(tsv_resp.status(), 200);
        let tsv = tsv_resp.text().await.unwrap();
        assert!(tsv.contains("etc/config/dothub-sync\topenwrt/etc/config/dothub-sync\t"));
        assert!(!tsv.contains(".bashrc"), "common/ must not leak into openwrt: {tsv}");

        let sh_resp = client
            .get(format!("{base}/dotfiles/{tok}/install.sh"))
            .send()
            .await
            .unwrap();
        assert_eq!(sh_resp.status(), 200);
        let sh = sh_resp.text().await.unwrap();
        assert!(sh.contains(r#"DEST="/$TARGET""#));
        assert!(sh.contains("uclient-fetch"));

        // 8. dothub-sync: .dothub-sync.yaml metadata, {{ sub:... }} dynamic template rendering,
        //    ETag consistency, ?format=sync-tsv, and /dothub-sync client script endpoint.
        let sync_cfg = concat!(
            "files:\n",
            "  etc/honk/config.dae:\n",
            "    mode: \"0600\"\n",
            "    validate: \"honk-core validate -c %s\"\n",
            "    reload: \"honk-core reload\"\n",
            "  etc/config/network:\n",
            "    manual: true\n",
            "    reload: \"/etc/init.d/network reload\"\n",
        );
        let dae_template_dotfile = concat!(
            "global { dial_mode: domain++ }\n",
            "{{ sub:router-inherit:dae.node }}\n",
            "{{ sub:router-inherit:dae.group }}\n",
            "routing {\n",
            "  # custom router rule\n",
            "  {{ sub:router-inherit:dae.routing_rules }}\n",
            "}\n",
        );
        for (path, content) in [
            ("openwrt/.dothub-sync.yaml", sync_cfg),
            ("openwrt/etc/honk/config.dae", dae_template_dotfile),
            ("openwrt/etc/config/network", "config interface 'lan'\n"),
        ] {
            let r = with_json(
                client
                    .put(format!("{base}/v1/files?space=dotfiles&path={path}"))
                    .header("Cookie", &cookie)
                    .header("X-Portal", "1"),
                json!({ "content": content }),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(r.status(), 200, "failed creating {path}");
        }

        // Manifest JSON includes sync metadata, excludes .dothub-sync.yaml, and hashes rendered content
        let mf_resp = client
            .get(format!("{base}/dotfiles/{tok}/manifest.json"))
            .send()
            .await
            .unwrap();
        assert_eq!(mf_resp.status(), 200);
        let etag1 = mf_resp
            .headers()
            .get(reqwest::header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let mf = read_json(mf_resp).await;
        let files = mf["files"].as_array().unwrap();
        assert!(
            !files.iter().any(|f| f["target"] == ".dothub-sync.yaml"),
            ".dothub-sync.yaml must not be distributed"
        );
        let honk_entry = files
            .iter()
            .find(|f| f["target"] == "etc/honk/config.dae")
            .unwrap();
        assert_eq!(honk_entry["mode"], "0600");
        assert_eq!(honk_entry["validate"], "honk-core validate -c %s");
        assert_eq!(honk_entry["reload"], "honk-core reload");
        assert!(honk_entry.get("manual").is_none());
        let net_entry = files
            .iter()
            .find(|f| f["target"] == "etc/config/network")
            .unwrap();
        assert_eq!(net_entry["manual"], true);

        // Raw endpoint serves rendered template whose sha256 matches manifest.json
        let raw_dae = client
            .get(format!("{base}/dotfiles/{tok}/raw/openwrt/etc/honk/config.dae"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(raw_dae.contains("global { dial_mode: domain++ }"));
        assert!(raw_dae.contains("node {"));
        assert!(raw_dae.contains("group {"));
        assert!(raw_dae.contains("domain(suffix: 'github.com') -> proxy"));
        assert!(!raw_dae.contains("{{ sub:"));
        assert_eq!(
            honk_entry["sha256"].as_str().unwrap(),
            crate::crypto::sha256_hex(&raw_dae)
        );

        // ?format=sync-tsv returns 7-column TSV with metadata
        let stsv = client
            .get(format!("{base}/dotfiles/{tok}/manifest?format=sync-tsv"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(stsv.contains(
            "etc/honk/config.dae\topenwrt/etc/honk/config.dae\t"
        ));
        assert!(stsv.contains("\t0600\t0\thonk-core validate -c %s\thonk-core reload"));
        assert!(stsv.contains("\t\t1\t\t/etc/init.d/network reload"));

        // Conditional ETag 304 works on sync-tsv
        let r_304 = client
            .get(format!("{base}/dotfiles/{tok}/manifest?format=sync-tsv"))
            .header("If-None-Match", &etag1)
            .send()
            .await
            .unwrap();
        assert_eq!(r_304.status(), 304);

        // /dothub-sync endpoint (both new and legacy) returns the client script
        let sync_sh = client
            .get(format!("{base}/dotfiles/{tok}/dothub-sync"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(sync_sh.starts_with("#!/bin/sh\n"));
        assert!(sync_sh.contains("format=sync-tsv"));
        assert!(sync_sh.contains("STANDALONE=1"));

        let legacy_sync_sh = client
            .get(format!("{base}/d/{tok}/openwrt/dothub-sync"))
            .send()
            .await
            .unwrap();
        assert_eq!(legacy_sync_sh.status(), 200);
        assert!(legacy_sync_sh.text().await.unwrap().contains("dothub-sync"));

        // Tokens list exposes syncSh
        let tok_list = read_json(
            client
                .get(format!("{base}/v1/dotfiles/tokens"))
                .header("Cookie", &cookie)
                .send()
                .await
                .unwrap(),
        )
        .await;
        let ax = tok_list["tokens"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "ax6000")
            .unwrap();
        assert_eq!(
            ax["syncSh"].as_str().unwrap(),
            format!("{base}/d/{tok}/openwrt/dothub-sync")
        );
    }
}
