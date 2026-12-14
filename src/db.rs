//! SQLite persistence layer (100% schema- and wire-compatible with the original Cloudflare D1 DB).

use crate::crypto::{decrypt_text as decrypt, encrypt_text as encrypt, random_token, sha256_hex};
use crate::schema::{
    default_subscription_clients, is_valid_rules_name, is_valid_sub_name,
    normalize_subscription_clients, NodeSelection, ProxyNode,
};
use crate::templates::{
    normalize_default_template, normalize_sub_template_override, template_matches_builtin,
    TemplateClient, LEGACY_MIHOMO_BASE_PATH, LEGACY_SINGBOX_BASE_PATH,
    SETTING_DEFAULT_DAE_TEMPLATE, SETTING_DEFAULT_MIHOMO_TEMPLATE,
    SETTING_DEFAULT_SINGBOX_TEMPLATE, SETTING_LEGACY_BASE_MIGRATED,
};
use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

pub const SETTING_ADMIN_PASSWORD_HASH: &str = "auth.admin_password_hash";

const MIGRATIONS: &[(&str, &str)] = &[
    ("0001_files.sql", include_str!("../migrations/0001_files.sql")),
    ("0002_rules_dir.sql", include_str!("../migrations/0002_rules_dir.sql")),
    ("0003_nodes_and_subs.sql", include_str!("../migrations/0003_nodes_and_subs.sql")),
    ("0004_dotfiles_tokens.sql", include_str!("../migrations/0004_dotfiles_tokens.sql")),
    ("0005_sub_routing_yaml.sql", include_str!("../migrations/0005_sub_routing_yaml.sql")),
    ("0006_proxy_settings.sql", include_str!("../migrations/0006_proxy_settings.sql")),
    (
        "0007_sub_mihomo_template.sql",
        include_str!("../migrations/0007_sub_mihomo_template.sql"),
    ),
    (
        "0008_sub_singbox_template.sql",
        include_str!("../migrations/0008_sub_singbox_template.sql"),
    ),
    (
        "0009_remote_subscriptions.sql",
        include_str!("../migrations/0009_remote_subscriptions.sql"),
    ),
    (
        "0010_sub_dae_template.sql",
        include_str!("../migrations/0010_sub_dae_template.sql"),
    ),
    (
        "0011_sub_clients.sql",
        include_str!("../migrations/0011_sub_clients.sql"),
    ),
];

