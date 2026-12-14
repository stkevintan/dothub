//! Portal proxy nodes and subscriptions API routes (`/v1/nodes*`, `/v1/subscriptions*`).

use crate::import::parse_pasted;
use crate::lists::{parse_rule_set_file, parse_rule_set_path, StoredRuleSet};
use crate::routes::{check_portal_auth, json_err, AppState};
use crate::schema::{merge_node_secrets, select_nodes, NodeSelection, ProxyNode, RulesFile};
use crate::templates::{
    effective_template_path, is_readonly_template_path, template_client_for_path, TemplateClient,
    BUILTIN_DAE_TEMPLATE, BUILTIN_MIHOMO_TEMPLATE, BUILTIN_SINGBOX_TEMPLATE,
};
use crate::validate::validate_subscription_templates_and_routing;
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};

pub async fn list_nodes(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    match state.db.list_nodes(false) {
        Ok(nodes) => {
            let items: Vec<_> = nodes.iter().map(|n| n.summary()).collect();
            Json(json!({ "nodes": items })).into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct CreateNodeBody {
    pub text: Option<String>,
    pub paste: Option<String>,
    pub name: Option<String>,
    pub node: Option<ProxyNode>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub enabled: Option<bool>,
}

pub async fn create_nodes(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateNodeBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let enabled = body.enabled.unwrap_or(true);
    let mut parse_errors = Vec::new();
    let to_create: Vec<ProxyNode> = if let Some(paste) = body.text.as_deref().or(body.paste.as_deref()) {
        let (nodes, errors) = parse_pasted(paste, body.name.as_deref());
        parse_errors = errors;
        if !parse_errors.is_empty() && nodes.is_empty() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": parse_errors.join("; "), "errors": parse_errors })),
            )
                .into_response();
        }
        nodes
    } else if let Some(n) = body.node {
        if let Err(e) = n.validate() {
            return json_err(StatusCode::BAD_REQUEST, e.to_string());
        }
        vec![n]
    } else {
        return json_err(StatusCode::BAD_REQUEST, "text or node is required");
    };

    let mut added = Vec::new();
    let mut errors = parse_errors;
    for n in to_create {
        match state.db.create_node(n, &body.tags, enabled, &user.email) {
            Ok(sn) => added.push(sn.summary()),
            Err(e) => errors.push(e.to_string()),
        }
    }
    if added.is_empty() && !errors.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": errors.join("; "), "errors": errors })),
        )
            .into_response();
    }
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "added": added, "errors": errors })),
    )
        .into_response()
}

