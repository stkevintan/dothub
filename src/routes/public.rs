//! Public (token-authenticated or mirror) endpoints:
//! - `/<token>` (UA auto-detect + `?target=`), `/<token>/mihomo`, `/<token>/singbox`, `/<token>/dae`, `/<token>/lists/<name>.(srs|json|list)`
//! - `/gh/<upstream>`
//! - `/dotfiles/<token>/(manifest|raw/*|install.sh|install.ps1)`

use crate::crypto::sha256_hex;
use crate::dotfiles::{
    build_tar, manifest_etag, render_dotfile_template, render_install_ps1, render_install_sh,
    render_sync_client_sh, resolve_dotfiles, ResolvedDotfile,
};
use crate::lists::{
    parse_clash_rule_set, parse_rule_set_file, parse_singbox_rule_set, RuleList, StoredRuleSet,
};
use crate::mirror::{content_type_for_path, fetch_cached, mirror_upstream};
use crate::routes::AppState;
use std::time::Duration;
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;

fn text_resp(status: StatusCode, content_type: &str, body: impl Into<Vec<u8>>, cache: &str) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, content_type.parse().unwrap());
    headers.insert(header::CACHE_CONTROL, cache.parse().unwrap());
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    (status, headers, body.into()).into_response()
}

pub async fn mirror_gh(
    State(state): State<AppState>,
    Path(rest): Path<String>,
) -> Response {
    let Some(upstream) = mirror_upstream(&rest) else {
        return text_resp(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", "invalid mirror path", "no-store");
    };
    let ct = content_type_for_path(&rest);
    match fetch_cached(&state.http, &state.config.cache_dir, "mirror", &upstream, Duration::from_secs(3600)).await {
        Ok(bytes) => text_resp(StatusCode::OK, ct, bytes, "public, max-age=3600"),
        Err(e) => text_resp(
            StatusCode::BAD_GATEWAY,
            "text/plain; charset=utf-8",
            format!("mirror fetch failed: {e}"),
            "no-store",
        ),
    }
}

pub async fn sub_mihomo(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    serve_subscription(&state, &token, "mihomo", &headers, false)
}

pub async fn sub_singbox(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    serve_subscription(&state, &token, "singbox", &headers, false)
}

pub async fn sub_dae(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    serve_subscription(&state, &token, "dae", &headers, false)
}

pub(crate) fn parse_target_param(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "mihomo" | "clash" | "clashmeta" | "clash.meta" | "meta" => Some("mihomo"),
        "singbox" | "sing-box" | "sb" => Some("singbox"),
        "dae" | "daed" | "honk" | "honk-core" => Some("dae"),
        _ => None,
    }
}

pub(crate) fn detect_explicit_target_from_ua(headers: &HeaderMap) -> Option<&'static str> {
    let ua = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok())?;
    let lower = ua.to_ascii_lowercase();
    if lower.contains("sing-box")
        || lower.contains("singbox")
        || lower.contains("hiddify")
        || lower.contains("nekobox")
    {
        return Some("singbox");
    }
    let tokens: Vec<&str> = lower
        .split(|c: char| c.is_whitespace() || c == ';' || c == ',' || c == '(' || c == ')')
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.iter().any(|tok| {
        tok.starts_with("sfa/")
            || tok.starts_with("sfi/")
            || tok.starts_with("sfm/")
            || tok.starts_with("sft/")
    }) {
        return Some("singbox");
    }
    if tokens.iter().any(|tok| {
        *tok == "dae"
            || tok.starts_with("dae/")
            || *tok == "daed"
            || tok.starts_with("daed/")
            || *tok == "honk"
            || tok.starts_with("honk/")
            || *tok == "honk-core"
            || tok.starts_with("honk-core/")
    }) {
        return Some("dae");
    }
    if lower.contains("clash")
        || lower.contains("mihomo")
        || lower.contains("stash")
        || lower.contains("flclash")
    {
        return Some("mihomo");
    }
    None
}

#[cfg(test)]
pub(crate) fn detect_target_from_ua(headers: &HeaderMap) -> &'static str {
    detect_explicit_target_from_ua(headers).unwrap_or("mihomo")
}

