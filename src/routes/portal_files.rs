//! Portal file tree, history, and client-defaults API routes (`/v1/spaces`, `/files`, `/folders`, `/history`, `/client-defaults`).

use crate::config::SpaceConfig;
use crate::db::is_valid_path;
use crate::default_bases::{DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON};
use crate::routes::{check_portal_auth, json_err, AppState};
use crate::validate::{validate_sub_file, validate_sub_mutations};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::BTreeMap;

fn check_space<'a>(state: &'a AppState, space: &str) -> Result<&'a SpaceConfig, Response> {
    state
        .config
        .spaces
        .iter()
        .find(|s| s.name == space)
        .ok_or_else(|| json_err(StatusCode::BAD_REQUEST, format!("unknown space \"{space}\"")))
}

/// Check whether `path` is allowed by `cfg.paths`.
/// Supports `""` / `"**"` (anything), `"dir/**"` or `"dir/"` (prefix), and exact paths.
pub(crate) fn editable(cfg: &SpaceConfig, path: &str) -> bool {
    cfg.paths.iter().any(|rule| {
        if rule.is_empty() || rule == "**" {
            true
        } else if let Some(prefix) = rule.strip_suffix("/**") {
            path.starts_with(&format!("{prefix}/"))
        } else if rule.ends_with('/') {
            path.starts_with(rule)
        } else {
            path == rule
        }
    })
}

fn check_editable(cfg: &SpaceConfig, path: &str) -> Result<(), Response> {
    if editable(cfg, path) {
        Ok(())
    } else {
        Err(json_err(
            StatusCode::FORBIDDEN,
            format!("path \"{path}\" is not editable in space \"{}\"", cfg.name),
        ))
    }
}

pub async fn get_spaces(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    Json(&state.config.spaces).into_response()
}

#[derive(Deserialize)]
pub struct FileQuery {
    pub space: Option<String>,
    pub path: Option<String>,
    pub prefix: Option<String>,
}

