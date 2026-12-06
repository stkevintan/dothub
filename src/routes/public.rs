//! Public (token-authenticated or mirror) endpoints:
//! - `/<token>/mihomo`, `/<token>/singbox`, `/<token>/lists/<name>.(srs|json|list)`
//! - `/gh/<upstream>`
//! - `/dotfiles/<token>/(manifest|raw/*|install.sh|install.ps1)`

use crate::dotfiles::{build_tar, manifest_etag, render_install_ps1, render_install_sh, resolve_dotfiles};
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
    serve_subscription(&state, &token, "mihomo", &headers)
}

pub async fn sub_singbox(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    serve_subscription(&state, &token, "singbox", &headers)
}

fn serve_subscription(state: &AppState, token: &str, target: &str, headers: &HeaderMap) -> Response {
    let sub = match state.db.find_subscription_by_token(token) {
        Ok(Some(s)) => s,
        Ok(None) => return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store"),
        Err(e) => {
            tracing::error!("find_subscription_by_token failed: {e}");
            return text_resp(StatusCode::INTERNAL_SERVER_ERROR, "text/plain; charset=utf-8", "internal error", "no-store");
        }
    };
    let origin = state.origin_from_headers(headers);
    let list_base = format!("{origin}/{token}/lists");
    match state.render_for_subscription(&sub.name, target, Some(&list_base), Some(&origin)) {
        Ok(body) => {
            let ct = if target == "singbox" {
                "application/json; charset=utf-8"
            } else {
                "text/yaml; charset=utf-8"
            };
            let mut resp_headers = HeaderMap::new();
            resp_headers.insert(header::CONTENT_TYPE, ct.parse().unwrap());
            resp_headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            resp_headers.insert("profile-update-interval", "24".parse().unwrap());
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

/// Serve `/<token>/lists/<name>.(srs|json|list)` for both local rule sets and single-source remote rule sets.
pub async fn sub_list(
    State(state): State<AppState>,
    Path((token, rest)): Path<(String, String)>,
) -> Response {
    match state.db.find_subscription_by_token(&token) {
        Ok(Some(_)) => {}
        Ok(None) => return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store"),
        Err(_) => return text_resp(StatusCode::INTERNAL_SERVER_ERROR, "text/plain; charset=utf-8", "internal error", "no-store"),
    }

    let (name, ext) = if let Some(n) = rest.strip_suffix(".srs") {
        (n, "srs")
    } else if let Some(n) = rest.strip_suffix(".json") {
        (n, "json")
    } else if let Some(n) = rest.strip_suffix(".list") {
        (n, "list")
    } else {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    };

    // Look up in rule-sets/<name>.yaml, rule-sets/<name>.json, or legacy lists/<name>.yaml
    let sub_space = &state.config.sub_space;
    let found = [
        (format!("rule-sets/{name}.yaml"), "rule-sets", "yaml"),
        (format!("rule-sets/{name}.json"), "rule-sets", "json"),
        (format!("lists/{name}.yaml"), "lists", "yaml"),
    ]
    .into_iter()
    .find_map(|(path, dir, fext)| {
        state
            .db
            .get_file(sub_space, &path)
            .ok()
            .flatten()
            .map(|f| (f.content, dir, fext))
    });

    let Some((content, dir, fext)) = found else {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "rule set not found", "no-store");
    };

    let parsed = match parse_rule_set_file(name, &content, dir, fext) {
        Ok(p) => p,
        Err(e) => {
            return text_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                format!("invalid rule set: {e}"),
                "no-store",
            )
        }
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
    pub os: Option<String>,
    pub host: Option<String>,
    pub format: Option<String>,
}

pub async fn dotfiles_manifest(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<DotfilesQuery>,
    headers: HeaderMap,
) -> Response {
    if state.db.verify_dotfiles_token(&token).ok().flatten().is_none() {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    }
    let entries = match state.db.list_files("dotfiles", None) {
        Ok(v) => v,
        Err(_) => return text_resp(StatusCode::INTERNAL_SERVER_ERROR, "text/plain; charset=utf-8", "internal error", "no-store"),
    };
    let files = resolve_dotfiles(&entries, q.os.as_deref(), q.host.as_deref());
    let etag = manifest_etag(&files);
    if headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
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
        Json(json!({ "os": q.os, "host": q.host, "files": files })),
    )
        .into_response()
}

pub async fn dotfiles_raw(
    State(state): State<AppState>,
    Path((token, path)): Path<(String, String)>,
) -> Response {
    if state.db.verify_dotfiles_token(&token).ok().flatten().is_none() {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    }
    match state.db.get_file("dotfiles", &path) {
        Ok(Some(f)) => text_resp(StatusCode::OK, "text/plain; charset=utf-8", f.content, "no-store"),
        Ok(None) => text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store"),
        Err(_) => text_resp(StatusCode::INTERNAL_SERVER_ERROR, "text/plain; charset=utf-8", "internal error", "no-store"),
    }
}

pub async fn dotfiles_install_sh(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<DotfilesQuery>,
    headers: HeaderMap,
) -> Response {
    if state.db.verify_dotfiles_token(&token).ok().flatten().is_none() {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    }
    let origin = state.origin_from_headers(&headers);
    let body = render_install_sh(&origin, &token, q.os.as_deref(), q.host.as_deref());
    text_resp(StatusCode::OK, "text/x-shellscript; charset=utf-8", body, "no-store")
}

pub async fn dotfiles_install_ps1(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<DotfilesQuery>,
    headers: HeaderMap,
) -> Response {
    if state.db.verify_dotfiles_token(&token).ok().flatten().is_none() {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    }
    let origin = state.origin_from_headers(&headers);
    let body = render_install_ps1(&origin, &token, q.os.as_deref(), q.host.as_deref());
    text_resp(StatusCode::OK, "text/plain; charset=utf-8", body, "no-store")
}

pub async fn dotfiles_bundle(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<DotfilesQuery>,
) -> Response {
    if state.db.verify_dotfiles_token(&token).ok().flatten().is_none() {
        return text_resp(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "not found", "no-store");
    }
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
    let resolved = resolve_dotfiles(&entries, q.os.as_deref(), q.host.as_deref());
    let mut files = std::collections::BTreeMap::new();
    for item in resolved {
        if let Ok(Some(f)) = state.db.get_file("dotfiles", &item.source) {
            files.insert(item.target, f.content);
        }
    }
    match build_tar(&files) {
        Ok(bytes) => {
            let mut h = HeaderMap::new();
            h.insert(header::CONTENT_TYPE, "application/x-tar".parse().unwrap());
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