pub fn sub_auto_for_loaded(
    state: &AppState,
    sub: &crate::db::StoredSubscription,
    token: &str,
    target_param: Option<&str>,
    headers: &HeaderMap,
) -> Response {
    let target: &str = match target_param {
        Some(raw) if !raw.trim().is_empty() => match parse_target_param(raw) {
            Some(t) => t,
            None => {
                return text_resp(
                    StatusCode::BAD_REQUEST,
                    "text/plain; charset=utf-8",
                    "unknown target, expected \"mihomo\", \"singbox\", or \"dae\"",
                    "no-store",
                );
            }
        },
        _ => {
            if sub.clients.len() == 1 {
                sub.clients[0].as_str()
            } else if let Some(explicit) = detect_explicit_target_from_ua(headers) {
                explicit
            } else if sub.supports_client("mihomo") {
                "mihomo"
            } else {
                sub.clients.first().map(String::as_str).unwrap_or("mihomo")
            }
        }
    };
    serve_subscription_loaded(state, sub, token, target, headers, true)
}

fn serve_subscription(
    state: &AppState,
    token: &str,
    target: &str,
    headers: &HeaderMap,
    vary_ua: bool,
) -> Response {
    let sub = match state.db.find_subscription_by_token(token) {
        Ok(Some(s)) => s,
        Ok(None) => return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store"),
        Err(e) => {
            tracing::error!("find_subscription_by_token failed: {e}");
            return text_resp(StatusCode::INTERNAL_SERVER_ERROR, "text/plain; charset=utf-8", "internal error", "no-store");
        }
    };
    serve_subscription_loaded(state, &sub, token, target, headers, vary_ua)
}

fn serve_subscription_loaded(
    state: &AppState,
    sub: &crate::db::StoredSubscription,
    token: &str,
    target: &str,
    headers: &HeaderMap,
    vary_ua: bool,
) -> Response {
    if !sub.supports_client(target) {
        return text_resp(
            StatusCode::BAD_REQUEST,
            "text/plain; charset=utf-8",
            format!(
                "subscription \"{}\" does not support target \"{target}\" (enabled: {})",
                sub.name,
                sub.clients.join(", ")
            ),
            "no-store",
        );
    }
    let origin = state.origin_from_headers(headers);
    let list_base = format!("{origin}/{token}/lists");
    let singbox_http_clients = singbox_supports_http_clients(headers);
    match state.render_for_subscription_with_meta(
        &sub.name,
        target,
        Some(&list_base),
        Some(&origin),
        singbox_http_clients,
    ) {
        Ok((body, meta)) => {
            let ct = match target {
                "singbox" => "application/json; charset=utf-8",
                "dae" => "text/plain; charset=utf-8",
                _ => "text/yaml; charset=utf-8",
            };
            let mut resp_headers = HeaderMap::new();
            resp_headers.insert(header::CONTENT_TYPE, ct.parse().unwrap());
            resp_headers.insert(
                header::CONTENT_DISPOSITION,
                content_disposition_header(&sub.name, target).parse().unwrap(),
            );
            resp_headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            resp_headers.insert(
                "profile-update-interval",
                meta.profile_update_interval.to_string().parse().unwrap(),
            );
            if let Some(ref ui) = meta.userinfo {
                if let Ok(val) = ui.parse() {
                    resp_headers.insert("subscription-userinfo", val);
                }
            }
            if vary_ua {
                resp_headers.insert(header::VARY, "User-Agent".parse().unwrap());
            }
            (StatusCode::OK, resp_headers, body).into_response()
        }
        Err(e) => {
            tracing::error!("render {target} for {} failed: {e}", sub.name);
            text_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                format!("render failed: {e}"),
                "no-store",
            )
        }
    }
}

