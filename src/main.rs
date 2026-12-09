//! sub-worker: self-hosted Rust proxy subscription & dotfiles portal.

mod auth;
mod config;
mod crypto;
mod db;
mod default_bases;
mod dotfiles;
mod import;
mod links;
mod lists;
mod mirror;
mod oidc;
mod remote_sub;
mod render;
mod routes;
mod schema;
mod srs;
mod templates;
mod validate;
mod verify;

use crate::auth::AuthRateLimiter;
use crate::config::{resolve_encryption_key, AppConfig};
use crate::db::Db;
use crate::routes::{build_router, AppState};
use crate::srs::SrsCompiler;
use crate::verify::Verifier;
use anyhow::Result;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tracing_subscriber::{fmt, EnvFilter};

#[tokio::main]
async fn main() -> Result<()> {
    fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("sub_worker=info,tower_http=info")),
        )
        .init();

    let mut cfg = AppConfig::from_env();
    if let Some(ref err) = cfg.oidc_error {
        anyhow::bail!("invalid OIDC configuration: {err}");
    }
    let (encryption_key, created_key_path) =
        resolve_encryption_key(&cfg.encryption_key, &cfg.data_dir)?;
    if let Some(ref path) = created_key_path {
        tracing::warn!(
            path = %path.display(),
            "generated persistent encryption key; back up this file (or set ENCRYPTION_KEY) to preserve encrypted data"
        );
    }
    cfg.encryption_key = encryption_key;

    let config = Arc::new(cfg);
    std::fs::create_dir_all(&config.cache_dir)?;

    let db = Db::open(&config.database_path, config.encryption_key.clone())?;
    let db_password_hash = db.get_admin_password_hash()?;
    let setup_token = if !config.auth_disabled
        && config.admin_password.is_empty()
        && config.oidc.is_none()
        && db_password_hash.is_none()
    {
        let token = crate::crypto::random_token(18);
        tracing::warn!(
            "\n============================================================\n\
             DotHub first-run setup required!\n\
             Open the web UI and enter this one-time Setup Token to set\n\
             your admin password:\n\n\
               SETUP TOKEN: {token}\n\n\
             (Or restart with ADMIN_PASSWORD=... or OIDC_* configured)\n\
             ============================================================"
        );
        Some(token)
    } else {
        None
    };

    let seeded = db.seed_from_dir(&config.sub_space, &config.defaults_dir)?;
    if seeded > 0 {
        tracing::info!(space = %config.sub_space, files = seeded, "seeded empty store from defaults/");
    }
    let migrated_bases = db.migrate_legacy_base_templates(&config.sub_space)?;
    if migrated_bases > 0 {
        tracing::info!(
            space = %config.sub_space,
            templates = migrated_bases,
            "migrated customized legacy base templates into templates/"
        );
    }
    let srs = SrsCompiler::new(&config.singbox_bin, &config.cache_dir);
    let verifier = Verifier::new(&config.singbox_bin, &config.mihomo_bin);
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent("sub-worker/2.0")
        .build()?;

    let counts = db.count_nodes_and_subs().unwrap_or_default();
    tracing::info!(
        bind = %config.bind,
        db = %config.database_path.display(),
        srs_available = srs.is_available(),
        nodes = counts.get("nodes").copied().unwrap_or(0),
        subscriptions = counts.get("subscriptions").copied().unwrap_or(0),
        setup_required = setup_token.is_some(),
        "starting sub-worker"
    );

    let state = AppState {
        config: config.clone(),
        db,
        http,
        srs,
        verifier,
        oidc_cache: crate::oidc::OidcDiscoveryCache::default(),
        admin_password_hash: Arc::new(RwLock::new(db_password_hash)),
        setup_token: Arc::new(tokio::sync::Mutex::new(setup_token)),
        auth_limiter: Arc::new(AuthRateLimiter::default()),
    };

    spawn_remote_sub_refresher(state.clone());

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind(&config.bind).await?;
    tracing::info!("listening on http://{}", config.bind);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}

fn spawn_remote_sub_refresher(state: AppState) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        // Skip immediate tick so startup stays fast; first check runs after 60s
        interval.tick().await;
        loop {
            interval.tick().await;
            let remotes = match state.db.list_remote_subs(true) {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!(error = %e, "remote sub refresher failed to list sources");
                    continue;
                }
            };
            let now = chrono::Utc::now();
            for remote in remotes {
                if remote.refresh_interval_secs <= 0 {
                    continue;
                }
                let due = match remote.last_fetched_at.as_deref() {
                    None => true,
                    Some(ts) => chrono::DateTime::parse_from_rfc3339(ts)
                        .map(|dt| {
                            (now - dt.with_timezone(&chrono::Utc)).num_seconds()
                                >= remote.refresh_interval_secs
                        })
                        .unwrap_or(true),
                };
                if !due {
                    continue;
                }
                let opts = crate::remote_sub::NodeProcessOptions {
                    filter_invalid: remote.filter_invalid,
                    include_pattern: remote.include_pattern.as_deref(),
                    exclude_pattern: remote.exclude_pattern.as_deref(),
                    rename_prefix: remote.rename_prefix.as_deref(),
                    rename_pattern: remote.rename_pattern.as_deref(),
                    rename_replacement: remote.rename_replacement.as_deref(),
                };
                match crate::remote_sub::fetch_remote_subscription(
                    &state.http,
                    &remote.url,
                    remote.user_agent.as_deref(),
                    &opts,
                )
                .await
                {
                    Ok(fetched) => {
                        if let Err(e) = state.db.update_remote_sub_fetch_result(
                            &remote.id,
                            &fetched.nodes,
                            fetched.userinfo.as_deref(),
                            fetched.profile_update_interval,
                        ) {
                            tracing::warn!(
                                remote = %remote.name,
                                error = %e,
                                "failed to save refreshed remote subscription"
                            );
                        } else {
                            tracing::info!(
                                remote = %remote.name,
                                nodes = fetched.nodes.len(),
                                filtered = fetched.filtered_count,
                                "refreshed remote subscription"
                            );
                        }
                    }
                    Err(e) => {
                        tracing::warn!(
                            remote = %remote.name,
                            error = %e,
                            "remote subscription background refresh failed"
                        );
                        let _ = state
                            .db
                            .record_remote_sub_fetch_error(&remote.id, &e.to_string());
                    }
                }
            }
        }
    });
}
