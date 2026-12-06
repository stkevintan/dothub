//! Axum HTTP router and shared application state.

pub mod portal_files;
pub mod portal_proxy;
pub mod portal_tools;
pub mod public;

use crate::auth;
use crate::config::AppConfig;
use crate::db::Db;
use crate::default_bases::{DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON};
use crate::lists::{collect_rule_sets, RuleSetEntry};
use crate::render::{mihomo::render_mihomo, singbox::render_singbox, RenderContext};
use crate::schema::{select_nodes, ProxyNode, RulesFile};
use crate::srs::SrsCompiler;
use crate::verify::Verifier;
use anyhow::{anyhow, bail, Result};
use axum::{
    extract::State,
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::json;

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub email: String,
}
use std::collections::BTreeMap;
use std::sync::Arc;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub db: Db,
    pub http: reqwest::Client,
    pub srs: SrsCompiler,
    pub verifier: Verifier,
}

type SubBundle = (
    Vec<ProxyNode>,
    RulesFile,
    String,
    String,
    BTreeMap<String, RuleSetEntry>,
    BTreeMap<String, String>,
);

impl AppState {
    pub fn origin_from_headers(&self, headers: &HeaderMap) -> String {
        if let Some(ref base) = self.config.sub_base_url {
            return base.clone();
        }
        let proto = headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("https");
        let host = headers
            .get("x-forwarded-host")
            .or_else(|| headers.get(header::HOST))
            .and_then(|v| v.to_str().ok())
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
        let all_nodes = self.db.list_nodes(true)?;
        let (indices, _) = select_nodes(
            &all_nodes,
            sub.nodes.as_ref(),
            |n| n.name.as_str(),
            |n| n.tags.as_slice(),
        )?;
        let nodes: Vec<ProxyNode> = indices.into_iter().map(|i| all_nodes[i].node.clone()).collect();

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
        let base_mihomo = files
            .get("base/mihomo.yaml")
            .cloned()
            .unwrap_or_else(|| DEFAULT_MIHOMO_BASE_YAML.to_string());
        let base_singbox = files
            .get("base/singbox.json")
            .cloned()
            .unwrap_or_else(|| DEFAULT_SINGBOX_BASE_JSON.to_string());

        let rule_sets = collect_rule_sets(files.iter().map(|(k, v)| (k.as_str(), v.as_str())))?;
        let mut lists = BTreeMap::new();
        for (p, c) in &files {
            if let Some(name) = p.strip_prefix("lists/").and_then(|s| s.strip_suffix(".yaml")) {
                lists.insert(name.to_string(), c.clone());
            }
        }
        Ok((nodes, rules, base_mihomo, base_singbox, rule_sets, lists))
    }

    pub fn render_for_subscription(
        &self,
        sub_name: &str,
        target: &str,
        list_base_url: Option<&str>,
        mirror_origin: Option<&str>,
    ) -> Result<String> {
        let (nodes, rules, base_mh, base_sb, rule_sets, lists) =
            self.load_sub_bundle(sub_name, None)?;
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: &base_mh,
            base_singbox_json: &base_sb,
            rule_sets: &rule_sets,
            lists: &lists,
            list_base_url,
            mirror_origin,
            srs_enabled: self.srs.is_available(),
        };
        match target {
            "mihomo" => render_mihomo(&ctx),
            "singbox" => render_singbox(&ctx),
            other => bail!("unknown target {other}"),
        }
    }

    pub fn render_for_rules(
        &self,
        rules_name: &str,
        target: &str,
        list_base_url: Option<&str>,
        mirror_origin: Option<&str>,
    ) -> Result<String> {
        let files = self.db.get_all_files(&self.config.sub_space)?;
        let rpath = format!("rules/{rules_name}.yaml");
        let rules_yaml = files
            .get(&rpath)
            .ok_or_else(|| anyhow!("routing file \"{rpath}\" not found"))?;
        let rules = RulesFile::parse_yaml(rules_yaml)?;
        let nodes: Vec<ProxyNode> = self
            .db
            .list_nodes(true)?
            .into_iter()
            .map(|n| n.node)
            .collect();
        let base_mh = files
            .get("base/mihomo.yaml")
            .cloned()
            .unwrap_or_else(|| DEFAULT_MIHOMO_BASE_YAML.to_string());
        let base_sb = files
            .get("base/singbox.json")
            .cloned()
            .unwrap_or_else(|| DEFAULT_SINGBOX_BASE_JSON.to_string());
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
            rule_sets: &rule_sets,
            lists: &lists,
            list_base_url,
            mirror_origin,
            srs_enabled: self.srs.is_available(),
        };
        match target {
            "mihomo" => render_mihomo(&ctx),
            "singbox" => render_singbox(&ctx),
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
    match auth::authenticate_request(
        headers,
        &state.config.admin_password,
        state.config.auth_disabled,
        &state.config.encryption_key,
        &state.config.admin_email,
    ) {
        Some(email) => Ok(AuthUser { email }),
        None => Err(json_err(StatusCode::UNAUTHORIZED, "unauthorized")),
    }
}