fn content_disposition_header(sub_name: &str, target: &str) -> String {
    let ext = match target {
        "singbox" => "json",
        "dae" => "dae",
        _ => "yaml",
    };
    let cleaned: String = sub_name
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
        .collect();
    let base = cleaned.trim();
    let utf8_name = if base.is_empty() { "dothub" } else { base };

    let ascii_raw: String = utf8_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(*c, '-' | '_' | '.' | ' '))
        .collect();
    let ascii_trimmed = ascii_raw.trim().trim_matches('.');
    let ascii_name = if ascii_trimmed.is_empty() {
        "dothub"
    } else {
        ascii_trimmed
    };

    let encoded = percent_encode_rfc5987(&format!("{utf8_name}.{ext}"));
    format!("attachment; filename=\"{ascii_name}.{ext}\"; filename*=UTF-8''{encoded}")
}

fn percent_encode_rfc5987(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.as_bytes() {
        let is_attr_char = b.is_ascii_alphanumeric()
            || matches!(
                *b,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            );
        if is_attr_char {
            out.push(*b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// Whether the requesting sing-box client supports top-level `http_clients` /
/// per-rule-set `http_client` (added in sing-box 1.14).
///
/// Defaults to `true` (matching Portal preview and current sing-box 1.14+),
/// and downgrades to legacy `download_detour` only when `User-Agent` explicitly
/// reports a numeric `sing-box` version older than 1.14.0.
fn singbox_supports_http_clients(headers: &HeaderMap) -> bool {
    let Some(ua) = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let lower = ua.to_ascii_lowercase();
    let mut tokens = lower
        .split(|c: char| c.is_whitespace() || c == ';' || c == ',' || c == '(' || c == ')')
        .filter(|t| !t.is_empty())
        .peekable();
    while let Some(token) = tokens.next() {
        if let Some(ver) = token.strip_prefix("sing-box/") {
            if let Some(parsed) = parse_version(ver) {
                return parsed >= (1, 14, 0);
            }
            continue;
        }
        // Official apps send e.g. "SFA/1.14.6 (606; sing-box 1.14.6; language en)".
        if token == "sing-box" {
            if let Some(ver) = tokens.peek() {
                if let Some(parsed) = parse_version(ver) {
                    return parsed >= (1, 14, 0);
                }
            }
        }
    }
    true
}

/// Parse the leading numeric `major.minor[.patch]` of a sing-box version string
/// (with optional leading `v` and trailing `-alpha`/`-rc`/`+commit` suffix).
/// Returns `None` when a valid `major.minor` pair cannot be extracted.
fn parse_version(v: &str) -> Option<(u32, u32, u32)> {
    let v = v.strip_prefix('v').unwrap_or(v);
    let mut parts = v.split('.');
    let major_str: String = parts.next()?.chars().take_while(|c| c.is_ascii_digit()).collect();
    let minor_str: String = parts.next()?.chars().take_while(|c| c.is_ascii_digit()).collect();
    if major_str.is_empty() || minor_str.is_empty() {
        return None;
    }
    let major = major_str.parse().ok()?;
    let minor = minor_str.parse().ok()?;
    let patch = parts
        .next()
        .and_then(|p| {
            let d: String = p.chars().take_while(|c| c.is_ascii_digit()).collect();
            if d.is_empty() { None } else { d.parse().ok() }
        })
        .unwrap_or(0);
    Some((major, minor, patch))
}

/// Serve `/<token>/lists/<name>.(srs|json|list)` for local, inline, and single-source remote rule sets.
pub async fn sub_list(
    State(state): State<AppState>,
    Path((token, rest)): Path<(String, String)>,
) -> Response {
    let sub = match state.db.find_subscription_by_token(&token) {
        Ok(Some(s)) => s,
        Ok(None) => return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store"),
        Err(_) => return text_resp(StatusCode::INTERNAL_SERVER_ERROR, "text/plain; charset=utf-8", "internal error", "no-store"),
    };

    let (name, ext) = if let Some(n) = rest.strip_suffix(".srs") {
        (n, "srs")
    } else if let Some(n) = rest.strip_suffix(".json") {
        (n, "json")
    } else if let Some(n) = rest.strip_suffix(".list") {
        (n, "list")
    } else {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    };

    let sub_space = &state.config.sub_space;
    let load_stored = |target_name: &str| -> Option<Result<StoredRuleSet, anyhow::Error>> {
        [
            (format!("rule-sets/{target_name}.yaml"), "rule-sets", "yaml"),
            (format!("rule-sets/{target_name}.json"), "rule-sets", "json"),
            (format!("lists/{target_name}.yaml"), "lists", "yaml"),
        ]
        .into_iter()
        .find_map(|(path, dir, fext)| {
            state
                .db
                .get_file(sub_space, &path)
                .ok()
                .flatten()
                .map(|f| parse_rule_set_file(target_name, &f.content, dir, fext))
        })
    };

    // First check inline `rule_sets` in the subscription's routing YAML, then fall back to stored files.
    let inline_entry = state
        .load_sub_bundle(&sub.name, None)
        .ok()
        .and_then(|(_, rules, _, _, _, _, _, _)| rules.rule_sets.get(name).cloned());

    let parsed = match inline_entry {
        Some(crate::schema::InlineRuleSet::Remote {
            mihomo,
            singbox,
            behavior,
            ..
        }) => StoredRuleSet::Remote(crate::lists::RemoteRuleSet {
            behavior,
            mihomo,
            singbox,
            format: None,
        }),
        Some(crate::schema::InlineRuleSet::List { list }) => match load_stored(&list) {
            Some(Ok(p)) => p,
            Some(Err(e)) => {
                return text_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "text/plain; charset=utf-8",
                    format!("invalid rule set: {e}"),
                    "no-store",
                )
            }
            None => {
                return text_resp(
                    StatusCode::NOT_FOUND,
                    "text/plain; charset=utf-8",
                    "rule set not found",
                    "no-store",
                )
            }
        },
        None => match load_stored(name) {
            Some(Ok(p)) => p,
            Some(Err(e)) => {
                return text_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "text/plain; charset=utf-8",
                    format!("invalid rule set: {e}"),
                    "no-store",
                )
            }
            None => {
                return text_resp(
                    StatusCode::NOT_FOUND,
                    "text/plain; charset=utf-8",
                    "rule set not found",
                    "no-store",
                )
            }
        },
    };

    let rule_list: RuleList = match parsed {
        StoredRuleSet::Local(rl) => rl,
        StoredRuleSet::Remote(r) => {
            if ext == "list" {
                let Some(sb_url) = r.singbox.as_deref() else {
                    return text_resp(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", "no singbox URL to convert", "no-store");
                };
                match fetch_cached(&state.http, &state.config.cache_dir, "mirror", sb_url, Duration::from_secs(3600)).await {
                    Ok(bytes) => {
                        let text = String::from_utf8_lossy(&bytes);
                        match parse_singbox_rule_set(&text, false, name) {
                            Ok(rl) => rl,
                            Err(e) => return text_resp(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("convert failed: {e}"), "no-store"),
                        }
                    }
                    Err(e) => return text_resp(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("upstream fetch failed: {e}"), "no-store"),
                }
            } else {
                // .srs or .json from mihomo source
                let Some(mh_url) = r.mihomo.as_deref() else {
                    return text_resp(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", "no mihomo URL to convert", "no-store");
                };
                match fetch_cached(&state.http, &state.config.cache_dir, "mirror", mh_url, Duration::from_secs(3600)).await {
                    Ok(bytes) => {
                        let text = String::from_utf8_lossy(&bytes);
                        match parse_clash_rule_set(&text, r.behavior.as_deref(), false, name) {
                            Ok(rl) => rl,
                            Err(e) => return text_resp(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("convert failed: {e}"), "no-store"),
                        }
                    }
                    Err(e) => return text_resp(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("upstream fetch failed: {e}"), "no-store"),
                }
            }
        }
    };

    match ext {
        "list" => text_resp(
            StatusCode::OK,
            "text/plain; charset=utf-8",
            rule_list.to_mihomo_text(),
            "public, max-age=300",
        ),
        "json" => text_resp(
            StatusCode::OK,
            "application/json; charset=utf-8",
            rule_list.to_singbox_json(false),
            "public, max-age=300",
        ),
        "srs" => {
            let src_json = rule_list.to_singbox_json(true);
            match state.srs.compile_json(&src_json).await {
                Ok(bytes) => text_resp(
                    StatusCode::OK,
                    "application/octet-stream",
                    bytes,
                    "public, max-age=3600",
                ),
                Err(e) => {
                    tracing::error!("srs compile failed for {name}: {e}");
                    text_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "text/plain; charset=utf-8",
                        format!("srs compile failed: {e}"),
                        "no-store",
                    )
                }
            }
        }
        _ => unreachable!(),
    }
}

#[derive(Deserialize)]
pub struct DotfilesQuery {
    pub format: Option<String>,
}

fn verify_dotfiles_system(
    state: &AppState,
    token: &str,
    expected_system: Option<&str>,
) -> Result<String, Response> {
    let Some(system) = state.db.verify_dotfiles_token(token).ok().flatten() else {
        return Err(text_resp(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            "not found",
            "no-store",
        ));
    };
    if let Some(exp) = expected_system {
        if system != exp {
            return Err(text_resp(
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                "not found",
                "no-store",
            ));
        }
    }
    Ok(system)
}

fn etag_matches(headers: &HeaderMap, etag: &str) -> bool {
    fn norm(s: &str) -> &str {
        let t = s.trim();
        t.strip_prefix("W/").unwrap_or(t)
    }
    let Some(val) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let target = norm(etag);
    val.split(',').any(|part| {
        let p = part.trim();
        p == "*" || norm(p) == target
    })
}

fn render_dotfile_content(
    state: &AppState,
    origin: &str,
    content: &str,
) -> Result<String, anyhow::Error> {
    if !content.contains("{{") {
        return Ok(content.to_string());
    }
    render_dotfile_template(content, |sub_name, target| {
        let list_base = state
            .db
            .get_subscription(sub_name)
            .ok()
            .flatten()
            .and_then(|s| s.token)
            .map(|tok| format!("{origin}/{tok}/lists"));
        state.render_for_subscription(sub_name, target, list_base.as_deref(), Some(origin), true)
    })
}

fn resolve_rendered_dotfiles(
    state: &AppState,
    system: &str,
    origin: &str,
) -> Result<Vec<(ResolvedDotfile, String)>, Response> {
    let entries = match state.db.list_files("dotfiles", None) {
        Ok(v) => v,
        Err(_) => {
            return Err(text_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                "internal error",
                "no-store",
            ))
        }
    };
    let by_path: std::collections::HashMap<&str, &str> = entries
        .iter()
        .map(|e| (e.path.as_str(), e.content.as_str()))
        .collect();
    let mut out = Vec::new();
    for mut item in resolve_dotfiles(&entries, system) {
        let raw = by_path.get(item.source.as_str()).copied().unwrap_or("");
        let rendered = match render_dotfile_content(state, origin, raw) {
            Ok(v) => v,
            Err(e) => {
                tracing::error!("dotfile template render failed for {}: {e}", item.source);
                return Err(text_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "text/plain; charset=utf-8",
                    format!("dotfile render failed for {}: {e}", item.source),
                    "no-store",
                ));
            }
        };
        if rendered != raw {
            item.sha256 = sha256_hex(&rendered);
        }
        out.push((item, rendered));
    }
    Ok(out)
}

fn serve_dotfiles_manifest(
    state: &AppState,
    system: &str,
    q: &DotfilesQuery,
    headers: &HeaderMap,
) -> Response {
    let origin = state.origin_from_headers(headers);
    let rendered = match resolve_rendered_dotfiles(state, system, &origin) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let files: Vec<ResolvedDotfile> = rendered.into_iter().map(|(f, _)| f).collect();
    let etag = manifest_etag(&files);
    if etag_matches(headers, &etag) {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
    }

    if q.format.as_deref() == Some("sync-tsv") {
        let tsv = files
            .iter()
            .map(|f| {
                format!(
                    "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    f.target,
                    f.source,
                    f.sha256,
                    f.mode.as_deref().unwrap_or(""),
                    if f.manual { "1" } else { "0" },
                    f.validate.as_deref().unwrap_or(""),
                    f.reload.as_deref().unwrap_or(""),
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let mut h = HeaderMap::new();
        h.insert(header::CONTENT_TYPE, "text/tab-separated-values; charset=utf-8".parse().unwrap());
        h.insert(header::ETAG, etag.parse().unwrap());
        h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
        return (StatusCode::OK, h, tsv).into_response();
    }

    if q.format.as_deref() == Some("tsv") {
        let tsv = files
            .iter()
            .map(|f| format!("{}\t{}\t{}", f.target, f.source, f.sha256))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let mut h = HeaderMap::new();
        h.insert(header::CONTENT_TYPE, "text/tab-separated-values; charset=utf-8".parse().unwrap());
        h.insert(header::ETAG, etag.parse().unwrap());
        h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
        return (StatusCode::OK, h, tsv).into_response();
    }

    let mut h = HeaderMap::new();
    h.insert(header::ETAG, etag.parse().unwrap());
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    (
        StatusCode::OK,
        h,
        Json(json!({ "system": system, "files": files })),
    )
        .into_response()
}

fn serve_dotfiles_raw(state: &AppState, system: &str, path: &str, headers: &HeaderMap) -> Response {
    let entries = match state.db.list_files("dotfiles", None) {
        Ok(v) => v,
        Err(_) => {
            return text_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                "internal error",
                "no-store",
            )
        }
    };
    let resolved = resolve_dotfiles(&entries, system);
    if !resolved.iter().any(|f| f.source == path) {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    }
    let origin = state.origin_from_headers(headers);
    match state.db.get_file("dotfiles", path) {
        Ok(Some(f)) => match render_dotfile_content(state, &origin, &f.content) {
            Ok(rendered) => text_resp(StatusCode::OK, "text/plain; charset=utf-8", rendered, "no-store"),
            Err(e) => {
                tracing::error!("dotfile template render failed for {path}: {e}");
                text_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "text/plain; charset=utf-8",
                    format!("dotfile render failed: {e}"),
                    "no-store",
                )
            }
        },
        Ok(None) => text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store"),
        Err(_) => text_resp(StatusCode::INTERNAL_SERVER_ERROR, "text/plain; charset=utf-8", "internal error", "no-store"),
    }
}

fn serve_dotfiles_bundle(state: &AppState, system: &str, headers: &HeaderMap) -> Response {
    let origin = state.origin_from_headers(headers);
    let rendered = match resolve_rendered_dotfiles(state, system, &origin) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let resolved: Vec<ResolvedDotfile> = rendered.iter().map(|(f, _)| f.clone()).collect();
    let etag = manifest_etag(&resolved);
    if etag_matches(headers, &etag) {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
    }
    let mut files = std::collections::BTreeMap::new();
    for (item, content) in rendered {
        files.insert(item.target, content);
    }
    match build_tar(&files) {
        Ok(bytes) => {
            let mut h = HeaderMap::new();
            h.insert(header::CONTENT_TYPE, "application/x-tar".parse().unwrap());
            h.insert(header::ETAG, etag.parse().unwrap());
            h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            (StatusCode::OK, h, bytes).into_response()
        }
        Err(_) => text_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            "text/plain; charset=utf-8",
            "tar error",
            "no-store",
        ),
    }
}

pub async fn dotfiles_manifest(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<DotfilesQuery>,
    headers: HeaderMap,
) -> Response {
    let system = match verify_dotfiles_system(&state, &token, None) {
        Ok(s) => s,
        Err(r) => return r,
    };
    serve_dotfiles_manifest(&state, &system, &q, &headers)
}

pub async fn dotfiles_raw(
    State(state): State<AppState>,
    Path((token, path)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let system = match verify_dotfiles_system(&state, &token, None) {
        Ok(s) => s,
        Err(r) => return r,
    };
    serve_dotfiles_raw(&state, &system, &path, &headers)
}

pub async fn dotfiles_install_sh(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let system = match verify_dotfiles_system(&state, &token, None) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let origin = state.origin_from_headers(&headers);
    let body = render_install_sh(&origin, &token, &system);
    text_resp(StatusCode::OK, "text/x-shellscript; charset=utf-8", body, "no-store")
}

pub async fn dotfiles_sync_sh(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let system = match verify_dotfiles_system(&state, &token, None) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let origin = state.origin_from_headers(&headers);
    let body = render_sync_client_sh(&origin, &token, &system);
    text_resp(StatusCode::OK, "text/x-shellscript; charset=utf-8", body, "no-store")
}

pub async fn dotfiles_install_ps1(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let system = match verify_dotfiles_system(&state, &token, None) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let origin = state.origin_from_headers(&headers);
    let body = render_install_ps1(&origin, &token, &system);
    text_resp(StatusCode::OK, "text/plain; charset=utf-8", body, "no-store")
}

pub async fn dotfiles_bundle(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let system = match verify_dotfiles_system(&state, &token, None) {
        Ok(s) => s,
        Err(r) => return r,
    };
    serve_dotfiles_bundle(&state, &system, &headers)
}

pub async fn legacy_dotfiles_manifest(
    State(state): State<AppState>,
    Path((token, system)): Path<(String, String)>,
    Query(q): Query<DotfilesQuery>,
    headers: HeaderMap,
) -> Response {
    let sys = match verify_dotfiles_system(&state, &token, Some(&system)) {
        Ok(s) => s,
        Err(r) => return r,
    };
    serve_dotfiles_manifest(&state, &sys, &q, &headers)
}

pub async fn legacy_dotfiles_raw(
    State(state): State<AppState>,
    Path((token, system, path)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    let sys = match verify_dotfiles_system(&state, &token, Some(&system)) {
        Ok(s) => s,
        Err(r) => return r,
    };
    serve_dotfiles_raw(&state, &sys, &path, &headers)
}

pub async fn legacy_dotfiles_install_sh(
    State(state): State<AppState>,
    Path((token, system)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let sys = match verify_dotfiles_system(&state, &token, Some(&system)) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let origin = state.origin_from_headers(&headers);
    let body = render_install_sh(&origin, &token, &sys);
    text_resp(StatusCode::OK, "text/x-shellscript; charset=utf-8", body, "no-store")
}

pub async fn legacy_dotfiles_sync_sh(
    State(state): State<AppState>,
    Path((token, system)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let sys = match verify_dotfiles_system(&state, &token, Some(&system)) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let origin = state.origin_from_headers(&headers);
    let body = render_sync_client_sh(&origin, &token, &sys);
    text_resp(StatusCode::OK, "text/x-shellscript; charset=utf-8", body, "no-store")
}

pub async fn legacy_dotfiles_install_ps1(
    State(state): State<AppState>,
    Path((token, system)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let sys = match verify_dotfiles_system(&state, &token, Some(&system)) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let origin = state.origin_from_headers(&headers);
    let body = render_install_ps1(&origin, &token, &sys);
    text_resp(StatusCode::OK, "text/plain; charset=utf-8", body, "no-store")
}

pub async fn legacy_dotfiles_bundle(
    State(state): State<AppState>,
    Path((token, system)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let sys = match verify_dotfiles_system(&state, &token, Some(&system)) {
        Ok(s) => s,
        Err(r) => return r,
    };
    serve_dotfiles_bundle(&state, &sys, &headers)
}

#[cfg(test)]
mod tests {
    use super::{
        content_disposition_header, detect_target_from_ua, parse_target_param, parse_version,
        singbox_supports_http_clients,
    };
    use axum::http::{header::USER_AGENT, HeaderMap};

    #[test]
    fn content_disposition_supports_ascii_and_utf8_names() {
        assert_eq!(
            content_disposition_header("my-home", "mihomo"),
            "attachment; filename=\"my-home.yaml\"; filename*=UTF-8''my-home.yaml"
        );
        assert_eq!(
            content_disposition_header("香港节点", "singbox"),
            "attachment; filename=\"dothub.json\"; filename*=UTF-8''%E9%A6%99%E6%B8%AF%E8%8A%82%E7%82%B9.json"
        );
        let sanitized = content_disposition_header("bad/name\"x\r\n", "mihomo");
        assert!(!sanitized.contains('\r'));
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('/'));
        assert!(sanitized.starts_with("attachment; filename=\"badnamex.yaml\";"));
    }

    #[test]
    fn detect_target_from_ua_matches_clients() {
        let check = |ua: Option<&str>| {
            let mut h = HeaderMap::new();
            if let Some(v) = ua {
                h.insert(USER_AGENT, v.parse().unwrap());
            }
            detect_target_from_ua(&h)
        };
        assert_eq!(check(Some("sing-box/1.14.6")), "singbox");
        assert_eq!(check(Some("SFA/1.14.6 (606; sing-box 1.14.6; language en)")), "singbox");
        assert_eq!(check(Some("SFI/1.14.0")), "singbox");
        assert_eq!(check(Some("SFM/1.14.0")), "singbox");
        assert_eq!(check(Some("HiddifyNext/2.0.5")), "singbox");
        assert_eq!(check(Some("NekoBox/1.3.0")), "singbox");
        assert_eq!(check(Some("clash-verge/v2.2.3")), "mihomo");
        assert_eq!(check(Some("mihomo/1.19.0")), "mihomo");
        assert_eq!(check(Some("FlClash/0.8.0")), "mihomo");
        assert_eq!(check(Some("Stash/2.6.0")), "mihomo");
        assert_eq!(check(Some("curl/8.7.1")), "mihomo");
        assert_eq!(check(None), "mihomo");

        assert_eq!(parse_target_param("singbox"), Some("singbox"));
        assert_eq!(parse_target_param("sing-box"), Some("singbox"));
        assert_eq!(parse_target_param("Clash"), Some("mihomo"));
        assert_eq!(parse_target_param("mihomo"), Some("mihomo"));
        assert_eq!(parse_target_param("unknown"), None);
    }

    #[test]
    fn parse_version_parses_singbox_versions() {
        assert_eq!(parse_version("1.14.0"), Some((1, 14, 0)));
        assert_eq!(parse_version("1.14.6"), Some((1, 14, 6)));
        assert_eq!(parse_version("1.15"), Some((1, 15, 0)));
        assert_eq!(parse_version("2.0.0"), Some((2, 0, 0)));
        assert_eq!(parse_version("1.14.0-alpha.1"), Some((1, 14, 0)));
        assert_eq!(parse_version("v1.13.9"), Some((1, 13, 9)));
        assert_eq!(parse_version("1.13.9"), Some((1, 13, 9)));
        assert_eq!(parse_version("1.12.0"), Some((1, 12, 0)));
        assert_eq!(parse_version("dev"), None);
        assert_eq!(parse_version(""), None);
        assert_eq!(parse_version("1"), None);
    }

    #[test]
    fn singbox_supports_http_clients_detects_user_agent() {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            "sing-box/1.14.6 mihomo/1.19.32 v2ray/5.22.0".parse().unwrap(),
        );
        assert!(singbox_supports_http_clients(&headers));

        // Official graphical clients (SFA/SFI/SFM) use a space-separated form.
        let mut sfa = HeaderMap::new();
        sfa.insert(
            USER_AGENT,
            "SFA/1.14.6 (606; sing-box 1.14.6; language en)".parse().unwrap(),
        );
        assert!(singbox_supports_http_clients(&sfa));

        let mut old = HeaderMap::new();
        old.insert(USER_AGENT, "sing-box/1.12.0".parse().unwrap());
        assert!(!singbox_supports_http_clients(&old));

        let mut old_v = HeaderMap::new();
        old_v.insert(USER_AGENT, "sing-box/v1.13.9".parse().unwrap());
        assert!(!singbox_supports_http_clients(&old_v));

        let mut old_sfa = HeaderMap::new();
        old_sfa.insert(
            USER_AGENT,
            "SFA/1.13.0 (602; sing-box 1.13.0; language en)".parse().unwrap(),
        );
        assert!(!singbox_supports_http_clients(&old_sfa));

        // Non-numeric versions and non-sing-box/missing User-Agents default to 1.14+ format.
        let mut dev = HeaderMap::new();
        dev.insert(USER_AGENT, "sing-box/dev".parse().unwrap());
        assert!(singbox_supports_http_clients(&dev));

        let mut curl = HeaderMap::new();
        curl.insert(USER_AGENT, "curl/8.7.1".parse().unwrap());
        assert!(singbox_supports_http_clients(&curl));

        let none = HeaderMap::new();
        assert!(singbox_supports_http_clients(&none));
    }
}