pub async fn get_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    let space = q.space.unwrap_or_else(|| state.config.sub_space.clone());
    if let Err(r) = check_space(&state, &space) {
        return r;
    }
    if let Some(path) = q.path.filter(|s| !s.is_empty()) {
        match state.db.get_file(&space, &path) {
            Ok(Some(f)) => Json(f).into_response(),
            Ok(None) => json_err(StatusCode::NOT_FOUND, "not found"),
            Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    } else {
        match state.db.list_files(&space, q.prefix.as_deref()) {
            Ok(files) => Json(json!({ "space": space, "files": files })).into_response(),
            Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutFileBody {
    pub content: String,
    pub message: Option<String>,
    pub base_version: Option<i64>,
}

pub async fn put_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
    Json(body): Json<PutFileBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::PUT) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let space = q.space.unwrap_or_else(|| state.config.sub_space.clone());
    let space_cfg = match check_space(&state, &space) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let Some(path) = q.path.filter(|s| !s.is_empty()) else {
        return json_err(StatusCode::BAD_REQUEST, "path is required");
    };
    if !is_valid_path(&path) {
        return json_err(StatusCode::BAD_REQUEST, "invalid path");
    }
    if let Err(r) = check_editable(space_cfg, &path) {
        return r;
    }
    if let Some(base_ver) = body.base_version {
        let cur_ver = state.db.get_file(&space, &path).ok().flatten().map(|f| f.version).unwrap_or(0);
        if cur_ver != base_ver {
            return json_err(
                StatusCode::CONFLICT,
                format!("version conflict: expected {base_ver}, current is {cur_ver}"),
            );
        }
    }
    if let Err(e) = validate_sub_file(&state.db, &space, &path, &body.content, &state.config.sub_space) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    match state
        .db
        .put_file(&space, &path, &body.content, &user.email, body.message.as_deref())
    {
        Ok(f) => Json(json!({ "ok": true, "version": f.version, "file": f })).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeleteFileBody {
    pub base_version: Option<i64>,
}

pub async fn delete_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
    body: Option<Json<DeleteFileBody>>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::DELETE) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let space = q.space.unwrap_or_else(|| state.config.sub_space.clone());
    let space_cfg = match check_space(&state, &space) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let Some(path) = q.path.filter(|s| !s.is_empty()) else {
        return json_err(StatusCode::BAD_REQUEST, "path is required");
    };
    if let Err(r) = check_editable(space_cfg, &path) {
        return r;
    }
    if let Some(base_ver) = body.and_then(|b| b.base_version) {
        let cur_ver = state.db.get_file(&space, &path).ok().flatten().map(|f| f.version).unwrap_or(0);
        if cur_ver != base_ver {
            return json_err(
                StatusCode::CONFLICT,
                format!("version conflict: expected {base_ver}, current is {cur_ver}"),
            );
        }
    }
    if let Err(e) = validate_sub_mutations(
        &state.db,
        &space,
        &state.config.sub_space,
        std::slice::from_ref(&path),
        &BTreeMap::new(),
    ) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    match state.db.delete_file(&space, &path, &user.email, None) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameBody {
    pub space: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub from_dir: Option<String>,
    pub to_dir: Option<String>,
    pub base_version: Option<i64>,
}

pub async fn rename_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
    Json(body): Json<RenameBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let space = q.space.or(body.space).unwrap_or_else(|| state.config.sub_space.clone());
    let space_cfg = match check_space(&state, &space) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let (Some(from), Some(to)) = (body.from, body.to) else {
        return json_err(StatusCode::BAD_REQUEST, "from and to are required");
    };
    if let Err(r) = check_editable(space_cfg, &from) {
        return r;
    }
    if let Err(r) = check_editable(space_cfg, &to) {
        return r;
    }
    let cur = match state.db.get_file(&space, &from) {
        Ok(Some(f)) => f,
        Ok(None) => return json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    if let Some(base_ver) = body.base_version {
        if cur.version != base_ver {
            return json_err(
                StatusCode::CONFLICT,
                format!("version conflict: expected {base_ver}, current is {}", cur.version),
            );
        }
    }
    if let Err(e) = validate_sub_file(&state.db, &space, &to, &cur.content, &state.config.sub_space) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    let mut added = BTreeMap::new();
    added.insert(to.clone(), cur.content.clone());
    if let Err(e) = validate_sub_mutations(
        &state.db,
        &space,
        &state.config.sub_space,
        std::slice::from_ref(&from),
        &added,
    ) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    match state.db.rename_file(&space, &from, &to, &user.email) {
        Ok(f) => Json(json!({ "ok": true, "version": f.version, "file": f })).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

pub async fn rename_folder(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
    Json(body): Json<RenameBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let space = q.space.or(body.space).unwrap_or_else(|| state.config.sub_space.clone());
    let space_cfg = match check_space(&state, &space) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let from = body
        .from_dir
        .or(body.from)
        .unwrap_or_default()
        .trim_matches('/')
        .to_string();
    let to = body
        .to_dir
        .or(body.to)
        .unwrap_or_default()
        .trim_matches('/')
        .to_string();
    if from.is_empty() || to.is_empty() || from == to {
        return json_err(StatusCode::BAD_REQUEST, "invalid folder path");
    }
    let prefix = format!("{from}/");
    let entries = match state.db.list_files(&space, Some(&prefix)) {
        Ok(v) => v,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    if entries.is_empty() {
        return json_err(StatusCode::NOT_FOUND, "folder not found");
    }
    let mut removed = Vec::new();
    let mut added = BTreeMap::new();
    let mut moves = Vec::new();
    for e in entries {
        let rest = &e.path[prefix.len()..];
        let dest = format!("{to}/{rest}");
        if !is_valid_path(&dest) {
            return json_err(StatusCode::BAD_REQUEST, format!("invalid target path {dest}"));
        }
        if let Err(r) = check_editable(space_cfg, &e.path) {
            return r;
        }
        if let Err(r) = check_editable(space_cfg, &dest) {
            return r;
        }
        removed.push(e.path.clone());
        added.insert(dest.clone(), e.content);
        moves.push((e.path, dest));
    }
    if let Err(e) = validate_sub_mutations(&state.db, &space, &state.config.sub_space, &removed, &added) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    for (src, dst) in &moves {
        if let Err(e) = state.db.rename_file(&space, src, dst, &user.email) {
            return json_err(StatusCode::BAD_REQUEST, e.to_string());
        }
    }
    Json(json!({ "ok": true, "count": moves.len(), "moved": moves.len() })).into_response()
}

#[derive(Deserialize)]
pub struct DeleteFolderBody {
    pub space: Option<String>,
    pub dir: Option<String>,
    pub prefix: Option<String>,
}

pub async fn delete_folder(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
    Json(body): Json<DeleteFolderBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let space = q.space.or(body.space).unwrap_or_else(|| state.config.sub_space.clone());
    let space_cfg = match check_space(&state, &space) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let raw = body.dir.or(body.prefix).unwrap_or_default();
    let clean = raw.trim_matches('/');
    if clean.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "dir is required");
    }
    let prefix = format!("{clean}/");
    let entries = match state.db.list_files(&space, Some(&prefix)) {
        Ok(v) => v,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    for e in &entries {
        if let Err(r) = check_editable(space_cfg, &e.path) {
            return r;
        }
    }
    let paths: Vec<String> = entries.into_iter().map(|e| e.path).collect();
    if let Err(e) = validate_sub_mutations(
        &state.db,
        &space,
        &state.config.sub_space,
        &paths,
        &BTreeMap::new(),
    ) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    for p in &paths {
        let _ = state.db.delete_file(&space, p, &user.email, Some("folder deleted"));
    }
    Json(json!({ "ok": true, "count": paths.len(), "deleted": paths.len() })).into_response()
}

#[derive(Deserialize)]
pub struct HistoryQuery {
    pub space: Option<String>,
    pub path: String,
    pub version: Option<i64>,
    pub limit: Option<usize>,
}

pub async fn get_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HistoryQuery>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    let space = q.space.unwrap_or_else(|| state.config.sub_space.clone());
    if let Err(r) = check_space(&state, &space) {
        return r;
    }
    if let Some(ver) = q.version {
        return match state.db.get_file_version(&space, &q.path, ver) {
            Ok(Some(content)) => Json(json!({ "content": content })).into_response(),
            Ok(None) => json_err(StatusCode::NOT_FOUND, "version not found"),
            Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
    }
    let limit = q.limit.unwrap_or(25).min(100);
    match state.db.list_history(&space, &q.path, limit) {
        Ok(versions) => Json(json!({ "space": space, "path": q.path, "versions": versions })).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn get_client_defaults(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    let sub_space = &state.config.sub_space;
    let mh = state.db.get_file(sub_space, "base/mihomo.yaml").ok().flatten();
    let sb = state.db.get_file(sub_space, "base/singbox.json").ok().flatten();
    Json(json!({
        "mihomo": {
            "content": mh.as_ref().map(|f| f.content.as_str()).unwrap_or(DEFAULT_MIHOMO_BASE_YAML),
            "customized": mh.is_some(),
            "version": mh.as_ref().map(|f| f.version),
            "defaultContent": DEFAULT_MIHOMO_BASE_YAML,
            "updatedAt": mh.as_ref().map(|f| &f.updated_at),
            "updatedBy": mh.as_ref().map(|f| &f.updated_by),
        },
        "singbox": {
            "content": sb.as_ref().map(|f| f.content.as_str()).unwrap_or(DEFAULT_SINGBOX_BASE_JSON),
            "customized": sb.is_some(),
            "version": sb.as_ref().map(|f| f.version),
            "defaultContent": DEFAULT_SINGBOX_BASE_JSON,
            "updatedAt": sb.as_ref().map(|f| &f.updated_at),
            "updatedBy": sb.as_ref().map(|f| &f.updated_by),
        }
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutClientDefaultBody {
    pub target: Option<String>,
    pub client: Option<String>,
    pub content: String,
    pub base_version: Option<i64>,
}

pub async fn put_client_defaults(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PutClientDefaultBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::PUT) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let target = body.target.or(body.client).unwrap_or_default();
    let path = match target.as_str() {
        "mihomo" => "base/mihomo.yaml",
        "singbox" => "base/singbox.json",
        _ => return json_err(StatusCode::BAD_REQUEST, "target must be mihomo or singbox"),
    };
    let sub_space = &state.config.sub_space;
    if let Some(base_ver) = body.base_version {
        let cur_ver = state.db.get_file(sub_space, path).ok().flatten().map(|f| f.version).unwrap_or(0);
        if cur_ver != base_ver {
            return json_err(
                StatusCode::CONFLICT,
                format!("version conflict: expected {base_ver}, current is {cur_ver}"),
            );
        }
    }
    if let Err(e) = validate_sub_file(&state.db, sub_space, path, &body.content, sub_space) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    match state
        .db
        .put_file(sub_space, path, &body.content, &user.email, Some("update client defaults"))
    {
        Ok(f) => Json(json!({ "ok": true, "version": f.version, "file": f })).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeleteClientDefaultQuery {
    pub target: Option<String>,
    pub client: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeleteClientDefaultBody {
    pub target: Option<String>,
    pub client: Option<String>,
    pub base_version: Option<i64>,
}

pub async fn delete_client_defaults(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DeleteClientDefaultQuery>,
    body: Option<Json<DeleteClientDefaultBody>>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::DELETE) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let body = body.map(|b| b.0).unwrap_or_default();
    let target = body.target.or(body.client).or(q.target).or(q.client).unwrap_or_default();
    let path = match target.as_str() {
        "mihomo" => "base/mihomo.yaml",
        "singbox" => "base/singbox.json",
        _ => return json_err(StatusCode::BAD_REQUEST, "target must be mihomo or singbox"),
    };
    let sub_space = &state.config.sub_space;
    if let Some(base_ver) = body.base_version {
        let cur_ver = state
            .db
            .get_file(sub_space, path)
            .ok()
            .flatten()
            .map(|f| f.version)
            .unwrap_or(0);
        if cur_ver != base_ver {
            return json_err(
                StatusCode::CONFLICT,
                format!("version conflict: expected {base_ver}, current is {cur_ver}"),
            );
        }
    }
    if let Err(e) = validate_sub_mutations(
        &state.db,
        sub_space,
        sub_space,
        &[path.to_string()],
        &BTreeMap::new(),
    ) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    let _ = state
        .db
        .delete_file(sub_space, path, &user.email, Some("reset client defaults"));
    Json(json!({ "ok": true })).into_response()
}