#[derive(serde::Deserialize)]
struct LoginReq {
    password: String,
}

async fn api_login(
    State(state): State<AppState>,
    Json(body): Json<LoginReq>,
) -> Response {
    if !auth::verify_password(&body.password, &state.config.admin_password) {
        return json_err(StatusCode::UNAUTHORIZED, "invalid password");
    }
    let cookie = auth::issue_session_cookie(
        &state.config.admin_email,
        &state.config.admin_password,
        &state.config.encryption_key,
        state.config.cookie_secure,
    );
    let mut headers = HeaderMap::new();
    headers.insert(header::SET_COOKIE, cookie.parse().unwrap());
    (
        StatusCode::OK,
        headers,
        Json(json!({ "ok": true, "user": state.config.admin_email })),
    )
        .into_response()
}

async fn api_logout(State(state): State<AppState>) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        auth::clear_session_cookie(state.config.cookie_secure)
            .parse()
            .unwrap(),
    );
    (StatusCode::OK, headers, Json(json!({ "ok": true }))).into_response()
}

async fn api_me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let auth_required = !state.config.auth_disabled;
    match auth::authenticate_request(
        &headers,
        &state.config.admin_password,
        state.config.auth_disabled,
        &state.config.encryption_key,
        &state.config.admin_email,
    ) {
        Some(email) => Json(json!({ "email": email, "user": email, "auth_required": auth_required })).into_response(),
        None => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "auth_required": auth_required })),
        )
            .into_response(),
    }
}

async fn healthz() -> &'static str {
    "ok"
}

