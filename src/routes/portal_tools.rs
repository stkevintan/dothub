//! Portal utility routes: dotfiles tokens, instant local config verification (`/check`),
//! remote rule-set preview (`/remote-preview`), and space tar export (`/export/:space.tar`).

use crate::dotfiles::build_tar;
use crate::lists::{is_safe_upstream_url, parse_clash_rule_set, parse_singbox_rule_set};
use crate::mirror::fetch_cached;
use crate::routes::{check_portal_auth, json_err, AppState};
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::BTreeSet;

pub async fn list_dotfiles_tokens(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    let origin = state.origin_from_headers(&headers);
    let mut systems_set: BTreeSet<String> = ["linux", "macos", "windows", "openwrt"]
        .into_iter()
        .map(String::from)
        .collect();
    if let Ok(files) = state.db.list_files("dotfiles", None) {
        for f in files {
            if let Some(first) = f.path.split('/').next() {
                if !first.is_empty() && first != "common" && f.path.contains('/') {
                    systems_set.insert(first.to_string());
                }
            }
        }
    }
    match state.db.list_dotfiles_tokens() {
        Ok(tokens) => {
            let items: Vec<_> = tokens
                .into_iter()
                .map(|t| {
                    let tok = t.token.as_deref().unwrap_or("<token>");
                    json!({
                        "name": t.name,
                        "system": t.system,
                        "token_prefix": t.token_prefix,
                        "updated_at": t.updated_at,
                        "updated_by": t.updated_by,
                        "installSh": format!("{origin}/d/{tok}/{}/install.sh", t.system),
                        "installPs1": format!("{origin}/d/{tok}/{}/install.ps1", t.system),
                        "syncSh": format!("{origin}/d/{tok}/{}/dothub-sync", t.system),
                        "bundleUrl": format!("{origin}/d/{tok}/{}/bundle.tar", t.system),
                        "manifestUrl": format!("{origin}/d/{tok}/{}/manifest.json", t.system),
                    })
                })
                .collect();
            let systems: Vec<String> = systems_set.into_iter().collect();
            Json(json!({ "systems": systems, "tokens": items, "baseUrl": origin })).into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct CreateTokenBody {
    pub name: String,
    pub system: Option<String>,
}

pub async fn create_dotfiles_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateTokenBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let system = body.system.as_deref().unwrap_or("linux");
    match state.db.create_dotfiles_token(&body.name, system, &user.email) {
        Ok((row, token)) => (
            StatusCode::CREATED,
            Json(json!({ "ok": true, "name": row.name, "system": row.system, "item": row, "token": token })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

pub async fn rotate_dotfiles_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    match state.db.rotate_dotfiles_token(&name, &user.email) {
        Ok(Some((row, token))) => Json(json!({ "ok": true, "item": row, "token": token })).into_response(),
        Ok(None) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn delete_dotfiles_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::DELETE) {
        return r;
    }
    match state.db.delete_dotfiles_token(&name) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Instant local config check (sing-box check + mihomo -t)
// ---------------------------------------------------------------------------

pub async fn get_checks(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    Json(json!({ "runs": state.verifier.list_runs() })).into_response()
}

#[derive(Deserialize, Default)]
pub struct CheckBody {
    pub kind: Option<String>,
    pub name: Option<String>,
    pub subscription: Option<String>,
    pub profile: Option<String>,
}

pub async fn post_check(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<CheckBody>>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let req = body.map(|b| b.0).unwrap_or_default();
    let kind = req.kind.as_deref().unwrap_or("subscription");
    let origin = state.origin_from_headers(&headers);
    let list_base = format!("{origin}/preview/lists");

    let (target_name, sb, mh, extra_results) = if kind == "rules" {
        let rules_name = req.name.or(req.profile).unwrap_or_else(|| "default".to_string());
        let sb = match state.render_for_rules(&rules_name, "singbox", Some(&list_base), Some(&origin), true) {
            Ok(v) => v,
            Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("singbox render failed: {e}")),
        };
        let mh = match state.render_for_rules(&rules_name, "mihomo", Some(&list_base), Some(&origin), true) {
            Ok(v) => v,
            Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("mihomo render failed: {e}")),
        };
        (rules_name, Some(sb), Some(mh), Vec::new())
    } else {
        let sub = match req.name.or(req.subscription).or(req.profile) {
            Some(s) if !s.is_empty() => match state.db.get_subscription(&s) {
                Ok(Some(sub)) => sub,
                Ok(None) => return json_err(StatusCode::NOT_FOUND, format!("subscription \"{s}\" not found")),
                Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            },
            _ => match state.db.list_subscriptions().ok().and_then(|v| v.into_iter().next()) {
                Some(s) => s,
                None => return json_err(StatusCode::BAD_REQUEST, "no subscriptions to verify"),
            },
        };
        let sb = if sub.supports_client("singbox") {
            match state.render_for_subscription(&sub.name, "singbox", Some(&list_base), Some(&origin), true) {
                Ok(v) => Some(v),
                Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("singbox render failed: {e}")),
            }
        } else {
            None
        };
        let mh = if sub.supports_client("mihomo") {
            match state.render_for_subscription(&sub.name, "mihomo", Some(&list_base), Some(&origin), true) {
                Ok(v) => Some(v),
                Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("mihomo render failed: {e}")),
            }
        } else {
            None
        };
        let mut extra = Vec::new();
        if sub.supports_client("dae") {
            match state.render_for_subscription(&sub.name, "dae", Some(&list_base), Some(&origin), true) {
                Ok(_) => {
                    extra.push(crate::verify::CheckToolResult {
                        tool: "dae".into(),
                        available: true,
                        ok: true,
                        output: "dae config rendered successfully".into(),
                    });
                }
                Err(e) => {
                    return json_err(StatusCode::BAD_REQUEST, format!("dae render failed: {e}"));
                }
            }
        }
        (sub.name, sb, mh, extra)
    };

    let run = state
        .verifier
        .verify_configs(&target_name, &user.email, sb.as_deref(), mh.as_deref(), extra_results)
        .await;
    Json(json!({ "ok": true, "kind": kind, "name": target_name, "run": run })).into_response()
}

// ---------------------------------------------------------------------------
// Remote rule-set preview
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct RemotePreviewBody {
    pub url: String,
    pub force: Option<bool>,
    pub kind: Option<String>,
    pub behavior: Option<String>,
}

pub async fn post_remote_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RemotePreviewBody>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::POST) {
        return r;
    }
    if !is_safe_upstream_url(&body.url) {
        return json_err(StatusCode::BAD_REQUEST, "only public https:// URLs are allowed");
    }
    let content_type = crate::mirror::content_type_for_path(&body.url);
    let ttl = if body.force.unwrap_or(false) {
        std::time::Duration::from_secs(0)
    } else {
        std::time::Duration::from_secs(600)
    };
    let bytes = match fetch_cached(
        &state.http,
        &state.config.cache_dir,
        "remote-preview",
        &body.url,
        ttl,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return json_err(StatusCode::BAD_GATEWAY, format!("fetch failed: {e}")),
    };
    let size = bytes.len();
    let fetched_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let lower = body.url.to_ascii_lowercase();
    if lower.ends_with(".mrs") || lower.ends_with(".srs") {
        return Json(json!({
            "url": body.url,
            "status": 200,
            "binary": true,
            "bytes": size,
            "size": size,
            "truncated": false,
            "contentType": content_type,
            "content": "",
            "fetchedAt": fetched_at,
            "note": "Binary rule set (.mrs / .srs); preview is not available in text form.",
        }))
        .into_response();
    }
    let text = String::from_utf8_lossy(&bytes);
    let max_preview = 64 * 1024;
    let truncated = text.len() > max_preview;
    let preview = if truncated {
        text.chars().take(max_preview).collect::<String>()
    } else {
        text.to_string()
    };

    let parsed_summary = if body.kind.as_deref() == Some("singbox") || lower.ends_with(".json") {
        parse_singbox_rule_set(&text, false, "preview").ok()
    } else {
        parse_clash_rule_set(&text, body.behavior.as_deref(), false, "preview").ok()
    };

    Json(json!({
        "url": body.url,
        "status": 200,
        "binary": false,
        "bytes": size,
        "size": size,
        "truncated": truncated,
        "contentType": content_type,
        "content": preview,
        "fetchedAt": fetched_at,
        "counts": parsed_summary.map(|rl| json!({
            "domain": rl.domain.len(),
            "domain_suffix": rl.domain_suffix.len(),
            "domain_keyword": rl.domain_keyword.len(),
            "domain_regex": rl.domain_regex.len(),
            "ip_cidr": rl.ip_cidr.len(),
            "process_name": rl.process_name.len(),
        }))
    }))
    .into_response()
}

// ---------------------------------------------------------------------------
// Export space as tar
// ---------------------------------------------------------------------------

pub async fn export_space(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(space_tar): Path<String>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    let Some(space) = space_tar.strip_suffix(".tar") else {
        return json_err(StatusCode::BAD_REQUEST, "expected <space>.tar");
    };
    if !state.config.export_spaces.iter().any(|s| s == space) {
        return json_err(StatusCode::FORBIDDEN, format!("export not enabled for space \"{space}\""));
    }
    let files = match state.db.get_all_files(space) {
        Ok(f) => f,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    match build_tar(&files) {
        Ok(tar_bytes) => {
            let mut h = HeaderMap::new();
            h.insert(header::CONTENT_TYPE, "application/x-tar".parse().unwrap());
            h.insert(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{space}.tar\"").parse().unwrap(),
            );
            (StatusCode::OK, h, tar_bytes).into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}