pub async fn get_node(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    match state.db.get_node(&id) {
        Ok(Some(sn)) => Json(json!({
            "id": sn.id,
            "name": sn.name,
            "type": sn.kind,
            "tags": sn.tags,
            "enabled": sn.enabled,
            "updated_at": sn.updated_at,
            "updated_by": sn.updated_by,
            "node": sn.node.redact(),
        }))
        .into_response(),
        Ok(None) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct UpdateNodeBody {
    pub node: Value,
    pub tags: Option<Vec<String>>,
    pub enabled: Option<bool>,
}

pub async fn update_node(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<UpdateNodeBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::PUT) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let cur = match state.db.get_node(&id) {
        Ok(Some(n)) => n,
        Ok(None) => return json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let merged = match merge_node_secrets(&cur.node, &body.node) {
        Ok(n) => n,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()),
    };
    match state.db.update_node(&id, merged, body.tags.as_deref(), body.enabled, &user.email) {
        Ok(Some(sn)) => Json(json!({ "ok": true, "node": sn.summary() })).into_response(),
        Ok(None) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct PatchNodeBody {
    pub enabled: Option<bool>,
    pub tags: Option<Vec<String>>,
}

pub async fn patch_node(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<PatchNodeBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::PATCH) {
        Ok(u) => u,
        Err(r) => return r,
    };
    match state
        .db
        .patch_node(&id, body.enabled, body.tags.as_deref(), &user.email)
    {
        Ok(Some(sn)) => Json(json!({ "ok": true, "node": sn.summary() })).into_response(),
        Ok(None) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

pub async fn delete_node(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::DELETE) {
        return r;
    }
    match state.db.delete_node(&id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

fn collect_available_rule_sets(
    all_files: &BTreeMap<String, String>,
) -> (Vec<Value>, BTreeMap<String, &'static str>) {
    let mut kinds: BTreeMap<String, &'static str> = BTreeMap::new();
    let mut available: Vec<Value> = Vec::new();

    for (path, content) in all_files {
        if let Some((name, ext)) = parse_rule_set_path(path) {
            let kind = match parse_rule_set_file(&name, content, "rule-sets", ext) {
                Ok(StoredRuleSet::Remote(_)) => "remote",
                _ => "local",
            };
            kinds.insert(name.clone(), kind);
            available.push(json!({
                "name": name,
                "path": path,
                "kind": kind,
            }));
        }
    }

    // Include legacy `lists/<name>.yaml` if not shadowed by `rule-sets/`.
    for (path, content) in all_files {
        if let Some(name) = path
            .strip_prefix("lists/")
            .and_then(|s| s.strip_suffix(".yaml"))
        {
            if !kinds.contains_key(name) {
                let kind = match parse_rule_set_file(name, content, "lists", "yaml") {
                    Ok(StoredRuleSet::Remote(_)) => "remote",
                    _ => "local",
                };
                kinds.insert(name.to_string(), kind);
                available.push(json!({
                    "name": name,
                    "path": path,
                    "kind": kind,
                }));
            }
        }
    }

    available.sort_by(|a, b| {
        a.get("name")
            .and_then(|v| v.as_str())
            .cmp(&b.get("name").and_then(|v| v.as_str()))
    });
    (available, kinds)
}

fn summarize_rules_yaml(
    name: &str,
    yaml: &str,
    rule_set_kinds: &BTreeMap<String, &'static str>,
) -> Value {
    let rf = match RulesFile::parse_yaml(yaml) {
        Ok(rf) => rf,
        Err(e) => {
            return json!({
                "name": name,
                "groups": [],
                "ruleSets": [],
                "ruleCount": 0,
                "error": e.to_string(),
            });
        }
    };

    let groups: Vec<Value> = rf
        .groups
        .iter()
        .map(|g| json!({ "name": g.name, "type": g.kind }))
        .collect();

    let mut seen = HashSet::new();
    let mut rule_sets: Vec<Value> = Vec::new();
    for r in &rf.rules {
        if let Some(ref sets) = r.rule_set {
            for rs_name in sets {
                if seen.insert(rs_name.clone()) {
                    let kind = if rf.rule_sets.contains_key(rs_name) {
                        "inline"
                    } else if let Some(k) = rule_set_kinds.get(rs_name) {
                        *k
                    } else {
                        "missing"
                    };
                    rule_sets.push(json!({ "name": rs_name, "kind": kind }));
                }
            }
        }
    }
    for rs_name in rf.rule_sets.keys() {
        if seen.insert(rs_name.clone()) {
            rule_sets.push(json!({ "name": rs_name, "kind": "inline" }));
        }
    }

    json!({
        "name": name,
        "groups": groups,
        "ruleSets": rule_sets,
        "ruleCount": rf.rules.len(),
        "final": rf.final_target,
    })
}

pub async fn list_subscriptions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    let subs = match state.db.list_subscriptions() {
        Ok(v) => v,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let all_nodes = state.db.list_nodes(false).unwrap_or_default();
    let (effective_nodes, _) = state.db.list_effective_nodes().unwrap_or_default();
    let all_files = state.db.get_all_files(&state.config.sub_space).unwrap_or_default();
    let default_templates = state.db.get_default_templates().unwrap_or_default();

    let (rule_sets, rule_set_kinds) = collect_available_rule_sets(&all_files);

    let mut templates = vec![
        json!({
            "path": BUILTIN_MIHOMO_TEMPLATE,
            "client": TemplateClient::Mihomo.as_str(),
            "builtIn": true,
            "readOnly": true,
        }),
        json!({
            "path": BUILTIN_SINGBOX_TEMPLATE,
            "client": TemplateClient::Singbox.as_str(),
            "builtIn": true,
            "readOnly": true,
            "endpoints": crate::render::singbox_endpoint_tags(crate::default_bases::DEFAULT_SINGBOX_BASE_JSON),
        }),
        json!({
            "path": BUILTIN_DAE_TEMPLATE,
            "client": TemplateClient::Dae.as_str(),
            "builtIn": true,
            "readOnly": true,
        }),
    ];
    for (path, content) in &all_files {
        if is_readonly_template_path(path) {
            continue;
        }
        if let Some(client) = template_client_for_path(path) {
            let mut item = json!({
                "path": path,
                "client": client.as_str(),
                "builtIn": false,
                "readOnly": false,
            });
            if client == TemplateClient::Singbox {
                item["endpoints"] = json!(crate::render::singbox_endpoint_tags(content));
            }
            templates.push(item);
        }
    }

    let mut rules_list: Vec<String> = Vec::new();
    let mut rule_summary_map: BTreeMap<String, Value> = BTreeMap::new();
    for (path, content) in &all_files {
        if let Some(name) = path.strip_prefix("rules/").and_then(|s| s.strip_suffix(".yaml")) {
            rules_list.push(name.to_string());
            let summary = summarize_rules_yaml(name, content, &rule_set_kinds);
            rule_summary_map.insert(name.to_string(), summary);
        }
    }
    rules_list.sort();
    let rule_summaries: Vec<Value> = rules_list
        .iter()
        .filter_map(|name| rule_summary_map.get(name).cloned())
        .collect();

    let mut tags_set = BTreeSet::new();
    let mut node_refs: Vec<Value> = all_nodes
        .iter()
        .map(|n| {
            for t in &n.tags {
                tags_set.insert(t.clone());
            }
            json!({
                "name": n.name,
                "tags": n.tags,
                "enabled": n.enabled,
                "source": "local",
            })
        })
        .collect();
    for en in &effective_nodes {
        if en.remote_sub_id.is_some() {
            for t in &en.tags {
                tags_set.insert(t.clone());
            }
            node_refs.push(json!({
                "name": en.node.name(),
                "tags": en.tags,
                "enabled": true,
                "source": "remote",
            }));
        }
    }
    let tags: Vec<String> = tags_set.into_iter().collect();

    let origin = state.origin_from_headers(&headers);

    let mut enriched = Vec::with_capacity(subs.len());
    for s in subs {
        let (matched, unknown) = match select_nodes(
            &effective_nodes,
            s.nodes.as_ref(),
            |n| n.node.name(),
            |n| n.tags.as_slice(),
        ) {
            Ok((idxs, unk)) => (
                idxs.into_iter()
                    .map(|i| effective_nodes[i].node.name().to_string())
                    .collect::<Vec<_>>(),
                unk,
            ),
            Err(_) => (Vec::new(), Vec::new()),
        };

        let routing_source = if s.routing_yaml.is_some() { "inline" } else { "profile" };
        let routing_summary = match s.routing_yaml.as_deref() {
            Some(ry) => summarize_rules_yaml(&s.name, ry, &rule_set_kinds),
            None => rule_summary_map.get(&s.rules).cloned().unwrap_or_else(|| {
                json!({
                    "name": s.rules,
                    "groups": [],
                    "ruleSets": [],
                    "ruleCount": 0,
                    "error": format!("rules/{}.yaml not found", s.rules),
                })
            }),
        };

        let eff_mihomo = effective_template_path(
            TemplateClient::Mihomo,
            s.mihomo_template.as_deref(),
            default_templates.mihomo.as_deref(),
        );
        let eff_singbox = effective_template_path(
            TemplateClient::Singbox,
            s.singbox_template.as_deref(),
            default_templates.singbox.as_deref(),
        );
        let eff_dae = effective_template_path(
            TemplateClient::Dae,
            s.dae_template.as_deref(),
            default_templates.dae.as_deref(),
        );

        let mut eff_tpls = serde_json::Map::new();
        if s.supports_client("mihomo") {
            eff_tpls.insert("mihomo".to_string(), json!(eff_mihomo));
        }
        if s.supports_client("singbox") {
            eff_tpls.insert("singbox".to_string(), json!(eff_singbox));
        }
        if s.supports_client("dae") {
            eff_tpls.insert("dae".to_string(), json!(eff_dae));
        }

        let tok = s.token.as_deref().unwrap_or("<token>");
        enriched.push(json!({
            "name": s.name,
            "version": s.version,
            "rules": s.rules,
            "routingYaml": s.routing_yaml,
            "routingSource": routing_source,
            "routingSummary": routing_summary,
            "nodes": s.nodes,
            "clients": s.clients,
            "mihomoTemplate": s.mihomo_template,
            "singboxTemplate": s.singbox_template,
            "daeTemplate": s.dae_template,
            "effectiveTemplates": Value::Object(eff_tpls),
            "matched": matched,
            "unknown": unknown,
            "links": sub_links_json(&origin, tok, &s.clients),
            "updated_at": s.updated_at,
            "updated_by": s.updated_by,
        }));
    }

    Json(json!({
        "rules": rules_list,
        "ruleSummaries": rule_summaries,
        "ruleSets": rule_sets,
        "templates": templates,
        "defaultTemplates": default_templates,
        "nodes": node_refs,
        "tags": tags,
        "subscriptions": enriched,
        "subBaseUrl": origin,
    }))
    .into_response()
}

fn sub_links_json(origin: &str, token: &str, clients: &[String]) -> Value {
    let mut links = serde_json::Map::new();
    links.insert("auto".to_string(), json!(format!("{origin}/{token}")));
    if clients.iter().any(|c| c == "mihomo") {
        links.insert("mihomo".to_string(), json!(format!("{origin}/{token}/mihomo")));
    }
    if clients.iter().any(|c| c == "singbox") {
        links.insert("singbox".to_string(), json!(format!("{origin}/{token}/singbox")));
    }
    if clients.iter().any(|c| c == "dae") {
        links.insert("dae".to_string(), json!(format!("{origin}/{token}/dae")));
    }
    Value::Object(links)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSubBody {
    pub name: String,
    pub rules: Option<String>,
    #[serde(alias = "routing_yaml")]
    pub routing_yaml: Option<String>,
    pub nodes: Option<NodeSelection>,
    pub clients: Option<Vec<String>>,
    #[serde(alias = "mihomo_template")]
    pub mihomo_template: Option<String>,
    #[serde(alias = "singbox_template")]
    pub singbox_template: Option<String>,
    #[serde(alias = "dae_template")]
    pub dae_template: Option<String>,
}

pub async fn create_subscription(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateSubBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let rules_name = body.rules.as_deref().unwrap_or("default");
    let clients = match crate::schema::normalize_subscription_clients(body.clients.as_deref()) {
        Ok(c) => c,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()),
    };
    if let Err(e) = validate_subscription_templates_and_routing(
        &state.db,
        &state.config.sub_space,
        rules_name,
        body.routing_yaml.as_deref(),
        &clients,
        body.mihomo_template.as_deref(),
        body.singbox_template.as_deref(),
        body.dae_template.as_deref(),
    ) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    match state.db.create_subscription(
        &body.name,
        rules_name,
        body.routing_yaml.as_deref(),
        body.nodes.as_ref(),
        Some(&clients),
        body.mihomo_template.as_deref(),
        body.singbox_template.as_deref(),
        body.dae_template.as_deref(),
        &user.email,
    ) {
        Ok((sub, token)) => {
            let origin = state.origin_from_headers(&headers);
            let links = sub_links_json(&origin, &token, &sub.clients);
            (
                StatusCode::CREATED,
                Json(json!({
                    "ok": true,
                    "version": sub.version,
                    "subscription": sub,
                    "token": token,
                    "links": links,
                })),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSubBody {
    pub rules: Option<String>,
    #[serde(default, alias = "routing_yaml", deserialize_with = "deserialize_optional_string_patch")]
    pub routing_yaml: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_value_patch")]
    pub nodes: Option<Option<Value>>,
    pub clients: Option<Vec<String>>,
    #[serde(default, alias = "mihomo_template", deserialize_with = "deserialize_optional_string_patch")]
    pub mihomo_template: Option<Option<String>>,
    #[serde(default, alias = "singbox_template", deserialize_with = "deserialize_optional_string_patch")]
    pub singbox_template: Option<Option<String>>,
    #[serde(default, alias = "dae_template", deserialize_with = "deserialize_optional_string_patch")]
    pub dae_template: Option<Option<String>>,
    pub base_version: Option<i64>,
}

fn deserialize_optional_string_patch<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

fn deserialize_optional_value_patch<'de, D>(
    deserializer: D,
) -> Result<Option<Option<Value>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<Value>::deserialize(deserializer).map(Some)
}

pub async fn update_subscription(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(body): Json<UpdateSubBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::PUT) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let cur = match state.db.get_subscription(&name) {
        Ok(Some(c)) => c,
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
    if let Some(ref requested_clients) = body.clients {
        match crate::schema::normalize_subscription_clients(Some(requested_clients)) {
            Ok(norm) if norm == cur.clients => {}
            Ok(_) => {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    "subscription clients are immutable after creation; duplicate the subscription to change capabilities",
                );
            }
            Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()),
        }
    }
    let routing_opt = body.routing_yaml;
    let mihomo_tpl_opt = body.mihomo_template;
    let singbox_tpl_opt = body.singbox_template;
    let dae_tpl_opt = body.dae_template;
    let nodes_opt: Option<Option<NodeSelection>> = match body.nodes {
        None => None,
        Some(None) => Some(None),
        Some(Some(v)) => match serde_json::from_value::<NodeSelection>(v) {
            Ok(ns) => Some(Some(ns)),
            Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("invalid nodes selection: {e}")),
        },
    };

    let next_rules = body.rules.as_deref().unwrap_or(&cur.rules);
    let next_routing = match &routing_opt {
        Some(o) => o.as_deref(),
        None => cur.routing_yaml.as_deref(),
    };
    let next_mihomo_tpl = match &mihomo_tpl_opt {
        Some(o) => o.as_deref(),
        None => cur.mihomo_template.as_deref(),
    };
    let next_singbox_tpl = match &singbox_tpl_opt {
        Some(o) => o.as_deref(),
        None => cur.singbox_template.as_deref(),
    };
    let next_dae_tpl = match &dae_tpl_opt {
        Some(o) => o.as_deref(),
        None => cur.dae_template.as_deref(),
    };

    if let Err(e) = validate_subscription_templates_and_routing(
        &state.db,
        &state.config.sub_space,
        next_rules,
        next_routing,
        &cur.clients,
        next_mihomo_tpl,
        next_singbox_tpl,
        next_dae_tpl,
    ) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }

    match state.db.update_subscription(
        &name,
        body.rules.as_deref(),
        routing_opt.as_ref().map(|o| o.as_deref()),
        nodes_opt.as_ref().map(|o| o.as_ref()),
        mihomo_tpl_opt.as_ref().map(|o| o.as_deref()),
        singbox_tpl_opt.as_ref().map(|o| o.as_deref()),
        dae_tpl_opt.as_ref().map(|o| o.as_deref()),
        &user.email,
    ) {
        Ok(Some(sub)) => Json(json!({ "ok": true, "version": sub.version, "subscription": sub })).into_response(),
        Ok(None) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

pub async fn delete_subscription(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::DELETE) {
        return r;
    }
    match state.db.delete_subscription(&name) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn rotate_subscription_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    match state.db.rotate_subscription_token(&name, &user.email) {
        Ok(Some((sub, token))) => {
            let origin = state.origin_from_headers(&headers);
            let links = sub_links_json(&origin, &token, &sub.clients);
            Json(json!({
                "ok": true,
                "subscription": sub,
                "token": token,
                "links": links,
            }))
            .into_response()
        }
        Ok(None) => json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize, Default)]
pub struct PreviewQuery {
    pub format: Option<String>,
}

pub async fn preview_subscription(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Query(q): Query<PreviewQuery>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    let sub = match state.db.get_subscription(&name) {
        Ok(Some(s)) => s,
        Ok(None) => return json_err(StatusCode::NOT_FOUND, "not found"),
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let origin = state.origin_from_headers(&headers);
    let list_base = format!("{origin}/<token>/lists");
    if let Some(fmt) = q.format.as_deref() {
        let target = match fmt {
            "mihomo" | "singbox" | "dae" => fmt,
            _ => return json_err(StatusCode::BAD_REQUEST, "format must be mihomo, singbox, or dae"),
        };
        if !sub.supports_client(target) {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!(
                    "subscription \"{name}\" does not support client \"{target}\" (enabled: {})",
                    sub.clients.join(", ")
                ),
            );
        }
        return match state.render_for_subscription(&name, target, Some(&list_base), Some(&origin), true) {
            Ok(content) => Json(json!({ "name": name, "format": target, "content": content })).into_response(),
            Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
        };
    }
    let mut out = serde_json::Map::new();
    out.insert("name".to_string(), json!(name));
    out.insert("clients".to_string(), json!(sub.clients));
    for client in &sub.clients {
        match state.render_for_subscription(&name, client, Some(&list_base), Some(&origin), true) {
            Ok(v) => {
                out.insert(client.clone(), json!(v));
            }
            Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()),
        }
    }
    Json(Value::Object(out)).into_response()
}

// ---------------------------------------------------------------------------
// Remote Subscriptions (`/v1/remote-subs*`)
// ---------------------------------------------------------------------------

fn remote_sub_to_json(r: &crate::db::StoredRemoteSub) -> Value {
    let parsed_ui = r
        .userinfo
        .as_deref()
        .and_then(crate::remote_sub::parse_userinfo);
    let userinfo_parsed = parsed_ui.map(|u| {
        json!({
            "upload": u.upload,
            "download": u.download,
            "total": u.total,
            "expire": u.expire,
        })
    });
    let node_summaries: Vec<Value> = r
        .nodes
        .iter()
        .map(|n| {
            json!({
                "name": n.name(),
                "type": n.kind(),
                "server": n.server(),
                "port": n.port(),
            })
        })
        .collect();
    json!({
        "id": r.id,
        "name": r.name,
        "url": r.url,
        "tags": r.tags,
        "enabled": r.enabled,
        "refreshIntervalSecs": r.refresh_interval_secs,
        "userAgent": r.user_agent,
        "filterInvalid": r.filter_invalid,
        "includePattern": r.include_pattern,
        "excludePattern": r.exclude_pattern,
        "renamePrefix": r.rename_prefix,
        "renamePattern": r.rename_pattern,
        "renameReplacement": r.rename_replacement,
        "nodeCount": r.node_count,
        "nodes": node_summaries,
        "userinfo": r.userinfo,
        "userinfoParsed": userinfo_parsed,
        "profileUpdateInterval": r.profile_update_interval,
        "lastFetchedAt": r.last_fetched_at,
        "lastError": r.last_error,
        "updatedAt": r.updated_at,
        "updatedBy": r.updated_by,
    })
}

fn process_opts_for(r: &crate::db::StoredRemoteSub) -> crate::remote_sub::NodeProcessOptions<'_> {
    crate::remote_sub::NodeProcessOptions {
        filter_invalid: r.filter_invalid,
        include_pattern: r.include_pattern.as_deref(),
        exclude_pattern: r.exclude_pattern.as_deref(),
        rename_prefix: r.rename_prefix.as_deref(),
        rename_pattern: r.rename_pattern.as_deref(),
        rename_replacement: r.rename_replacement.as_deref(),
    }
}

pub async fn list_remote_subs(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::GET) {
        return r;
    }
    match state.db.list_remote_subs(false) {
        Ok(items) => {
            let list: Vec<Value> = items.iter().map(remote_sub_to_json).collect();
            Json(json!({ "remoteSubs": list })).into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRemoteSubBody {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub enabled: Option<bool>,
    pub refresh_interval_secs: Option<i64>,
    pub user_agent: Option<String>,
    pub filter_invalid: Option<bool>,
    pub include_pattern: Option<String>,
    pub exclude_pattern: Option<String>,
    pub rename_prefix: Option<String>,
    pub rename_pattern: Option<String>,
    pub rename_replacement: Option<String>,
    pub fetch_now: Option<bool>,
}

pub async fn create_remote_sub(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateRemoteSubBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::POST) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let name = body.name.trim().to_string();
    if name.is_empty() || name.len() > 64 {
        return json_err(StatusCode::BAD_REQUEST, "name must be 1..64 characters");
    }
    let url = body.url.trim().to_string();
    if let Err(e) = crate::remote_sub::validate_remote_url(&url) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }
    let trim_opt = |v: Option<String>| -> Option<String> {
        v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    };
    let include_pattern = trim_opt(body.include_pattern);
    let exclude_pattern = trim_opt(body.exclude_pattern);
    let rename_pattern = trim_opt(body.rename_pattern);
    let rename_replacement = body.rename_replacement.filter(|s| !s.is_empty());
    let rename_prefix = body.rename_prefix.filter(|s| !s.is_empty());
    let user_agent = trim_opt(body.user_agent);

    let opts = crate::remote_sub::NodeProcessOptions {
        filter_invalid: body.filter_invalid.unwrap_or(true),
        include_pattern: include_pattern.as_deref(),
        exclude_pattern: exclude_pattern.as_deref(),
        rename_prefix: rename_prefix.as_deref(),
        rename_pattern: rename_pattern.as_deref(),
        rename_replacement: rename_replacement.as_deref(),
    };
    if let Err(e) = crate::remote_sub::validate_process_options(&opts) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }

    let refresh_interval_secs = body.refresh_interval_secs.unwrap_or(21600).max(0);
    if refresh_interval_secs > 0 && refresh_interval_secs < 300 {
        return json_err(
            StatusCode::BAD_REQUEST,
            "refreshIntervalSecs must be 0 (manual) or at least 300 seconds",
        );
    }

    let created = match state.db.create_remote_sub(
        crate::db::RemoteSubCreateInput {
            name,
            url,
            tags: body.tags,
            enabled: body.enabled.unwrap_or(true),
            refresh_interval_secs,
            user_agent,
            filter_invalid: body.filter_invalid.unwrap_or(true),
            include_pattern,
            exclude_pattern,
            rename_prefix,
            rename_pattern,
            rename_replacement,
        },
        &user.email,
    ) {
        Ok(r) => r,
        Err(e) => {
            let msg = e.to_string();
            let status = if msg.contains("UNIQUE") {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            return json_err(status, msg);
        }
    };

    if body.fetch_now.unwrap_or(true) {
        let fetch_opts = process_opts_for(&created);
        match crate::remote_sub::fetch_remote_subscription(
            &state.http,
            &created.url,
            created.user_agent.as_deref(),
            &fetch_opts,
        )
        .await
        {
            Ok(fetched) => {
                if let Ok(Some(updated)) = state.db.update_remote_sub_fetch_result(
                    &created.id,
                    &fetched.nodes,
                    fetched.userinfo.as_deref(),
                    fetched.profile_update_interval,
                ) {
                    return (
                        StatusCode::CREATED,
                        Json(json!({
                            "remoteSub": remote_sub_to_json(&updated),
                            "fetch": {
                                "ok": true,
                                "rawCount": fetched.raw_count,
                                "filteredCount": fetched.filtered_count,
                                "nodeCount": fetched.nodes.len(),
                                "warnings": fetched.warnings,
                            }
                        })),
                    )
                        .into_response();
                }
            }
            Err(e) => {
                let err_str = e.to_string();
                let _ = state
                    .db
                    .record_remote_sub_fetch_error(&created.id, &err_str);
                let latest = state
                    .db
                    .get_remote_sub(&created.id)
                    .ok()
                    .flatten()
                    .unwrap_or(created);
                return (
                    StatusCode::CREATED,
                    Json(json!({
                        "remoteSub": remote_sub_to_json(&latest),
                        "fetch": {
                            "ok": false,
                            "error": err_str,
                        }
                    })),
                )
                    .into_response();
            }
        }
    }

    (
        StatusCode::CREATED,
        Json(json!({ "remoteSub": remote_sub_to_json(&created) })),
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchRemoteSubBody {
    pub name: Option<String>,
    pub url: Option<String>,
    pub tags: Option<Vec<String>>,
    pub enabled: Option<bool>,
    pub refresh_interval_secs: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_optional_string_patch")]
    pub user_agent: Option<Option<String>>,
    pub filter_invalid: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_optional_string_patch")]
    pub include_pattern: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_string_patch")]
    pub exclude_pattern: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_string_patch")]
    pub rename_prefix: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_string_patch")]
    pub rename_pattern: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_string_patch")]
    pub rename_replacement: Option<Option<String>>,
    pub refetch: Option<bool>,
}

pub async fn patch_remote_sub(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<PatchRemoteSubBody>,
) -> Response {
    let user = match check_portal_auth(&state, &headers, &Method::PATCH) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let existing = match state.db.get_remote_sub(&id) {
        Ok(Some(r)) => r,
        Ok(None) => return json_err(StatusCode::NOT_FOUND, "remote subscription not found"),
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    if let Some(ref n) = body.name {
        let t = n.trim();
        if t.is_empty() || t.len() > 64 {
            return json_err(StatusCode::BAD_REQUEST, "name must be 1..64 characters");
        }
    }
    if let Some(ref u) = body.url {
        if let Err(e) = crate::remote_sub::validate_remote_url(u.trim()) {
            return json_err(StatusCode::BAD_REQUEST, e.to_string());
        }
    }
    if let Some(secs) = body.refresh_interval_secs {
        if secs < 0 || (secs > 0 && secs < 300) {
            return json_err(
                StatusCode::BAD_REQUEST,
                "refreshIntervalSecs must be 0 (manual) or at least 300 seconds",
            );
        }
    }

    let clean_opt_opt = |v: Option<Option<String>>| -> Option<Option<String>> {
        v.map(|inner| inner.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
    };
    let include_pattern = clean_opt_opt(body.include_pattern);
    let exclude_pattern = clean_opt_opt(body.exclude_pattern);
    let rename_pattern = clean_opt_opt(body.rename_pattern);
    let user_agent = clean_opt_opt(body.user_agent);
    let rename_prefix = body
        .rename_prefix
        .map(|inner| inner.filter(|s| !s.is_empty()));
    let rename_replacement = body
        .rename_replacement
        .map(|inner| inner.filter(|s| !s.is_empty()));

    let eff_filter = body.filter_invalid.unwrap_or(existing.filter_invalid);
    let eff_inc = include_pattern
        .as_ref()
        .unwrap_or(&existing.include_pattern);
    let eff_exc = exclude_pattern
        .as_ref()
        .unwrap_or(&existing.exclude_pattern);
    let eff_rpat = rename_pattern
        .as_ref()
        .unwrap_or(&existing.rename_pattern);
    let eff_rrep = rename_replacement
        .as_ref()
        .unwrap_or(&existing.rename_replacement);
    let eff_rpre = rename_prefix
        .as_ref()
        .unwrap_or(&existing.rename_prefix);

    let check_opts = crate::remote_sub::NodeProcessOptions {
        filter_invalid: eff_filter,
        include_pattern: eff_inc.as_deref(),
        exclude_pattern: eff_exc.as_deref(),
        rename_prefix: eff_rpre.as_deref(),
        rename_pattern: eff_rpat.as_deref(),
        rename_replacement: eff_rrep.as_deref(),
    };
    if let Err(e) = crate::remote_sub::validate_process_options(&check_opts) {
        return json_err(StatusCode::BAD_REQUEST, e.to_string());
    }

    let mut updated = match state.db.update_remote_sub(
        &id,
        crate::db::RemoteSubPatchInput {
            name: body.name.map(|s| s.trim().to_string()),
            url: body.url.map(|s| s.trim().to_string()),
            tags: body.tags,
            enabled: body.enabled,
            refresh_interval_secs: body.refresh_interval_secs,
            user_agent,
            filter_invalid: body.filter_invalid,
            include_pattern,
            exclude_pattern,
            rename_prefix,
            rename_pattern,
            rename_replacement,
        },
        &user.email,
    ) {
        Ok(Some(r)) => r,
        Ok(None) => return json_err(StatusCode::NOT_FOUND, "remote subscription not found"),
        Err(e) => {
            let msg = e.to_string();
            let status = if msg.contains("UNIQUE") {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            return json_err(status, msg);
        }
    };

    if body.refetch.unwrap_or(false) {
        let fetch_opts = process_opts_for(&updated);
        match crate::remote_sub::fetch_remote_subscription(
            &state.http,
            &updated.url,
            updated.user_agent.as_deref(),
            &fetch_opts,
        )
        .await
        {
            Ok(fetched) => {
                if let Ok(Some(u)) = state.db.update_remote_sub_fetch_result(
                    &updated.id,
                    &fetched.nodes,
                    fetched.userinfo.as_deref(),
                    fetched.profile_update_interval,
                ) {
                    updated = u;
                }
            }
            Err(e) => {
                let _ = state
                    .db
                    .record_remote_sub_fetch_error(&updated.id, &e.to_string());
                if let Ok(Some(u)) = state.db.get_remote_sub(&updated.id) {
                    updated = u;
                }
            }
        }
    }

    Json(json!({ "remoteSub": remote_sub_to_json(&updated) })).into_response()
}

pub async fn delete_remote_sub(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::DELETE) {
        return r;
    }
    match state.db.delete_remote_sub(&id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => json_err(StatusCode::NOT_FOUND, "remote subscription not found"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn refresh_remote_sub(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::POST) {
        return r;
    }
    let remote = match state.db.get_remote_sub(&id) {
        Ok(Some(r)) => r,
        Ok(None) => return json_err(StatusCode::NOT_FOUND, "remote subscription not found"),
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let opts = process_opts_for(&remote);
    match crate::remote_sub::fetch_remote_subscription(
        &state.http,
        &remote.url,
        remote.user_agent.as_deref(),
        &opts,
    )
    .await
    {
        Ok(fetched) => match state.db.update_remote_sub_fetch_result(
            &remote.id,
            &fetched.nodes,
            fetched.userinfo.as_deref(),
            fetched.profile_update_interval,
        ) {
            Ok(Some(updated)) => Json(json!({
                "remoteSub": remote_sub_to_json(&updated),
                "fetch": {
                    "ok": true,
                    "rawCount": fetched.raw_count,
                    "filteredCount": fetched.filtered_count,
                    "nodeCount": fetched.nodes.len(),
                    "warnings": fetched.warnings,
                }
            }))
            .into_response(),
            Ok(None) => json_err(StatusCode::NOT_FOUND, "remote subscription not found"),
            Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        },
        Err(e) => {
            let err_str = e.to_string();
            let _ = state.db.record_remote_sub_fetch_error(&remote.id, &err_str);
            let latest = state
                .db
                .get_remote_sub(&remote.id)
                .ok()
                .flatten()
                .unwrap_or(remote);
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({
                    "error": err_str,
                    "remoteSub": remote_sub_to_json(&latest),
                })),
            )
                .into_response()
        }
    }
}

pub async fn refresh_all_remote_subs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = check_portal_auth(&state, &headers, &Method::POST) {
        return r;
    }
    let remotes = match state.db.list_remote_subs(true) {
        Ok(r) => r,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let mut results = Vec::with_capacity(remotes.len());
    for remote in remotes {
        let opts = process_opts_for(&remote);
        match crate::remote_sub::fetch_remote_subscription(
            &state.http,
            &remote.url,
            remote.user_agent.as_deref(),
            &opts,
        )
        .await
        {
            Ok(fetched) => {
                let _ = state.db.update_remote_sub_fetch_result(
                    &remote.id,
                    &fetched.nodes,
                    fetched.userinfo.as_deref(),
                    fetched.profile_update_interval,
                );
                results.push(json!({
                    "id": remote.id,
                    "name": remote.name,
                    "ok": true,
                    "rawCount": fetched.raw_count,
                    "filteredCount": fetched.filtered_count,
                    "nodeCount": fetched.nodes.len(),
                }));
            }
            Err(e) => {
                let err_str = e.to_string();
                let _ = state.db.record_remote_sub_fetch_error(&remote.id, &err_str);
                results.push(json!({
                    "id": remote.id,
                    "name": remote.name,
                    "ok": false,
                    "error": err_str,
                }));
            }
        }
    }
    let all = state.db.list_remote_subs(false).unwrap_or_default();
    let list: Vec<Value> = all.iter().map(remote_sub_to_json).collect();
    Json(json!({ "results": results, "remoteSubs": list })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summarize_rules_yaml_matches_frontend_shape() {
        let mut files = BTreeMap::new();
        files.insert(
            "rule-sets/my-local.yaml".to_string(),
            "domain_suffix:\n  - example.com\n".to_string(),
        );
        files.insert(
            "rule-sets/gfw.yaml".to_string(),
            "behavior: domain\nmihomo: https://example.com/gfw.mrs\nsingbox: https://example.com/gfw.srs\n".to_string(),
        );
        let (available, kinds) = collect_available_rule_sets(&files);
        assert_eq!(available.len(), 2);
        assert_eq!(available[0]["name"], "gfw");
        assert_eq!(available[0]["kind"], "remote");
        assert_eq!(available[1]["name"], "my-local");
        assert_eq!(available[1]["kind"], "local");

        let yaml = r#"
groups:
  - name: Proxy
    type: select
  - name: AI
    type: url-test
    include: "JP|SG"
rule_sets:
  inline-set:
    behavior: domain
    mihomo: https://example.com/inline.mrs
rules:
  - rule_set: [my-local, gfw, inline-set, ghost]
    target: Proxy
final: DIRECT
"#;
        let summary = summarize_rules_yaml("default", yaml, &kinds);
        assert_eq!(summary["name"], "default");
        assert_eq!(summary["ruleCount"], 1);
        assert_eq!(summary["final"], "DIRECT");
        assert!(summary.get("error").is_none());
        assert_eq!(
            summary["groups"],
            json!([
                { "name": "Proxy", "type": "select" },
                { "name": "AI", "type": "url-test" },
            ])
        );
        assert_eq!(
            summary["ruleSets"],
            json!([
                { "name": "my-local", "kind": "local" },
                { "name": "gfw", "kind": "remote" },
                { "name": "inline-set", "kind": "inline" },
                { "name": "ghost", "kind": "missing" },
            ])
        );

        let broken = summarize_rules_yaml("broken", "not: [valid", &kinds);
        assert_eq!(broken["name"], "broken");
        assert_eq!(broken["groups"], json!([]));
        assert_eq!(broken["ruleSets"], json!([]));
        assert_eq!(broken["ruleCount"], 0);
        assert!(broken["error"].as_str().is_some_and(|s| !s.is_empty()));
    }
}