pub fn build_router(state: AppState) -> Router {
    let static_dir = state.config.static_dir.clone();
    let index_file = static_dir.join("index.html");
    let spa = ServeDir::new(&static_dir).fallback(ServeFile::new(index_file));

    let api = Router::new()
        .route("/login", post(api_login))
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
        .route(
            "/client-defaults",
            get(portal_files::get_client_defaults)
                .put(portal_files::put_client_defaults)
                .delete(portal_files::delete_client_defaults),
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
        .route("/export/{space_tar}", get(portal_tools::export_space));

    Router::new()
        .route("/", get(|| async { Redirect::temporary("/ui") }))
        .route("/healthz", get(healthz))
        .route("/gh/{*rest}", get(public::mirror_gh))
        .route("/d/{token}/{system}/manifest.json", get(public::legacy_dotfiles_manifest))
        .route("/d/{token}/{system}/bundle.tar", get(public::legacy_dotfiles_bundle))
        .route("/d/{token}/{system}/install.sh", get(public::legacy_dotfiles_install_sh))
        .route("/d/{token}/{system}/install.ps1", get(public::legacy_dotfiles_install_ps1))
        .route("/d/{token}/{system}/raw/{*path}", get(public::legacy_dotfiles_raw))
        .route("/dotfiles/{token}/manifest", get(public::dotfiles_manifest))
        .route("/dotfiles/{token}/manifest.json", get(public::dotfiles_manifest))
        .route("/dotfiles/{token}/bundle.tar", get(public::dotfiles_bundle))
        .route("/dotfiles/{token}/install.sh", get(public::dotfiles_install_sh))
        .route("/dotfiles/{token}/install.ps1", get(public::dotfiles_install_ps1))
        .route("/dotfiles/{token}/raw/{*path}", get(public::dotfiles_raw))
        .route("/{token}/mihomo", get(public::sub_mihomo))
        .route("/{token}/singbox", get(public::sub_singbox))
        .route("/{token}/lists/{*rest}", get(public::sub_list))
        .nest("/ui/api", api)
        .nest_service("/ui", spa)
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
            database_path: tmp.join("test.sqlite"),
            cache_dir: tmp.join("cache"),
            static_dir: tmp.join("portal"),
            defaults_dir: tmp.join("defaults"),
            encryption_key: enc_key,
            admin_password: "secret-password".to_string(),
            auth_disabled: false,
            admin_email: "admin@test.local".to_string(),
            sub_base_url: None,
            sub_space: "sub".to_string(),
            spaces: vec![
                SpaceConfig {
                    name: "sub".into(),
                    paths: vec!["base/".into(), "rules/".into(), "rule-sets/".into()],
                    validate: "sub".into(),
                },
                SpaceConfig {
                    name: "dotfiles".into(),
                    paths: vec!["common/".into(), "linux/".into()],
                    validate: "none".into(),
                },
            ],
            export_spaces: vec!["dotfiles".into()],
            singbox_bin: std::env::var("SINGBOX_BIN").unwrap_or_else(|_| "sing-box".into()),
            mihomo_bin: std::env::var("MIHOMO_BIN").unwrap_or_else(|_| "mihomo".into()),
            cookie_secure: false,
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
        let state = test_state(tmp.path());
        let app = build_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::builder().build().unwrap();

        // 1. Healthz works without auth
        let r = client.get(format!("{base}/healthz")).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.text().await.unwrap(), "ok");

        // 2. /ui/api/me returns 401 before login
        let r = client.get(format!("{base}/ui/api/me")).send().await.unwrap();
        assert_eq!(r.status(), 401);

        // 3. Wrong password returns 401, right password sets session cookie
        let r = with_json(
            client.post(format!("{base}/ui/api/login")),
            json!({ "password": "wrong" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 401);

        let r = with_json(
            client.post(format!("{base}/ui/api/login")),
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

        // 4. /ui/api/me and /ui/api/spaces succeed with cookie
        let r = client
            .get(format!("{base}/ui/api/me"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let me = read_json(r).await;
        assert_eq!(me["email"], "admin@test.local");

        let spaces = read_json(
            client
                .get(format!("{base}/ui/api/spaces"))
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
                .put(format!("{base}/ui/api/files?space=sub&path=rule-sets/my-local.yaml"))
                .header("Cookie", &cookie),
            json!({ "content": "domain_suffix:\n  - example.com\n" }),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(r.status(), 403);

        let r = with_json(
            client
                .put(format!("{base}/ui/api/files?space=sub&path=rule-sets/my-local.yaml"))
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
                .put(format!("{base}/ui/api/files?space=sub&path=rules/default.yaml"))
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
                .post(format!("{base}/ui/api/nodes"))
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
                    .post(format!("{base}/ui/api/subscriptions"))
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
                .put(format!("{base}/ui/api/files?space=dotfiles&path=common/.bashrc"))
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
                    .post(format!("{base}/ui/api/dotfiles/tokens"))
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
                .put(format!("{base}/ui/api/files?space=sub&path=foo.yaml"))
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
                    .post(format!("{base}/ui/api/subscriptions"))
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
            .get(format!("http://{addr}/ui/api/spaces"))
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
}