type NodeRow = (String, String, String, String, i64, String, String, String);
type SubRow = (
    String,
    i64,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
    String,
    String,
);

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
    enc_key: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileEntry {
    pub path: String,
    pub content: String,
    pub version: i64,
    pub sha256: String,
    pub updated_at: String,
    pub updated_by: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoredFile {
    pub path: String,
    pub content: String,
    pub version: i64,
    pub sha256: String,
    pub updated_at: String,
    pub updated_by: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileVersion {
    pub version: i64,
    pub deleted: bool,
    pub updated_at: String,
    pub updated_by: String,
}

#[derive(Debug, Clone)]
pub struct StoredNode {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub tags: Vec<String>,
    pub enabled: bool,
    pub node: ProxyNode,
    pub updated_at: String,
    pub updated_by: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NodeSummary {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub server: String,
    pub port: u16,
    pub tags: Vec<String>,
    pub enabled: bool,
    pub updated_at: String,
    pub updated_by: String,
}

impl StoredNode {
    pub fn summary(&self) -> NodeSummary {
        NodeSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: self.kind.clone(),
            server: self.node.server().to_string(),
            port: self.node.port(),
            tags: self.tags.clone(),
            enabled: self.enabled,
            updated_at: self.updated_at.clone(),
            updated_by: self.updated_by.clone(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct DefaultTemplates {
    pub mihomo: Option<String>,
    pub singbox: Option<String>,
    pub dae: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoredSubscription {
    pub name: String,
    pub version: i64,
    pub rules: String,
    pub routing_yaml: Option<String>,
    pub nodes: Option<NodeSelection>,
    pub clients: Vec<String>,
    pub mihomo_template: Option<String>,
    pub singbox_template: Option<String>,
    pub dae_template: Option<String>,
    pub token_prefix: String,
    #[serde(skip_serializing)]
    pub token: Option<String>,
    pub updated_at: String,
    pub updated_by: String,
}

impl StoredSubscription {
    pub fn supports_client(&self, target: &str) -> bool {
        self.clients.iter().any(|c| c == target)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DotfilesTokenRow {
    pub name: String,
    pub system: String,
    pub token_prefix: String,
    #[serde(skip_serializing)]
    pub token: Option<String>,
    pub updated_at: String,
    pub updated_by: String,
}

#[derive(Debug, Clone)]
pub struct StoredRemoteSub {
    pub id: String,
    pub name: String,
    pub url: String,
    pub tags: Vec<String>,
    pub enabled: bool,
    pub refresh_interval_secs: i64,
    pub user_agent: Option<String>,
    pub filter_invalid: bool,
    pub include_pattern: Option<String>,
    pub exclude_pattern: Option<String>,
    pub rename_prefix: Option<String>,
    pub rename_pattern: Option<String>,
    pub rename_replacement: Option<String>,
    pub nodes: Vec<ProxyNode>,
    pub node_count: usize,
    pub userinfo: Option<String>,
    pub profile_update_interval: Option<u32>,
    pub last_fetched_at: Option<String>,
    pub last_error: Option<String>,
    pub updated_at: String,
    pub updated_by: String,
}

#[derive(Debug, Clone)]
pub struct RemoteSubCreateInput {
    pub name: String,
    pub url: String,
    pub tags: Vec<String>,
    pub enabled: bool,
    pub refresh_interval_secs: i64,
    pub user_agent: Option<String>,
    pub filter_invalid: bool,
    pub include_pattern: Option<String>,
    pub exclude_pattern: Option<String>,
    pub rename_prefix: Option<String>,
    pub rename_pattern: Option<String>,
    pub rename_replacement: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct RemoteSubPatchInput {
    pub name: Option<String>,
    pub url: Option<String>,
    pub tags: Option<Vec<String>>,
    pub enabled: Option<bool>,
    pub refresh_interval_secs: Option<i64>,
    pub user_agent: Option<Option<String>>,
    pub filter_invalid: Option<bool>,
    pub include_pattern: Option<Option<String>>,
    pub exclude_pattern: Option<Option<String>>,
    pub rename_prefix: Option<Option<String>>,
    pub rename_pattern: Option<Option<String>>,
    pub rename_replacement: Option<Option<String>>,
}

#[derive(Debug, Clone)]
pub struct EffectiveNode {
    pub node: ProxyNode,
    pub tags: Vec<String>,
    pub remote_sub_id: Option<String>,
}

pub fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for t in tags {
        let s = t.trim().to_string();
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn is_valid_path(p: &str) -> bool {
    if p.is_empty() || p.len() > 256 || p.starts_with('/') || p.ends_with('/') || p.contains('\\') || p.contains("//") {
        return false;
    }
    !p.split('/').any(|s| s.is_empty() || s == "." || s == "..")
}

impl Db {
    pub fn open(path: &Path, enc_key: String) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path).with_context(|| format!("open SQLite {}", path.display()))?;
        conn.pragma_update(None, "journal_mode", "WAL").ok();
        conn.pragma_update(None, "busy_timeout", 5000).ok();
        conn.pragma_update(None, "foreign_keys", "ON").ok();
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            enc_key,
        };
        db.run_migrations()?;
        Ok(db)
    }

    #[cfg(test)]
    pub fn open_in_memory(enc_key: String) -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            enc_key,
        };
        db.run_migrations()?;
        Ok(db)
    }

    fn run_migrations(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        for (name, sql) in MIGRATIONS {
            if let Err(e) = conn.execute_batch(sql) {
                // ALTER TABLE ADD COLUMN on an already-migrated D1 export returns "duplicate column name"
                let msg = e.to_string().to_ascii_lowercase();
                if msg.contains("duplicate column name") {
                    continue;
                }
                return Err(e).with_context(|| format!("applying migration {name}"));
            }
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Files store (schema: files(space, path, content, version, updated_at, updated_by))
    // -----------------------------------------------------------------------

    pub fn list_files(&self, space: &str, prefix: Option<&str>) -> Result<Vec<FileEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(p) = prefix.filter(|s| !s.is_empty()) {
            let escaped = p.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
            let mut stmt = conn.prepare(
                "SELECT path, content, version, updated_at, updated_by FROM files
                 WHERE space = ?1 AND path LIKE ?2 ESCAPE '\\' ORDER BY path",
            )?;
            let rows = stmt.query_map(params![space, format!("{escaped}%")], |r| {
                let content: String = r.get(1)?;
                let sha256 = sha256_hex(&content);
                Ok(FileEntry {
                    path: r.get(0)?,
                    content,
                    version: r.get(2)?,
                    sha256,
                    updated_at: r.get(3)?,
                    updated_by: r.get(4)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT path, content, version, updated_at, updated_by FROM files WHERE space = ?1 ORDER BY path",
            )?;
            let rows = stmt.query_map(params![space], |r| {
                let content: String = r.get(1)?;
                let sha256 = sha256_hex(&content);
                Ok(FileEntry {
                    path: r.get(0)?,
                    content,
                    version: r.get(2)?,
                    sha256,
                    updated_at: r.get(3)?,
                    updated_by: r.get(4)?,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn get_file(&self, space: &str, path: &str) -> Result<Option<StoredFile>> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT path, content, version, updated_at, updated_by FROM files WHERE space = ?1 AND path = ?2",
                params![space, path],
                |r| {
                    let content: String = r.get(1)?;
                    let sha256 = sha256_hex(&content);
                    Ok(StoredFile {
                        path: r.get(0)?,
                        content,
                        version: r.get(2)?,
                        sha256,
                        updated_at: r.get(3)?,
                        updated_by: r.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn get_all_files(&self, space: &str) -> Result<BTreeMap<String, String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT path, content FROM files WHERE space = ?1 ORDER BY path")?;
        let mut out = BTreeMap::new();
        let rows = stmt.query_map(params![space], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (p, c) = row?;
            out.insert(p, c);
        }
        Ok(out)
    }

    fn next_file_version(tx: &rusqlite::Transaction<'_>, space: &str, path: &str) -> Result<i64> {
        let max_v: Option<i64> = tx
            .query_row(
                "SELECT MAX(version) FROM file_versions WHERE space = ?1 AND path = ?2",
                params![space, path],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        Ok(max_v.unwrap_or(0) + 1)
    }

    pub fn put_file(
        &self,
        space: &str,
        path: &str,
        content: &str,
        author: &str,
        _message: Option<&str>,
    ) -> Result<StoredFile> {
        if !is_valid_path(path) {
            bail!("invalid path: {path}");
        }
        let sha = sha256_hex(content);
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let ver = Self::next_file_version(&tx, space, path)?;
        tx.execute(
            "INSERT INTO files (space, path, content, version, updated_at, updated_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(space, path) DO UPDATE SET
               content = excluded.content, version = excluded.version,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by",
            params![space, path, content, ver, now, author],
        )?;
        tx.execute(
            "INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by)
             VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)",
            params![space, path, ver, content, now, author],
        )?;
        tx.commit()?;
        Ok(StoredFile {
            path: path.to_string(),
            content: content.to_string(),
            version: ver,
            sha256: sha,
            updated_at: now,
            updated_by: author.to_string(),
        })
    }

    pub fn delete_file(&self, space: &str, path: &str, author: &str, _message: Option<&str>) -> Result<bool> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let changed = tx.execute(
            "DELETE FROM files WHERE space = ?1 AND path = ?2",
            params![space, path],
        )?;
        if changed > 0 {
            let ver = Self::next_file_version(&tx, space, path)?;
            tx.execute(
                "INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by)
                 VALUES (?1, ?2, ?3, NULL, 1, ?4, ?5)",
                params![space, path, ver, now, author],
            )?;
        }
        tx.commit()?;
        Ok(changed > 0)
    }

    /// Atomically rename one or more files in `space`, optionally updating global default and
    /// per-subscription template references when moving files under `templates/`.
    pub fn rename_files_batch(
        &self,
        space: &str,
        pairs: &[(String, String)],
        update_template_refs: bool,
        author: &str,
    ) -> Result<(Vec<StoredFile>, usize)> {
        if pairs.is_empty() {
            return Ok((Vec::new(), 0));
        }
        let mut from_set = HashSet::with_capacity(pairs.len());
        let mut to_set = HashSet::with_capacity(pairs.len());
        for (from, to) in pairs {
            if !is_valid_path(from) || !is_valid_path(to) {
                bail!("invalid path");
            }
            if from == to {
                bail!("destination is the same as source");
            }
            if !from_set.insert(from.as_str()) {
                bail!("duplicate source path: {from}");
            }
            if !to_set.insert(to.as_str()) {
                bail!("duplicate destination path: {to}");
            }
        }
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;

        let mut loaded: Vec<(String, String, String)> = Vec::with_capacity(pairs.len());
        for (from, to) in pairs {
            let cur: Option<String> = tx
                .query_row(
                    "SELECT content FROM files WHERE space = ?1 AND path = ?2",
                    params![space, from],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(content) = cur else {
                bail!("not found");
            };
            if !from_set.contains(to.as_str()) {
                let exists: Option<i32> = tx
                    .query_row(
                        "SELECT 1 FROM files WHERE space = ?1 AND path = ?2",
                        params![space, to],
                        |r| r.get(0),
                    )
                    .optional()?;
                if exists.is_some() {
                    bail!("target already exists: {to}");
                }
            }
            loaded.push((from.clone(), to.clone(), content));
        }

        // Delete all sources first so swap/overlapping target names don't collide on PK.
        for (from, _, _) in &loaded {
            tx.execute(
                "DELETE FROM files WHERE space = ?1 AND path = ?2",
                params![space, from],
            )?;
            let from_ver = Self::next_file_version(&tx, space, from)?;
            tx.execute(
                "INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by)
                 VALUES (?1, ?2, ?3, NULL, 1, ?4, ?5)",
                params![space, from, from_ver, now, author],
            )?;
        }

        let mut moved = Vec::with_capacity(loaded.len());
        for (_, to, content) in &loaded {
            let to_ver = Self::next_file_version(&tx, space, to)?;
            tx.execute(
                "INSERT INTO files (space, path, content, version, updated_at, updated_by)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![space, to, content, to_ver, now, author],
            )?;
            tx.execute(
                "INSERT INTO file_versions (space, path, version, content, deleted, updated_at, updated_by)
                 VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)",
                params![space, to, to_ver, content, now, author],
            )?;
            moved.push(StoredFile {
                path: to.clone(),
                content: content.clone(),
                version: to_ver,
                sha256: sha256_hex(content),
                updated_at: now.clone(),
                updated_by: author.to_string(),
            });
        }

        let mut updated_refs = 0usize;
        if update_template_refs {
            for (from, to, _) in &loaded {
                updated_refs += tx.execute(
                    "UPDATE proxy_settings SET value = ?1, updated_at = ?2, updated_by = ?3
                     WHERE key IN (?4, ?5, ?6) AND value = ?7",
                    params![
                        to,
                        now,
                        author,
                        SETTING_DEFAULT_MIHOMO_TEMPLATE,
                        SETTING_DEFAULT_SINGBOX_TEMPLATE,
                        SETTING_DEFAULT_DAE_TEMPLATE,
                        from
                    ],
                )?;
                updated_refs += tx.execute(
                    "UPDATE proxy_subscriptions
                     SET mihomo_template = ?1, version = version + 1, updated_at = ?2, updated_by = ?3
                     WHERE mihomo_template = ?4",
                    params![to, now, author, from],
                )?;
                updated_refs += tx.execute(
                    "UPDATE proxy_subscriptions
                     SET singbox_template = ?1, version = version + 1, updated_at = ?2, updated_by = ?3
                     WHERE singbox_template = ?4",
                    params![to, now, author, from],
                )?;
                updated_refs += tx.execute(
                    "UPDATE proxy_subscriptions
                     SET dae_template = ?1, version = version + 1, updated_at = ?2, updated_by = ?3
                     WHERE dae_template = ?4",
                    params![to, now, author, from],
                )?;
            }
        }

        tx.commit()?;
        Ok((moved, updated_refs))
    }

    // -----------------------------------------------------------------------
    // Proxy settings (schema: proxy_settings(key, value, updated_at, updated_by))
    // -----------------------------------------------------------------------

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let val: Option<String> = conn
            .query_row(
                "SELECT value FROM proxy_settings WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(val)
    }

    pub fn set_setting(&self, key: &str, value: Option<&str>, author: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        match value.map(str::trim).filter(|s| !s.is_empty()) {
            Some(v) => {
                let now = now_iso();
                conn.execute(
                    "INSERT INTO proxy_settings (key, value, updated_at, updated_by)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(key) DO UPDATE SET
                       value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
                    params![key, v, now, author],
                )?;
            }
            None => {
                conn.execute("DELETE FROM proxy_settings WHERE key = ?1", params![key])?;
            }
        }
        Ok(())
    }

    pub fn get_default_templates(&self) -> Result<DefaultTemplates> {
        let mihomo = self.get_setting(SETTING_DEFAULT_MIHOMO_TEMPLATE)?;
        let singbox = self.get_setting(SETTING_DEFAULT_SINGBOX_TEMPLATE)?;
        let dae = self.get_setting(SETTING_DEFAULT_DAE_TEMPLATE)?;
        Ok(DefaultTemplates {
            mihomo: normalize_default_template(TemplateClient::Mihomo, mihomo.as_deref()),
            singbox: normalize_default_template(TemplateClient::Singbox, singbox.as_deref()),
            dae: normalize_default_template(TemplateClient::Dae, dae.as_deref()),
        })
    }

    pub fn set_default_templates(
        &self,
        mihomo: Option<Option<&str>>,
        singbox: Option<Option<&str>>,
        dae: Option<Option<&str>>,
        author: &str,
    ) -> Result<DefaultTemplates> {
        if let Some(opt) = mihomo {
            let norm = normalize_default_template(TemplateClient::Mihomo, opt);
            self.set_setting(SETTING_DEFAULT_MIHOMO_TEMPLATE, norm.as_deref(), author)?;
        }
        if let Some(opt) = singbox {
            let norm = normalize_default_template(TemplateClient::Singbox, opt);
            self.set_setting(SETTING_DEFAULT_SINGBOX_TEMPLATE, norm.as_deref(), author)?;
        }
        if let Some(opt) = dae {
            let norm = normalize_default_template(TemplateClient::Dae, opt);
            self.set_setting(SETTING_DEFAULT_DAE_TEMPLATE, norm.as_deref(), author)?;
        }
        self.get_default_templates()
    }

    pub fn get_admin_password_hash(&self) -> Result<Option<String>> {
        self.get_setting(SETTING_ADMIN_PASSWORD_HASH)
    }

    pub fn set_admin_password_hash(&self, hash: &str, author: &str) -> Result<()> {
        self.set_setting(SETTING_ADMIN_PASSWORD_HASH, Some(hash), author)
    }

    pub fn list_history(&self, space: &str, path: &str, limit: usize) -> Result<Vec<FileVersion>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT version, deleted, updated_at, updated_by FROM file_versions
             WHERE space = ?1 AND path = ?2 ORDER BY version DESC LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![space, path, limit as i64], |r| {
            let deleted: i64 = r.get(1)?;
            Ok(FileVersion {
                version: r.get(0)?,
                deleted: deleted != 0,
                updated_at: r.get(2)?,
                updated_by: r.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_file_version(&self, space: &str, path: &str, version: i64) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let content: Option<Option<String>> = conn
            .query_row(
                "SELECT content FROM file_versions WHERE space = ?1 AND path = ?2 AND version = ?3",
                params![space, path, version],
                |r| r.get(0),
            )
            .optional()?;
        Ok(content.flatten())
    }

    // -----------------------------------------------------------------------
    // Proxy nodes (schema: proxy_nodes(id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by))
    // -----------------------------------------------------------------------

    fn decode_node_row(&self, row: NodeRow) -> Result<StoredNode> {
        let (id, name, kind, tags_json, enabled, config_enc, updated_at, updated_by) = row;
        let plain = decrypt(&self.enc_key, &config_enc)
            .with_context(|| format!("decrypting node \"{name}\" ({id})"))?;
        let node: ProxyNode = serde_json::from_str(&plain)
            .with_context(|| format!("parsing decrypted node \"{name}\" ({id})"))?;
        let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
        Ok(StoredNode {
            id,
            name,
            kind,
            tags,
            enabled: enabled != 0,
            node,
            updated_at,
            updated_by,
        })
    }

    pub fn list_nodes(&self, enabled_only: bool) -> Result<Vec<StoredNode>> {
        let conn = self.conn.lock().unwrap();
        let sql = if enabled_only {
            "SELECT id, name, type, tags, enabled, config_enc, updated_at, updated_by
             FROM proxy_nodes WHERE enabled = 1 ORDER BY name"
        } else {
            "SELECT id, name, type, tags, enabled, config_enc, updated_at, updated_by
             FROM proxy_nodes ORDER BY name"
        };
        let mut stmt = conn.prepare(sql)?;
        let raw_rows: Vec<NodeRow> = stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        drop(conn);

        let mut out = Vec::with_capacity(raw_rows.len());
        for row in raw_rows {
            out.push(self.decode_node_row(row)?);
        }
        Ok(out)
    }

    pub fn get_node(&self, id: &str) -> Result<Option<StoredNode>> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<NodeRow> = conn
            .query_row(
                "SELECT id, name, type, tags, enabled, config_enc, updated_at, updated_by
                 FROM proxy_nodes WHERE id = ?1",
                params![id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )
            .optional()?;
        drop(conn);
        match raw {
            Some(row) => Ok(Some(self.decode_node_row(row)?)),
            None => Ok(None),
        }
    }

    pub fn create_node(&self, node: ProxyNode, tags: &[String], enabled: bool, author: &str) -> Result<StoredNode> {
        node.validate()?;
        let id = random_token(8);
        let now = now_iso();
        let norm_tags = normalize_tags(tags);
        let enc = encrypt(&self.enc_key, &serde_json::to_string(&node)?)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO proxy_nodes (id, name, type, server, port, tags, enabled, config_enc, updated_at, updated_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                id,
                node.name(),
                node.kind(),
                node.server(),
                node.port() as i64,
                serde_json::to_string(&norm_tags)?,
                if enabled { 1 } else { 0 },
                enc,
                now,
                author
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                anyhow!("node \"{}\" already exists", node.name())
            } else {
                anyhow!(e)
            }
        })?;
        Ok(StoredNode {
            id,
            name: node.name().to_string(),
            kind: node.kind().to_string(),
            tags: norm_tags,
            enabled,
            node,
            updated_at: now,
            updated_by: author.to_string(),
        })
    }

    pub fn update_node(
        &self,
        id: &str,
        node: ProxyNode,
        tags: Option<&[String]>,
        enabled: Option<bool>,
        author: &str,
    ) -> Result<Option<StoredNode>> {
        let Some(cur) = self.get_node(id)? else {
            return Ok(None);
        };
        node.validate()?;
        let next_tags = tags.map(normalize_tags).unwrap_or(cur.tags);
        let next_enabled = enabled.unwrap_or(cur.enabled);
        let now = now_iso();
        let enc = encrypt(&self.enc_key, &serde_json::to_string(&node)?)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE proxy_nodes SET name = ?1, type = ?2, server = ?3, port = ?4, tags = ?5, enabled = ?6,
             config_enc = ?7, updated_at = ?8, updated_by = ?9 WHERE id = ?10",
            params![
                node.name(),
                node.kind(),
                node.server(),
                node.port() as i64,
                serde_json::to_string(&next_tags)?,
                if next_enabled { 1 } else { 0 },
                enc,
                now,
                author,
                id
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                anyhow!("node \"{}\" already exists", node.name())
            } else {
                anyhow!(e)
            }
        })?;
        Ok(Some(StoredNode {
            id: id.to_string(),
            name: node.name().to_string(),
            kind: node.kind().to_string(),
            tags: next_tags,
            enabled: next_enabled,
            node,
            updated_at: now,
            updated_by: author.to_string(),
        }))
    }

    pub fn patch_node(
        &self,
        id: &str,
        enabled: Option<bool>,
        tags: Option<&[String]>,
        author: &str,
    ) -> Result<Option<StoredNode>> {
        let Some(cur) = self.get_node(id)? else {
            return Ok(None);
        };
        let next_tags = tags.map(normalize_tags).unwrap_or(cur.tags);
        let next_enabled = enabled.unwrap_or(cur.enabled);
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE proxy_nodes SET enabled = ?1, tags = ?2, updated_at = ?3, updated_by = ?4 WHERE id = ?5",
            params![
                if next_enabled { 1 } else { 0 },
                serde_json::to_string(&next_tags)?,
                now,
                author,
                id
            ],
        )?;
        Ok(Some(StoredNode {
            id: cur.id,
            name: cur.name,
            kind: cur.kind,
            tags: next_tags,
            enabled: next_enabled,
            node: cur.node,
            updated_at: now,
            updated_by: author.to_string(),
        }))
    }

    pub fn delete_node(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute("DELETE FROM proxy_nodes WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    // -----------------------------------------------------------------------
    // Proxy subscriptions (schema: proxy_subscriptions(name, rules, nodes_json, token_hash, token_enc, version, updated_at, updated_by, routing_yaml))
    // -----------------------------------------------------------------------

    fn decrypt_token_opt(&self, token_enc: &str) -> Option<String> {
        decrypt(&self.enc_key, token_enc).ok()
    }

    fn parse_sub_row(&self, row: SubRow) -> StoredSubscription {
        let (
            name,
            version,
            rules,
            routing_yaml,
            nodes_json,
            clients_json,
            mihomo_template,
            singbox_template,
            dae_template,
            token_enc,
            token_hash,
            updated_at,
            updated_by,
        ) = row;
        let nodes = nodes_json.and_then(|j| serde_json::from_str::<NodeSelection>(&j).ok());
        let clients = clients_json
            .and_then(|j| serde_json::from_str::<Vec<String>>(&j).ok())
            .and_then(|list| normalize_subscription_clients(Some(&list)).ok())
            .unwrap_or_else(default_subscription_clients);
        let token = self.decrypt_token_opt(&token_enc);
        let token_prefix = token
            .as_deref()
            .unwrap_or(&token_hash)
            .chars()
            .take(8)
            .collect();
        StoredSubscription {
            name,
            version,
            rules,
            routing_yaml: routing_yaml.filter(|s| !s.trim().is_empty()),
            nodes: nodes.filter(|n| !n.is_empty()),
            clients,
            mihomo_template: normalize_sub_template_override(mihomo_template.as_deref()),
            singbox_template: normalize_sub_template_override(singbox_template.as_deref()),
            dae_template: normalize_sub_template_override(dae_template.as_deref()),
            token_prefix,
            token,
            updated_at,
            updated_by,
        }
    }

    pub fn list_subscriptions(&self) -> Result<Vec<StoredSubscription>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT name, version, rules, routing_yaml, nodes_json, clients_json, mihomo_template, singbox_template,
                    dae_template, token_enc, token_hash, updated_at, updated_by
             FROM proxy_subscriptions ORDER BY name",
        )?;
        let raw: Vec<SubRow> = stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                    r.get(12)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        drop(conn);
        Ok(raw.into_iter().map(|row| self.parse_sub_row(row)).collect())
    }

    pub fn get_subscription(&self, name: &str) -> Result<Option<StoredSubscription>> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<SubRow> = conn
            .query_row(
                "SELECT name, version, rules, routing_yaml, nodes_json, clients_json, mihomo_template, singbox_template,
                        dae_template, token_enc, token_hash, updated_at, updated_by
                 FROM proxy_subscriptions WHERE name = ?1",
                params![name],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                        r.get(9)?,
                        r.get(10)?,
                        r.get(11)?,
                        r.get(12)?,
                    ))
                },
            )
            .optional()?;
        drop(conn);
        Ok(raw.map(|row| self.parse_sub_row(row)))
    }

    pub fn find_subscription_by_token(&self, token: &str) -> Result<Option<StoredSubscription>> {
        let hash = sha256_hex(token);
        let conn = self.conn.lock().unwrap();
        let raw: Option<SubRow> = conn
            .query_row(
                "SELECT name, version, rules, routing_yaml, nodes_json, clients_json, mihomo_template, singbox_template,
                        dae_template, token_enc, token_hash, updated_at, updated_by
                 FROM proxy_subscriptions WHERE token_hash = ?1",
                params![hash],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                        r.get(9)?,
                        r.get(10)?,
                        r.get(11)?,
                        r.get(12)?,
                    ))
                },
            )
            .optional()?;
        drop(conn);
        Ok(raw.map(|row| self.parse_sub_row(row)))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_subscription(
        &self,
        name: &str,
        rules: &str,
        routing_yaml: Option<&str>,
        nodes: Option<&NodeSelection>,
        clients: Option<&[String]>,
        mihomo_template: Option<&str>,
        singbox_template: Option<&str>,
        dae_template: Option<&str>,
        author: &str,
    ) -> Result<(StoredSubscription, String)> {
        if !is_valid_sub_name(name) {
            bail!("invalid subscription name");
        }
        let rules_name = if rules.is_empty() { "default" } else { rules };
        if !is_valid_rules_name(rules_name) {
            bail!("invalid rules name");
        }
        let norm_clients = normalize_subscription_clients(clients)?;
        let clients_json = serde_json::to_string(&norm_clients)?;
        let token = random_token(24);
        let token_hash = sha256_hex(&token);
        let token_enc = encrypt(&self.enc_key, &token)?;
        let token_prefix: String = token.chars().take(8).collect();
        let now = now_iso();
        let nodes_json = nodes
            .filter(|n| !n.is_empty())
            .map(serde_json::to_string)
            .transpose()?;
        let r_yaml = routing_yaml.filter(|s| !s.trim().is_empty());
        let m_tpl = normalize_sub_template_override(mihomo_template);
        let s_tpl = normalize_sub_template_override(singbox_template);
        let d_tpl = normalize_sub_template_override(dae_template);
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO proxy_subscriptions
               (name, rules, routing_yaml, nodes_json, clients_json, mihomo_template, singbox_template,
                dae_template, token_hash, token_enc, version, updated_at, updated_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, ?12)",
            params![
                name,
                rules_name,
                r_yaml,
                nodes_json,
                clients_json,
                m_tpl,
                s_tpl,
                d_tpl,
                token_hash,
                token_enc,
                now,
                author
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") || e.to_string().contains("PRIMARY KEY") {
                anyhow!("subscription \"{name}\" already exists")
            } else {
                anyhow!(e)
            }
        })?;
        Ok((
            StoredSubscription {
                name: name.to_string(),
                version: 1,
                rules: rules_name.to_string(),
                routing_yaml: r_yaml.map(String::from),
                nodes: nodes.filter(|n| !n.is_empty()).cloned(),
                clients: norm_clients,
                mihomo_template: m_tpl,
                singbox_template: s_tpl,
                dae_template: d_tpl,
                token_prefix,
                token: Some(token.clone()),
                updated_at: now,
                updated_by: author.to_string(),
            },
            token,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_subscription(
        &self,
        name: &str,
        rules: Option<&str>,
        routing_yaml: Option<Option<&str>>,
        nodes: Option<Option<&NodeSelection>>,
        mihomo_template: Option<Option<&str>>,
        singbox_template: Option<Option<&str>>,
        dae_template: Option<Option<&str>>,
        author: &str,
    ) -> Result<Option<StoredSubscription>> {
        let Some(cur) = self.get_subscription(name)? else {
            return Ok(None);
        };
        let next_rules = match rules {
            Some(r) => {
                if !is_valid_rules_name(r) {
                    bail!("invalid rules name");
                }
                r.to_string()
            }
            None => cur.rules,
        };
        let next_routing = match routing_yaml {
            Some(opt) => opt.filter(|s| !s.trim().is_empty()).map(String::from),
            None => cur.routing_yaml,
        };
        let next_nodes = match nodes {
            Some(opt) => opt.filter(|n| !n.is_empty()).cloned(),
            None => cur.nodes,
        };
        let next_mihomo_tpl = match mihomo_template {
            Some(opt) => normalize_sub_template_override(opt),
            None => cur.mihomo_template,
        };
        let next_singbox_tpl = match singbox_template {
            Some(opt) => normalize_sub_template_override(opt),
            None => cur.singbox_template,
        };
        let next_dae_tpl = match dae_template {
            Some(opt) => normalize_sub_template_override(opt),
            None => cur.dae_template,
        };
        let nodes_json = next_nodes
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let now = now_iso();
        let next_ver = cur.version + 1;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE proxy_subscriptions
             SET rules = ?1, routing_yaml = ?2, nodes_json = ?3,
                 mihomo_template = ?4, singbox_template = ?5, dae_template = ?6,
                 version = ?7, updated_at = ?8, updated_by = ?9
             WHERE name = ?10",
            params![
                next_rules,
                next_routing,
                nodes_json,
                next_mihomo_tpl,
                next_singbox_tpl,
                next_dae_tpl,
                next_ver,
                now,
                author,
                name
            ],
        )?;
        Ok(Some(StoredSubscription {
            name: cur.name,
            version: next_ver,
            rules: next_rules,
            routing_yaml: next_routing,
            nodes: next_nodes,
            clients: cur.clients,
            mihomo_template: next_mihomo_tpl,
            singbox_template: next_singbox_tpl,
            dae_template: next_dae_tpl,
            token_prefix: cur.token_prefix,
            token: cur.token,
            updated_at: now,
            updated_by: author.to_string(),
        }))
    }

    pub fn rotate_subscription_token(&self, name: &str, author: &str) -> Result<Option<(StoredSubscription, String)>> {
        if self.get_subscription(name)?.is_none() {
            return Ok(None);
        }
        let token = random_token(24);
        let token_hash = sha256_hex(&token);
        let token_enc = encrypt(&self.enc_key, &token)?;
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE proxy_subscriptions SET token_hash = ?1, token_enc = ?2,
             version = version + 1, updated_at = ?3, updated_by = ?4 WHERE name = ?5",
            params![token_hash, token_enc, now, author, name],
        )?;
        drop(conn);
        let sub = self.get_subscription(name)?.unwrap();
        Ok(Some((sub, token)))
    }

    pub fn delete_subscription(&self, name: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute("DELETE FROM proxy_subscriptions WHERE name = ?1", params![name])?;
        Ok(changed > 0)
    }

    // -------------------------------------------------------------------------
    // Remote Subscriptions
    // -------------------------------------------------------------------------

    fn decode_remote_sub_row(&self, r: &rusqlite::Row<'_>) -> Result<StoredRemoteSub> {
        let id: String = r.get(0)?;
        let name: String = r.get(1)?;
        let url_enc: String = r.get(2)?;
        let tags_raw: String = r.get(3)?;
        let enabled: i64 = r.get(4)?;
        let refresh_interval_secs: i64 = r.get(5)?;
        let user_agent: Option<String> = r.get(6)?;
        let filter_invalid: i64 = r.get(7)?;
        let include_pattern: Option<String> = r.get(8)?;
        let exclude_pattern: Option<String> = r.get(9)?;
        let rename_prefix: Option<String> = r.get(10)?;
        let rename_pattern: Option<String> = r.get(11)?;
        let rename_replacement: Option<String> = r.get(12)?;
        let nodes_enc: String = r.get(13)?;
        let node_count: i64 = r.get(14)?;
        let userinfo: Option<String> = r.get(15)?;
        let profile_update_interval: Option<i64> = r.get(16)?;
        let last_fetched_at: Option<String> = r.get(17)?;
        let last_error: Option<String> = r.get(18)?;
        let updated_at: String = r.get(19)?;
        let updated_by: String = r.get(20)?;

        let url = decrypt(&self.enc_key, &url_enc)?;
        let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
        let nodes: Vec<ProxyNode> = if nodes_enc.is_empty() {
            Vec::new()
        } else {
            let plain = decrypt(&self.enc_key, &nodes_enc)?;
            serde_json::from_str(&plain).unwrap_or_default()
        };

        Ok(StoredRemoteSub {
            id,
            name,
            url,
            tags,
            enabled: enabled != 0,
            refresh_interval_secs,
            user_agent,
            filter_invalid: filter_invalid != 0,
            include_pattern,
            exclude_pattern,
            rename_prefix,
            rename_pattern,
            rename_replacement,
            node_count: node_count.max(0) as usize,
            nodes,
            userinfo,
            profile_update_interval: profile_update_interval
                .and_then(|v| u32::try_from(v).ok()),
            last_fetched_at,
            last_error,
            updated_at,
            updated_by,
        })
    }

    pub fn list_remote_subs(&self, enabled_only: bool) -> Result<Vec<StoredRemoteSub>> {
        let conn = self.conn.lock().unwrap();
        let sql = if enabled_only {
            "SELECT id, name, url_enc, tags, enabled, refresh_interval_secs, user_agent,
                    filter_invalid, include_pattern, exclude_pattern, rename_prefix,
                    rename_pattern, rename_replacement, nodes_enc, node_count, userinfo,
                    profile_update_interval, last_fetched_at, last_error, updated_at, updated_by
             FROM remote_subscriptions WHERE enabled = 1 ORDER BY name"
        } else {
            "SELECT id, name, url_enc, tags, enabled, refresh_interval_secs, user_agent,
                    filter_invalid, include_pattern, exclude_pattern, rename_prefix,
                    rename_pattern, rename_replacement, nodes_enc, node_count, userinfo,
                    profile_update_interval, last_fetched_at, last_error, updated_at, updated_by
             FROM remote_subscriptions ORDER BY name"
        };
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            out.push(self.decode_remote_sub_row(r)?);
        }
        Ok(out)
    }

    pub fn get_remote_sub(&self, id: &str) -> Result<Option<StoredRemoteSub>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, url_enc, tags, enabled, refresh_interval_secs, user_agent,
                    filter_invalid, include_pattern, exclude_pattern, rename_prefix,
                    rename_pattern, rename_replacement, nodes_enc, node_count, userinfo,
                    profile_update_interval, last_fetched_at, last_error, updated_at, updated_by
             FROM remote_subscriptions WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        if let Some(r) = rows.next()? {
            Ok(Some(self.decode_remote_sub_row(r)?))
        } else {
            Ok(None)
        }
    }

    pub fn create_remote_sub(
        &self,
        input: RemoteSubCreateInput,
        author: &str,
    ) -> Result<StoredRemoteSub> {
        let name = input.name.trim().to_string();
        if !is_valid_sub_name(&name) {
            bail!("invalid remote subscription name");
        }
        let id = random_token(8);
        let now = now_iso();
        let norm_tags = normalize_tags(&input.tags);
        let url_enc = encrypt(&self.enc_key, &input.url)?;
        let refresh = input.refresh_interval_secs.clamp(0, 86400 * 30);
        let clean_opt = |o: Option<String>| o.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let user_agent = clean_opt(input.user_agent);
        let include_pattern = clean_opt(input.include_pattern);
        let exclude_pattern = clean_opt(input.exclude_pattern);
        let rename_prefix = input.rename_prefix.filter(|s| !s.is_empty());
        let rename_pattern = clean_opt(input.rename_pattern);
        let rename_replacement = input.rename_replacement.filter(|s| !s.is_empty());

        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO remote_subscriptions (
                id, name, url_enc, tags, enabled, refresh_interval_secs, user_agent,
                filter_invalid, include_pattern, exclude_pattern, rename_prefix,
                rename_pattern, rename_replacement, nodes_enc, node_count,
                updated_at, updated_by
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, '', 0, ?14, ?15)",
            params![
                id,
                name,
                url_enc,
                serde_json::to_string(&norm_tags)?,
                if input.enabled { 1 } else { 0 },
                refresh,
                user_agent,
                if input.filter_invalid { 1 } else { 0 },
                include_pattern,
                exclude_pattern,
                rename_prefix,
                rename_pattern,
                rename_replacement,
                now,
                author,
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                anyhow!("remote subscription \"{name}\" already exists")
            } else {
                e.into()
            }
        })?;
        drop(conn);
        self.get_remote_sub(&id)?
            .ok_or_else(|| anyhow!("failed to read created remote subscription"))
    }

    pub fn update_remote_sub(
        &self,
        id: &str,
        patch: RemoteSubPatchInput,
        author: &str,
    ) -> Result<Option<StoredRemoteSub>> {
        let Some(cur) = self.get_remote_sub(id)? else {
            return Ok(None);
        };
        let next_name = match patch.name {
            Some(n) => {
                let t = n.trim().to_string();
                if !is_valid_sub_name(&t) {
                    bail!("invalid remote subscription name");
                }
                t
            }
            None => cur.name,
        };
        let next_url = patch.url.unwrap_or(cur.url);
        let next_tags = patch
            .tags
            .map(|t| normalize_tags(&t))
            .unwrap_or(cur.tags);
        let next_enabled = patch.enabled.unwrap_or(cur.enabled);
        let next_refresh = patch
            .refresh_interval_secs
            .unwrap_or(cur.refresh_interval_secs)
            .clamp(0, 86400 * 30);
        let clean_opt = |o: Option<String>| o.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let next_ua = match patch.user_agent {
            Some(v) => clean_opt(v),
            None => cur.user_agent,
        };
        let next_filter_invalid = patch.filter_invalid.unwrap_or(cur.filter_invalid);
        let next_inc = match patch.include_pattern {
            Some(v) => clean_opt(v),
            None => cur.include_pattern,
        };
        let next_exc = match patch.exclude_pattern {
            Some(v) => clean_opt(v),
            None => cur.exclude_pattern,
        };
        let next_prefix = match patch.rename_prefix {
            Some(v) => v.filter(|s| !s.is_empty()),
            None => cur.rename_prefix,
        };
        let next_ren_pat = match patch.rename_pattern {
            Some(v) => clean_opt(v),
            None => cur.rename_pattern,
        };
        let next_ren_rep = match patch.rename_replacement {
            Some(v) => v.filter(|s| !s.is_empty()),
            None => cur.rename_replacement,
        };

        let url_enc = encrypt(&self.enc_key, &next_url)?;
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE remote_subscriptions
             SET name = ?1, url_enc = ?2, tags = ?3, enabled = ?4,
                 refresh_interval_secs = ?5, user_agent = ?6, filter_invalid = ?7,
                 include_pattern = ?8, exclude_pattern = ?9, rename_prefix = ?10,
                 rename_pattern = ?11, rename_replacement = ?12,
                 updated_at = ?13, updated_by = ?14
             WHERE id = ?15",
            params![
                next_name,
                url_enc,
                serde_json::to_string(&next_tags)?,
                if next_enabled { 1 } else { 0 },
                next_refresh,
                next_ua,
                if next_filter_invalid { 1 } else { 0 },
                next_inc,
                next_exc,
                next_prefix,
                next_ren_pat,
                next_ren_rep,
                now,
                author,
                id,
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                anyhow!("remote subscription \"{next_name}\" already exists")
            } else {
                e.into()
            }
        })?;
        drop(conn);
        self.get_remote_sub(id)
    }

    pub fn update_remote_sub_fetch_result(
        &self,
        id: &str,
        nodes: &[ProxyNode],
        userinfo: Option<&str>,
        profile_update_interval: Option<u32>,
    ) -> Result<Option<StoredRemoteSub>> {
        let now = now_iso();
        let nodes_enc = if nodes.is_empty() {
            String::new()
        } else {
            encrypt(&self.enc_key, &serde_json::to_string(nodes)?)?
        };
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE remote_subscriptions
             SET nodes_enc = ?1, node_count = ?2, userinfo = ?3,
                 profile_update_interval = ?4, last_fetched_at = ?5, last_error = NULL
             WHERE id = ?6",
            params![
                nodes_enc,
                nodes.len() as i64,
                userinfo,
                profile_update_interval.map(|v| v as i64),
                now,
                id,
            ],
        )?;
        drop(conn);
        if changed == 0 {
            return Ok(None);
        }
        self.get_remote_sub(id)
    }

    pub fn record_remote_sub_fetch_error(&self, id: &str, err_msg: &str) -> Result<()> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE remote_subscriptions
             SET last_fetched_at = ?1, last_error = ?2
             WHERE id = ?3",
            params![now, err_msg, id],
        )?;
        Ok(())
    }

    pub fn delete_remote_sub(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute("DELETE FROM remote_subscriptions WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    /// Return the merged effective node pool: enabled local manual nodes first,
    /// followed by cached nodes from all enabled remote subscriptions.
    /// Duplicate node names across sources are disambiguated so renderers never
    /// emit conflicting proxy names.
    pub fn list_effective_nodes(&self) -> Result<(Vec<EffectiveNode>, HashMap<String, StoredRemoteSub>)> {
        let local = self.list_nodes(true)?;
        let remotes = self.list_remote_subs(true)?;
        let mut seen: HashSet<String> = HashSet::new();
        let mut out: Vec<EffectiveNode> = Vec::with_capacity(local.len());

        for n in local {
            seen.insert(n.name.clone());
            out.push(EffectiveNode {
                node: n.node,
                tags: n.tags,
                remote_sub_id: None,
            });
        }

        let mut remote_map = HashMap::new();
        for remote in remotes {
            let rid = remote.id.clone();
            let mut base_tags = remote.tags.clone();
            let source_tag = format!("remote:{}", remote.name);
            if !base_tags.iter().any(|t| t == &source_tag) {
                base_tags.push(source_tag);
            }
            for mut node in remote.nodes.clone() {
                let orig = node.name().to_string();
                let mut candidate = orig.clone();
                let mut suffix = 2usize;
                while seen.contains(&candidate) {
                    candidate = format!("{orig} ({} #{suffix})", remote.name);
                    suffix += 1;
                }
                if candidate != orig {
                    node.set_name(candidate.clone());
                }
                seen.insert(candidate);
                out.push(EffectiveNode {
                    node,
                    tags: base_tags.clone(),
                    remote_sub_id: Some(rid.clone()),
                });
            }
            remote_map.insert(rid, remote);
        }

        Ok((out, remote_map))
    }

    // -----------------------------------------------------------------------
    // Dotfiles tokens (schema: dotfiles_tokens(name, system, token_hash, token_enc, updated_at, updated_by))
    // -----------------------------------------------------------------------

    pub fn list_dotfiles_tokens(&self) -> Result<Vec<DotfilesTokenRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT name, system, token_enc, token_hash, updated_at, updated_by FROM dotfiles_tokens ORDER BY name",
        )?;
        let raw: Vec<(String, String, String, String, String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        drop(conn);
        Ok(raw
            .into_iter()
            .map(|(name, system, token_enc, token_hash, updated_at, updated_by)| {
                let token = self.decrypt_token_opt(&token_enc);
                let token_prefix = token
                    .as_deref()
                    .unwrap_or(&token_hash)
                    .chars()
                    .take(8)
                    .collect();
                DotfilesTokenRow {
                    name,
                    system,
                    token_prefix,
                    token,
                    updated_at,
                    updated_by,
                }
            })
            .collect())
    }

    pub fn create_dotfiles_token(&self, name: &str, system: &str, author: &str) -> Result<(DotfilesTokenRow, String)> {
        let trimmed = name.trim();
        if trimmed.is_empty() || trimmed.len() > 64 || !trimmed.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
            bail!("name: use letters, digits, ., _, - (1..64 chars)");
        }
        let sys = system.trim();
        if sys.is_empty() || sys.len() > 32 || !sys.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
            bail!("system: use letters, digits, ., _, - (1..32 chars)");
        }
        let token = random_token(24);
        let hash = sha256_hex(&token);
        let token_enc = encrypt(&self.enc_key, &token)?;
        let prefix: String = token.chars().take(8).collect();
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO dotfiles_tokens (name, system, token_hash, token_enc, updated_at, updated_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![trimmed, sys, hash, token_enc, now, author],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") || e.to_string().contains("PRIMARY KEY") {
                anyhow!("token \"{trimmed}\" already exists")
            } else {
                anyhow!(e)
            }
        })?;
        Ok((
            DotfilesTokenRow {
                name: trimmed.to_string(),
                system: sys.to_string(),
                token_prefix: prefix,
                token: Some(token.clone()),
                updated_at: now,
                updated_by: author.to_string(),
            },
            token,
        ))
    }

    pub fn rotate_dotfiles_token(&self, name: &str, author: &str) -> Result<Option<(DotfilesTokenRow, String)>> {
        let token = random_token(24);
        let hash = sha256_hex(&token);
        let token_enc = encrypt(&self.enc_key, &token)?;
        let prefix: String = token.chars().take(8).collect();
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE dotfiles_tokens SET token_hash = ?1, token_enc = ?2, updated_at = ?3, updated_by = ?4 WHERE name = ?5",
            params![hash, token_enc, now, author, name],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let system: String = conn
            .query_row("SELECT system FROM dotfiles_tokens WHERE name = ?1", params![name], |r| r.get(0))
            .unwrap_or_else(|_| "linux".to_string());
        Ok(Some((
            DotfilesTokenRow {
                name: name.to_string(),
                system,
                token_prefix: prefix,
                token: Some(token.clone()),
                updated_at: now,
                updated_by: author.to_string(),
            },
            token,
        )))
    }

    pub fn delete_dotfiles_token(&self, name: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute("DELETE FROM dotfiles_tokens WHERE name = ?1", params![name])?;
        Ok(changed > 0)
    }

    /// Returns the token's `system` (e.g. "linux", "macos", "windows") if valid.
    pub fn verify_dotfiles_token(&self, token: &str) -> Result<Option<String>> {
        let hash = sha256_hex(token);
        let conn = self.conn.lock().unwrap();
        let system: Option<String> = conn
            .query_row(
                "SELECT system FROM dotfiles_tokens WHERE token_hash = ?1",
                params![hash],
                |r| r.get(0),
            )
            .optional()?;
        Ok(system)
    }

    /// Seed an empty space from a local directory (e.g. `defaults/`). No-op if any file exists.
    pub fn seed_from_dir(&self, space: &str, dir: &std::path::Path) -> Result<usize> {
        if !dir.is_dir() {
            return Ok(0);
        }
        if !self.list_files(space, None)?.is_empty() {
            return Ok(0);
        }
        let mut files = Vec::new();
        fn walk(root: &std::path::Path, cur: &std::path::Path, out: &mut Vec<(String, String)>) -> Result<()> {
            let mut entries: Vec<_> = std::fs::read_dir(cur)?.collect::<std::io::Result<Vec<_>>>()?;
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let path = entry.path();
                if path.is_dir() {
                    walk(root, &path, out)?;
                } else if path.is_file() {
                    let rel = path
                        .strip_prefix(root)?
                        .to_string_lossy()
                        .replace('\\', "/");
                    let content = std::fs::read_to_string(&path)?;
                    out.push((rel, content));
                }
            }
            Ok(())
        }
        walk(dir, dir, &mut files)?;
        let mut count = 0usize;
        for (rel, content) in &files {
            // Built-in base templates are served read-only from `templates/base/*` rather than
            // seeded as mutable `base/*` files.
            if rel == LEGACY_MIHOMO_BASE_PATH || rel == LEGACY_SINGBOX_BASE_PATH {
                continue;
            }
            self.put_file(space, rel, content, "seed", Some("initial seed from defaults/"))?;
            count += 1;
        }
        Ok(count)
    }

    /// One-time migration for existing databases that stored customized `base/mihomo.yaml` or
    /// `base/singbox.json`. Customized copies are promoted into `templates/` and set as the
    /// global default; unmodified copies are cleaned up so built-in read-only templates take over.
    pub fn migrate_legacy_base_templates(&self, sub_space: &str) -> Result<usize> {
        if self.get_setting(SETTING_LEGACY_BASE_MIGRATED)?.is_some() {
            return Ok(0);
        }
        let mut migrated = 0usize;
        let specs = [
            (
                TemplateClient::Mihomo,
                LEGACY_MIHOMO_BASE_PATH,
                SETTING_DEFAULT_MIHOMO_TEMPLATE,
                "templates/custom-mihomo",
                ".yaml",
            ),
            (
                TemplateClient::Singbox,
                LEGACY_SINGBOX_BASE_PATH,
                SETTING_DEFAULT_SINGBOX_TEMPLATE,
                "templates/custom-singbox",
                ".json",
            ),
        ];

        for (client, legacy_path, setting_key, target_stem, ext) in specs {
            if let Some(file) = self.get_file(sub_space, legacy_path)? {
                if !template_matches_builtin(client, &file.content) {
                    let mut target = format!("{target_stem}{ext}");
                    let mut n = 2usize;
                    while self.get_file(sub_space, &target)?.is_some() {
                        target = format!("{target_stem}-{n}{ext}");
                        n += 1;
                    }
                    self.put_file(
                        sub_space,
                        &target,
                        &file.content,
                        "migration",
                        Some("migrated customized legacy base template"),
                    )?;
                    if self.get_setting(setting_key)?.is_none() {
                        self.set_setting(setting_key, Some(&target), "migration")?;
                    }
                    migrated += 1;
                }
                self.delete_file(
                    sub_space,
                    legacy_path,
                    "migration",
                    Some("replaced by read-only templates/base/"),
                )?;
            }
        }
        self.set_setting(SETTING_LEGACY_BASE_MIGRATED, Some("1"), "migration")?;
        Ok(migrated)
    }

    pub fn count_nodes_and_subs(&self) -> Result<HashMap<&'static str, usize>> {
        let conn = self.conn.lock().unwrap();
        let nodes: i64 = conn.query_row("SELECT COUNT(*) FROM proxy_nodes", [], |r| r.get(0))?;
        let subs: i64 = conn.query_row("SELECT COUNT(*) FROM proxy_subscriptions", [], |r| r.get(0))?;
        let mut m = HashMap::new();
        m.insert("nodes", nodes as usize);
        m.insert("subscriptions", subs as usize);
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_nodes_subs_and_dotfiles_roundtrip() {
        let db = Db::open_in_memory("test-key-0123456789".into()).unwrap();
        db.put_file("sub", "rules/default.yaml", "final: Proxy\n", "admin", Some("init"))
            .unwrap();
        let f = db.get_file("sub", "rules/default.yaml").unwrap().unwrap();
        assert_eq!(f.content, "final: Proxy\n");
        assert_eq!(db.list_history("sub", "rules/default.yaml", 10).unwrap().len(), 1);

        let node = ProxyNode::Ss {
            name: "HK-01".into(),
            server: "hk.example.com".into(),
            port: 8388,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "secret".into(),
        };
        let created = db.create_node(node, &["hk".into()], true, "admin").unwrap();
        let fetched = db.get_node(&created.id).unwrap().unwrap();
        assert_eq!(fetched.name, "HK-01");
        assert_eq!(fetched.tags, vec!["hk"]);

        let (sub, tok) = db
            .create_subscription("main", "default", None, None, None, None, None, None, "admin")
            .unwrap();
        assert_eq!(sub.name, "main");
        assert!(db.find_subscription_by_token(&tok).unwrap().is_some());

        let (dt, dtok) = db.create_dotfiles_token("macbook", "macos", "admin").unwrap();
        assert_eq!(dt.name, "macbook");
        assert_eq!(dt.system, "macos");
        assert_eq!(db.verify_dotfiles_token(&dtok).unwrap().as_deref(), Some("macos"));
    }

    #[test]
    fn legacy_base_migration_promotes_customized_and_cleans_unmodified() {
        let db = Db::open_in_memory("test-key-0123456789".into()).unwrap();
        // Unmodified mihomo base + customized singbox base
        db.put_file(
            "proxy",
            LEGACY_MIHOMO_BASE_PATH,
            TemplateClient::Mihomo.builtin_content(),
            "seed",
            None,
        )
        .unwrap();
        db.put_file(
            "proxy",
            LEGACY_SINGBOX_BASE_PATH,
            r#"{"log":{"level":"debug"}}"#,
            "admin",
            None,
        )
        .unwrap();

        let migrated = db.migrate_legacy_base_templates("proxy").unwrap();
        assert_eq!(migrated, 1);
        assert!(db.get_file("proxy", LEGACY_MIHOMO_BASE_PATH).unwrap().is_none());
        assert!(db.get_file("proxy", LEGACY_SINGBOX_BASE_PATH).unwrap().is_none());
        let custom_sb = db
            .get_file("proxy", "templates/custom-singbox.json")
            .unwrap()
            .expect("customized singbox base should be promoted");
        assert!(custom_sb.content.contains("\"debug\""));

        let defaults = db.get_default_templates().unwrap();
        assert_eq!(defaults.mihomo, None);
        assert_eq!(
            defaults.singbox.as_deref(),
            Some("templates/custom-singbox.json")
        );

        // Idempotent second run
        assert_eq!(db.migrate_legacy_base_templates("proxy").unwrap(), 0);
    }

    #[test]
    fn rename_files_batch_updates_template_references_atomically() {
        let db = Db::open_in_memory("test-key-0123456789".into()).unwrap();
        db.put_file("proxy", "templates/home/mh.yaml", "mixed-port: 7891\n", "admin", None)
            .unwrap();
        db.put_file("proxy", "templates/home/sb.json", r#"{"log":{"level":"info"}}"#, "admin", None)
            .unwrap();
        db.put_file("proxy", "templates/home/router.dae", "global { log_level: info }\n", "admin", None)
            .unwrap();
        db.set_default_templates(
            Some(Some("templates/home/mh.yaml")),
            None,
            Some(Some("templates/home/router.dae")),
            "admin",
        )
        .unwrap();
        db.create_subscription(
            "laptop",
            "default",
            None,
            None,
            None,
            Some("templates/home/mh.yaml"),
            Some("templates/home/sb.json"),
            Some("templates/home/router.dae"),
            "admin",
        )
        .unwrap();

        let (_, updated) = db
            .rename_files_batch(
                "proxy",
                &[
                    ("templates/home/mh.yaml".into(), "templates/work/mh.yaml".into()),
                    ("templates/home/sb.json".into(), "templates/work/sb.json".into()),
                    ("templates/home/router.dae".into(), "templates/work/router.dae".into()),
                ],
                true,
                "admin",
            )
            .unwrap();
        assert_eq!(updated, 5);
        assert_eq!(
            db.get_default_templates().unwrap().mihomo.as_deref(),
            Some("templates/work/mh.yaml")
        );
        assert_eq!(
            db.get_default_templates().unwrap().dae.as_deref(),
            Some("templates/work/router.dae")
        );
        let sub = db.get_subscription("laptop").unwrap().unwrap();
        assert_eq!(sub.mihomo_template.as_deref(), Some("templates/work/mh.yaml"));
        assert_eq!(sub.singbox_template.as_deref(), Some("templates/work/sb.json"));
        assert_eq!(sub.dae_template.as_deref(), Some("templates/work/router.dae"));
    }
}
