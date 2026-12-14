//! Dotfiles layering (common/ -> os/<os>/ -> hosts/<host>/), sync metadata,
//! dynamic subscription template rendering, manifest, install/sync scripts, and tar export.

use crate::crypto::sha256_hex;
use crate::db::FileEntry;
use crate::schema::is_valid_sub_name;
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SYNC_CONFIG_FILENAME: &str = ".dothub-sync.yaml";

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct FileSyncMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reload: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub manual: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct RawFileSyncMeta {
    #[serde(default)]
    mode: Option<serde_yaml::Value>,
    #[serde(default)]
    validate: Option<String>,
    #[serde(default)]
    reload: Option<String>,
    #[serde(default)]
    manual: Option<bool>,
}

fn parse_raw_file_mode(cfg_path: &str, target: &str, val: &serde_yaml::Value) -> Option<String> {
    match val {
        serde_yaml::Value::String(s) => {
            let trimmed = s.trim();
            if is_valid_file_mode(trimmed) {
                Some(trimmed.to_string())
            } else {
                tracing::warn!("{cfg_path}: ignoring invalid file mode {trimmed:?} for {target}");
                None
            }
        }
        serde_yaml::Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                let s = u.to_string();
                if is_valid_file_mode(&s) {
                    let normalized = if s.len() == 3 { format!("0{s}") } else { s };
                    tracing::warn!(
                        "{cfg_path}: unquoted numeric mode for {target}; interpreted as \"{normalized}\" (quote as \"{normalized}\" to avoid YAML octal ambiguity)"
                    );
                    return Some(normalized);
                }
            }
            tracing::warn!("{cfg_path}: ignoring invalid numeric mode {n} for {target}");
            None
        }
        other => {
            tracing::warn!("{cfg_path}: ignoring unsupported mode value {other:?} for {target}");
            None
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
struct RawDotfilesSyncConfig {
    #[serde(default)]
    files: BTreeMap<String, RawFileSyncMeta>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedDotfile {
    pub target: String,
    pub source: String,
    pub sha256: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reload: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub manual: bool,
}

pub fn is_valid_segment(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub fn is_valid_file_mode(mode: &str) -> bool {
    let m = mode.trim();
    (3..=4).contains(&m.len()) && m.chars().all(|c| matches!(c, '0'..='7'))
}

fn sanitize_single_line_cmd(cmd: &str) -> Option<String> {
    let cleaned = cmd
        .replace(['\t', '\r', '\n'], " ")
        .trim()
        .to_string();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

pub fn is_safe_target(p: &str) -> bool {
    if p.is_empty() || p.starts_with('/') || p.ends_with('/') || p.contains('\\') || p.contains('\0') {
        return false;
    }
    if p == SYNC_CONFIG_FILENAME || p == ".config/dotfiles-sync" || p.starts_with(".config/dotfiles-sync/") {
        return false;
    }
    !p.split('/').any(|s| s.is_empty() || s == "." || s == "..")
}

/// Systems that represent standalone targets (e.g. OpenWrt router `/etc/...` files)
/// and must not inherit desktop `common/` dotfiles.
pub fn is_standalone_system(system: &str) -> bool {
    system.eq_ignore_ascii_case("openwrt")
}

fn layer_prefixes(system: &str) -> Vec<String> {
    let mut prefixes = Vec::new();
    if !is_standalone_system(system) {
        prefixes.push("common/".to_string());
    }
    if is_valid_segment(system) && system != "common" {
        prefixes.push(format!("{system}/"));
        prefixes.push(format!("os/{system}/"));
    }
    prefixes
}

/// Parse and merge layered `.dothub-sync.yaml` metadata for `system`.
pub fn resolve_sync_meta(entries: &[FileEntry], system: &str) -> BTreeMap<String, FileSyncMeta> {
    let mut merged: BTreeMap<String, FileSyncMeta> = BTreeMap::new();
    for prefix in layer_prefixes(system) {
        let cfg_path = format!("{prefix}{SYNC_CONFIG_FILENAME}");
        let Some(entry) = entries.iter().find(|e| e.path == cfg_path) else {
            continue;
        };
        let raw = match serde_yaml::from_str::<RawDotfilesSyncConfig>(&entry.content) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("failed to parse {cfg_path}: {e}");
                continue;
            }
        };
        for (raw_target, meta) in raw.files {
            let target = raw_target.trim_start_matches('/').to_string();
            if !is_safe_target(&target) {
                continue;
            }
            let slot = merged.entry(target.clone()).or_default();
            if let Some(m) = meta
                .mode
                .as_ref()
                .and_then(|v| parse_raw_file_mode(&cfg_path, &target, v))
            {
                slot.mode = Some(m);
            }
            if let Some(v) = meta.validate.as_deref().and_then(sanitize_single_line_cmd) {
                slot.validate = Some(v);
            }
            if let Some(r) = meta.reload.as_deref().and_then(sanitize_single_line_cmd) {
                slot.reload = Some(r);
            }
            if let Some(manual) = meta.manual {
                slot.manual = manual;
            }
        }
    }
    merged
}

/// Resolve layered dotfiles for a token's `system`: `common/` < `<system>/` < `os/<system>/`.
/// Standalone systems such as `openwrt` skip `common/` inheritance so desktop configs never leak onto routers.
pub fn resolve_dotfiles(entries: &[FileEntry], system: &str) -> Vec<ResolvedDotfile> {
    let sync_meta = resolve_sync_meta(entries, system);
    let mut resolved: BTreeMap<String, ResolvedDotfile> = BTreeMap::new();
    for prefix in layer_prefixes(system) {
        for e in entries {
            let Some(target) = e.path.strip_prefix(&prefix) else {
                continue;
            };
            if !is_safe_target(target) {
                continue;
            }
            let meta = sync_meta.get(target).cloned().unwrap_or_default();
            resolved.insert(
                target.to_string(),
                ResolvedDotfile {
                    target: target.to_string(),
                    source: e.path.clone(),
                    sha256: e.sha256.clone(),
                    updated_at: e.updated_at.clone(),
                    mode: meta.mode,
                    validate: meta.validate,
                    reload: meta.reload,
                    manual: meta.manual,
                },
            );
        }
    }
    resolved.into_values().collect()
}

/// Extract a top-level `{ ... }` block (e.g. `node`, `group`, `routing`) from a rendered `.dae` config.
pub fn extract_dae_block(dae: &str, block_name: &str) -> Option<String> {
    let prefix = format!("{block_name} {{");
    let mut out = Vec::new();
    let mut in_block = false;
    let mut outer_depth: i32 = 0;
    let mut block_depth: i32 = 0;
    for line in dae.lines() {
        let trimmed = line.trim();
        let code_part = strip_dae_line_comment(line);
        if !in_block {
            if outer_depth == 0 && (trimmed == prefix || trimmed.starts_with(&prefix)) {
                in_block = true;
                block_depth = 0;
            } else {
                outer_depth = (outer_depth + brace_delta(code_part)).max(0);
                continue;
            }
        }
        out.push(line);
        block_depth += brace_delta(code_part);
        if block_depth <= 0 {
            return Some(out.join("\n"));
        }
    }
    None
}

fn strip_dae_line_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let mut prev_escape = false;
    for (idx, ch) in line.char_indices() {
        if prev_escape {
            prev_escape = false;
            continue;
        }
        match ch {
            '\\' if in_single || in_double => prev_escape = true,
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '#' if !in_single && !in_double => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn brace_delta(line: &str) -> i32 {
    let mut in_single = false;
    let mut in_double = false;
    let mut prev_escape = false;
    let mut delta = 0i32;
    for ch in line.chars() {
        if prev_escape {
            prev_escape = false;
            continue;
        }
        match ch {
            '\\' if in_single || in_double => prev_escape = true,
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '{' if !in_single && !in_double => delta += 1,
            '}' if !in_single && !in_double => delta -= 1,
            _ => {}
        }
    }
    delta
}

/// Extract rule lines inside `routing { ... }`, excluding `fallback:`.
/// When `target_group` is `Some(g)`, only lines ending with `-> <g>` are kept.
pub fn extract_dae_routing_rules(dae: &str, target_group: Option<&str>) -> Option<String> {
    let block = extract_dae_block(dae, "routing")?;
    let lines: Vec<&str> = block.lines().collect();
    if lines.len() < 2 {
        return Some(String::new());
    }
    let suffix = target_group.map(|g| format!("-> {g}"));
    let mut rules = Vec::new();
    for line in &lines[1..lines.len() - 1] {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("fallback:") {
            continue;
        }
        if let Some(ref want) = suffix {
            if !trimmed.ends_with(want.as_str()) {
                continue;
            }
        }
        rules.push(*line);
    }
    Some(rules.join("\n"))
}

/// Render `{{ sub:<name>:<spec> }}` placeholders inside a dotfile.
/// Supported `<spec>` values:
/// - `dae`, `mihomo`, `singbox`: full rendered subscription
/// - `dae.node`, `dae.group`, `dae.routing`: extracted top-level `.dae` block
/// - `dae.routing_rules`: all rule lines inside `routing { ... }` (excluding `fallback:`)
/// - `dae.routing_for:<group>`: rule lines inside `routing { ... }` ending with `-> <group>`
pub fn render_dotfile_template<F>(content: &str, mut render_sub: F) -> Result<String>
where
    F: FnMut(&str, &str) -> Result<String>,
{
    if !content.contains("{{") {
        return Ok(content.to_string());
    }

    let mut cache: BTreeMap<(String, String), String> = BTreeMap::new();
    let mut out = String::with_capacity(content.len());
    let mut rest = content;

    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        };
        let expr = after_open[..end].trim();
        if let Some(sub_expr) = expr.strip_prefix("sub:") {
            let mut parts = sub_expr.splitn(2, ':');
            let sub_name = parts.next().unwrap_or("").trim();
            let spec = parts.next().unwrap_or("").trim();
            if !is_valid_sub_name(sub_name) || spec.is_empty() {
                bail!("invalid dotfile template placeholder \"{{{{ {expr} }}}}\"");
            }
            let (target, sub_part) = match spec {
                "dae" | "mihomo" | "singbox" => (spec, None),
                _ if spec.starts_with("dae.") => ("dae", Some(&spec[4..])),
                _ => bail!("unsupported dotfile template spec \"{spec}\""),
            };
            let key = (sub_name.to_string(), target.to_string());
            let rendered = if let Some(cached) = cache.get(&key) {
                cached.clone()
            } else {
                let text = render_sub(sub_name, target)?;
                cache.insert(key, text.clone());
                text
            };
            let replacement = match sub_part {
                None => rendered.trim_end().to_string(),
                Some("node") => extract_dae_block(&rendered, "node")
                    .ok_or_else(|| anyhow!("subscription \"{sub_name}\" dae output has no node block"))?,
                Some("group") => extract_dae_block(&rendered, "group")
                    .ok_or_else(|| anyhow!("subscription \"{sub_name}\" dae output has no group block"))?,
                Some("routing") => extract_dae_block(&rendered, "routing")
                    .ok_or_else(|| anyhow!("subscription \"{sub_name}\" dae output has no routing block"))?,
                Some("routing_rules") => extract_dae_routing_rules(&rendered, None)
                    .ok_or_else(|| anyhow!("subscription \"{sub_name}\" dae output has no routing block"))?,
                Some(p) if p.starts_with("routing_for:") => {
                    let group = p["routing_for:".len()..].trim();
                    if group.is_empty() {
                        bail!("empty group in \"{spec}\"");
                    }
                    extract_dae_routing_rules(&rendered, Some(group))
                        .ok_or_else(|| anyhow!("subscription \"{sub_name}\" dae output has no routing block"))?
                }
                Some(other) => bail!("unsupported dae fragment \"{other}\""),
            };
            out.push_str(&replacement);
        } else {
            // Preserve unknown `{{ ... }}` placeholders untouched (e.g. chezmoi/Jinja templates).
            out.push_str(&rest[start..start + 2 + end + 2]);
        }
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

pub fn manifest_etag(files: &[ResolvedDotfile]) -> String {
    let mut summary = String::new();
    for f in files {
        summary.push_str(&f.target);
        summary.push(':');
        summary.push_str(&f.sha256);
        summary.push(':');
        if let Some(ref m) = f.mode {
            summary.push_str(m);
        }
        summary.push(':');
        if f.manual {
            summary.push('1');
        }
        summary.push(':');
        if let Some(ref v) = f.validate {
            summary.push_str(v);
        }
        summary.push(':');
        if let Some(ref r) = f.reload {
            summary.push_str(r);
        }
        summary.push('\n');
    }
    format!("\"{}\"", &sha256_hex(&summary)[..24])
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

pub fn render_install_sh(origin: &str, token: &str, system: &str) -> String {
    let dest_expr = if is_standalone_system(system) {
        r#"DEST="/$TARGET""#
    } else {
        r#"DEST="$HOME/$TARGET""#
    };
    let mut lines = vec![
        "#!/usr/bin/env sh".to_string(),
        "set -eu".to_string(),
        format!("BASE={}", sh_quote(&format!("{origin}/d/{token}/{system}"))),
        r#"fetch_file() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v uclient-fetch >/dev/null 2>&1; then
    uclient-fetch -qO "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    echo "error: neither curl, uclient-fetch, nor wget found" >&2
    exit 1
  fi
}
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
fetch_file "$BASE/manifest.json?format=tsv" "$TMP"
while IFS="$(printf '\t')" read -r TARGET SOURCE SHA; do
  [ -z "$TARGET" ] && continue"#
            .to_string(),
        format!("  {dest_expr}"),
        r#"  mkdir -p "$(dirname "$DEST")"
  if [ -f "$DEST" ] && command -v sha256sum >/dev/null 2>&1; then
    CUR="$(sha256sum "$DEST" | awk '{print $1}')"
    if [ "$CUR" = "$SHA" ]; then continue; fi
  elif [ -f "$DEST" ] && command -v shasum >/dev/null 2>&1; then
    CUR="$(shasum -a 256 "$DEST" | awk '{print $1}')"
    if [ "$CUR" = "$SHA" ]; then continue; fi
  fi
  echo "sync $TARGET <- $SOURCE"
  fetch_file "$BASE/raw/$SOURCE" "$DEST"
done < "$TMP"
echo "dotfiles synced.""#.to_string(),
    ];
    lines.push(String::new());
    lines.join("\n")
}

/// Render the standalone POSIX `sh` sync client (`dothub-sync`) for OpenWrt, Linux, and macOS.
/// Uses zero external dependencies beyond standard shell utilities and `curl` / `uclient-fetch` / `wget`.
pub fn render_sync_client_sh(origin: &str, token: &str, system: &str) -> String {
    let standalone = is_standalone_system(system);
    let dest_root = if standalone { "/" } else { "$HOME" };
    let state_dir = if standalone {
        "/etc/dothub-sync"
    } else {
        "${XDG_CONFIG_HOME:-$HOME/.config}/dothub-sync"
    };
    let install_path = if standalone {
        "/usr/bin/dothub-sync"
    } else {
        "$HOME/.local/bin/dothub-sync"
    };

    let header = format!(
        r#"#!/bin/sh
# dothub-sync — general-purpose DotHub dotfile sync client (system: {system})
# Usage:
#   dothub-sync sync [--all] [--force] [--dry-run] [target...]
#   dothub-sync status
#   dothub-sync diff [target]
#   dothub-sync install-cron [schedule]
#   dothub-sync self-update
set -eu

BASE={base}
SYSTEM={sys}
STANDALONE={standalone_flag}
DEST_ROOT="{dest_root}"
STATE_DIR="{state_dir}"
INSTALL_PATH="{install_path}"
STATE_FILE="$STATE_DIR/synced.tsv"
ETAG_FILE="$STATE_DIR/etag"
"#,
        system = system,
        base = sh_quote(&format!("{origin}/d/{token}/{system}")),
        sys = sh_quote(system),
        standalone_flag = if standalone { "1" } else { "0" },
        dest_root = dest_root,
        state_dir = state_dir,
        install_path = install_path,
    );

    let body = r##"
TAB="$(printf '\t')"

die() {
  echo "dothub-sync: $*" >&2
  exit 1
}

fetch_file() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 10 --max-time 60 "$1" -o "$2"
  elif command -v uclient-fetch >/dev/null 2>&1; then
    uclient-fetch -qO "$2" --timeout=30 "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" -T 30 "$1"
  else
    die "neither curl, uclient-fetch, nor wget found"
  fi
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    die "no sha256 tool found (sha256sum, shasum, or openssl)"
  fi
}

dest_path() {
  if [ "$STANDALONE" = "1" ]; then
    printf '/%s' "$1"
  else
    printf '%s/%s' "$DEST_ROOT" "$1"
  fi
}

get_last_sha() {
  [ -f "$STATE_FILE" ] || return 0
  awk -F'\t' -v t="$1" '$1 == t { print $2; exit }' "$STATE_FILE"
}

set_last_sha() {
  mkdir -p "$STATE_DIR"
  _tmp="$STATE_FILE.tmp.$$"
  if [ -f "$STATE_FILE" ]; then
    awk -F'\t' -v t="$1" '$1 != t { print }' "$STATE_FILE" > "$_tmp"
  else
    : > "$_tmp"
  fi
  printf '%s\t%s\n' "$1" "$2" >> "$_tmp"
  mv "$_tmp" "$STATE_FILE"
}

remove_last_sha() {
  [ -f "$STATE_FILE" ] || return 0
  _tmp="$STATE_FILE.tmp.$$"
  awk -F'\t' -v t="$1" '$1 != t { print }' "$STATE_FILE" > "$_tmp"
  mv "$_tmp" "$STATE_FILE"
}

fetch_manifest() {
  _out="$1"
  _use_etag="$2"
  if [ "$_use_etag" = "1" ] && command -v curl >/dev/null 2>&1; then
    _hdr="$(mktemp "${TMPDIR:-/tmp}/dothub-hdr.XXXXXX")"
    _etag=""
    [ -f "$ETAG_FILE" ] && _etag="$(cat "$ETAG_FILE" 2>/dev/null || true)"
    if [ -n "$_etag" ]; then
      _code="$(curl -sSL --connect-timeout 10 --max-time 60 -H "If-None-Match: $_etag" -D "$_hdr" -o "$_out" -w '%{http_code}' "$BASE/manifest.json?format=sync-tsv")"
    else
      _code="$(curl -sSL --connect-timeout 10 --max-time 60 -D "$_hdr" -o "$_out" -w '%{http_code}' "$BASE/manifest.json?format=sync-tsv")"
    fi
    if [ "$_code" = "304" ]; then
      rm -f "$_hdr"
      return 3
    fi
    if [ "$_code" != "200" ]; then
      rm -f "$_hdr"
      die "manifest fetch failed (HTTP $_code)"
    fi
    _new_etag="$(awk 'tolower($1)=="etag:"{sub(/\r$/,"",$2); print $2; exit}' "$_hdr")"
    rm -f "$_hdr"
    if [ -n "$_new_etag" ]; then
      mkdir -p "$STATE_DIR"
      printf '%s\n' "$_new_etag" > "$ETAG_FILE.pending"
    fi
    return 0
  fi
  fetch_file "$BASE/manifest.json?format=sync-tsv" "$_out"
}

commit_pending_etag() {
  if [ -f "$ETAG_FILE.pending" ]; then
    mv "$ETAG_FILE.pending" "$ETAG_FILE"
  fi
}

clear_pending_etag() {
  rm -f "$ETAG_FILE.pending"
}

target_selected() {
  _t="$1"
  shift
  [ $# -eq 0 ] && return 0
  for _arg in "$@"; do
    _norm="${_arg#/}"
    if [ "$_norm" = "$_t" ]; then
      return 0
    fi
  done
  return 1
}

cmd_sync() {
  ALL=0
  FORCE=0
  DRY_RUN=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --all) ALL=1; shift ;;
      --force) FORCE=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      --) shift; break ;;
      -*) die "unknown option: $1" ;;
      *) break ;;
    esac
  done

  USE_ETAG=1
  if [ "$ALL" = "1" ] || [ "$FORCE" = "1" ] || [ "$DRY_RUN" = "1" ] || [ $# -gt 0 ]; then
    USE_ETAG=0
  fi

  MANIFEST="$(mktemp "${TMPDIR:-/tmp}/dothub-manifest.XXXXXX")"
  APPLIED="$(mktemp "${TMPDIR:-/tmp}/dothub-applied.XXXXXX")"
  trap 'rm -f "$MANIFEST" "$APPLIED"; clear_pending_etag' EXIT

  if fetch_manifest "$MANIFEST" "$USE_ETAG"; then
    :
  else
    _st=$?
    if [ "$_st" = "3" ]; then
      echo "dothub-sync: up to date (304)"
      return 0
    fi
    exit "$_st"
  fi

  RC=0
  CHANGED=0
  SKIPPED_CONFLICT=0

  while IFS= read -r _line; do
    [ -z "$_line" ] && continue
    TARGET="${_line%%"$TAB"*}"; _rest="${_line#*"$TAB"}"
    SOURCE="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    SHA="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    MODE="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    MANUAL="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    VALIDATE="${_rest%%"$TAB"*}"; RELOAD="${_rest#*"$TAB"}"
    [ -z "$TARGET" ] && continue
    if ! target_selected "$TARGET" "$@"; then
      continue
    fi

    DEST="$(dest_path "$TARGET")"
    if [ "$MANUAL" = "1" ] && [ "$ALL" = "0" ] && [ $# -eq 0 ]; then
      echo "skip (manual): $DEST"
      continue
    fi

    CUR=""
    HAD_ORIG=0
    if [ -f "$DEST" ]; then
      HAD_ORIG=1
      CUR="$(file_sha256 "$DEST")"
    fi

    if [ "$HAD_ORIG" = "1" ] && [ "$CUR" = "$SHA" ]; then
      if [ "$DRY_RUN" = "0" ]; then
        set_last_sha "$TARGET" "$SHA"
      fi
      continue
    fi

    LAST="$(get_last_sha "$TARGET")"
    if [ "$HAD_ORIG" = "1" ] && [ "$FORCE" = "0" ]; then
      if [ -z "$LAST" ] || [ "$CUR" != "$LAST" ]; then
        echo "conflict (local modified): $DEST — run 'dothub-sync diff $TARGET' or pass --force" >&2
        SKIPPED_CONFLICT=1
        RC=1
        continue
      fi
    fi

    if [ "$DRY_RUN" = "1" ]; then
      echo "would sync: $DEST <- $SOURCE"
      continue
    fi

    mkdir -p "$(dirname "$DEST")"
    TMP_DEST="${DEST}.dothub-tmp.$$"
    if ! fetch_file "$BASE/raw/$SOURCE" "$TMP_DEST"; then
      rm -f "$TMP_DEST"
      echo "error: failed to fetch $SOURCE" >&2
      RC=1
      continue
    fi

    DL_SHA="$(file_sha256 "$TMP_DEST")"
    if [ "$DL_SHA" != "$SHA" ]; then
      rm -f "$TMP_DEST"
      echo "error: sha256 mismatch for $DEST (got $DL_SHA, want $SHA)" >&2
      RC=1
      continue
    fi

    if [ -n "$VALIDATE" ]; then
      case "$VALIDATE" in
        *'{{file}}'*) VCMD="${VALIDATE%%\{\{file\}\}*}\"\$DOTHUB_FILE\"${VALIDATE#*\{\{file\}\}}" ;;
        *'%s'*) VCMD="${VALIDATE%%%s*}\"\$DOTHUB_FILE\"${VALIDATE#*%s}" ;;
        *) VCMD="$VALIDATE" ;;
      esac
      if ! DOTHUB_FILE="$TMP_DEST" sh -c "$VCMD"; then
        rm -f "$TMP_DEST"
        echo "error: validation failed for $DEST" >&2
        RC=1
        continue
      fi
    fi

    if [ -n "$MODE" ]; then
      chmod "$MODE" "$TMP_DEST"
    fi

    if [ "$HAD_ORIG" = "1" ]; then
      cp -p "$DEST" "${DEST}.dothub-bak"
    fi

    mv "$TMP_DEST" "$DEST"
    set_last_sha "$TARGET" "$SHA"
    echo "synced: $DEST <- $SOURCE"
    CHANGED=1
    printf '%s\t%s\t%s\t%s\t%s\n' "$RELOAD" "$DEST" "$HAD_ORIG" "$TARGET" "$LAST" >> "$APPLIED"
  done < "$MANIFEST"

  if [ "$DRY_RUN" = "0" ] && [ -s "$APPLIED" ]; then
    RELOADS="$(mktemp "${TMPDIR:-/tmp}/dothub-reloads.XXXXXX")"
    awk -F'\t' '$1 != "" && !seen[$1]++ { print $1 }' "$APPLIED" > "$RELOADS"
    while IFS= read -r RCMD; do
      [ -z "$RCMD" ] && continue
      echo "reload: $RCMD"
      if ! sh -c "$RCMD"; then
        echo "error: reload failed ($RCMD); rolling back affected files" >&2
        RC=1
        while IFS= read -r _aline; do
          [ -z "$_aline" ] && continue
          A_RELOAD="${_aline%%"$TAB"*}"; _arest="${_aline#*"$TAB"}"
          A_DEST="${_arest%%"$TAB"*}"; _arest="${_arest#*"$TAB"}"
          A_ORIG="${_arest%%"$TAB"*}"; _arest="${_arest#*"$TAB"}"
          A_TARGET="${_arest%%"$TAB"*}"; A_PREV="${_arest#*"$TAB"}"
          [ "$A_RELOAD" = "$RCMD" ] || continue
          if [ "$A_ORIG" = "1" ] && [ -f "${A_DEST}.dothub-bak" ]; then
            mv "${A_DEST}.dothub-bak" "$A_DEST"
            if [ -n "$A_PREV" ]; then
              set_last_sha "$A_TARGET" "$A_PREV"
            else
              remove_last_sha "$A_TARGET"
            fi
            echo "rolled back: $A_DEST" >&2
          elif [ "$A_ORIG" = "0" ]; then
            rm -f "$A_DEST"
            remove_last_sha "$A_TARGET"
            echo "removed new file on rollback: $A_DEST" >&2
          fi
        done < "$APPLIED"
        sh -c "$RCMD" || true
      fi
    done < "$RELOADS"
    rm -f "$RELOADS"
  fi

  if [ "$DRY_RUN" = "0" ] && [ "$RC" = "0" ] && [ "$SKIPPED_CONFLICT" = "0" ] && [ "$USE_ETAG" = "1" ]; then
    commit_pending_etag
  fi

  if [ "$CHANGED" = "0" ] && [ "$RC" = "0" ] && [ "$DRY_RUN" = "0" ]; then
    echo "dothub-sync: all files up to date"
  fi
  return "$RC"
}

cmd_status() {
  MANIFEST="$(mktemp "${TMPDIR:-/tmp}/dothub-manifest.XXXXXX")"
  trap 'rm -f "$MANIFEST"' EXIT
  fetch_file "$BASE/manifest.json?format=sync-tsv" "$MANIFEST"

  while IFS= read -r _line; do
    [ -z "$_line" ] && continue
    TARGET="${_line%%"$TAB"*}"; _rest="${_line#*"$TAB"}"
    SOURCE="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    SHA="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    MODE="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    MANUAL="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    VALIDATE="${_rest%%"$TAB"*}"; RELOAD="${_rest#*"$TAB"}"
    [ -z "$TARGET" ] && continue
    DEST="$(dest_path "$TARGET")"
    FLAG=""
    [ "$MANUAL" = "1" ] && FLAG=" [manual]"
    if [ ! -f "$DEST" ]; then
      printf 'missing        %s%s\n' "$DEST" "$FLAG"
      continue
    fi
    CUR="$(file_sha256 "$DEST")"
    if [ "$CUR" = "$SHA" ]; then
      printf 'synced         %s%s\n' "$DEST" "$FLAG"
      continue
    fi
    LAST="$(get_last_sha "$TARGET")"
    if [ -n "$LAST" ] && [ "$CUR" = "$LAST" ]; then
      printf 'outdated       %s%s\n' "$DEST" "$FLAG"
    else
      printf 'local-modified %s%s\n' "$DEST" "$FLAG"
    fi
  done < "$MANIFEST"
}

cmd_diff() {
  FILTER="${1:-}"
  FILTER="${FILTER#/}"
  MANIFEST="$(mktemp "${TMPDIR:-/tmp}/dothub-manifest.XXXXXX")"
  REMOTE="$(mktemp "${TMPDIR:-/tmp}/dothub-remote.XXXXXX")"
  trap 'rm -f "$MANIFEST" "$REMOTE"' EXIT
  fetch_file "$BASE/manifest.json?format=sync-tsv" "$MANIFEST"

  while IFS= read -r _line; do
    [ -z "$_line" ] && continue
    TARGET="${_line%%"$TAB"*}"; _rest="${_line#*"$TAB"}"
    SOURCE="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    SHA="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    MODE="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    MANUAL="${_rest%%"$TAB"*}"; _rest="${_rest#*"$TAB"}"
    VALIDATE="${_rest%%"$TAB"*}"; RELOAD="${_rest#*"$TAB"}"
    [ -z "$TARGET" ] && continue
    if [ -n "$FILTER" ] && [ "$TARGET" != "$FILTER" ]; then
      continue
    fi
    DEST="$(dest_path "$TARGET")"
    fetch_file "$BASE/raw/$SOURCE" "$REMOTE"
    if [ ! -f "$DEST" ]; then
      echo "--- $DEST (missing)"
      echo "+++ remote:$SOURCE"
      cat "$REMOTE"
    elif command -v diff >/dev/null 2>&1; then
      diff -u "$DEST" "$REMOTE" || true
    else
      CUR="$(file_sha256 "$DEST")"
      if [ "$CUR" != "$SHA" ]; then
        echo "differs: $DEST (local=$CUR remote=$SHA)"
      fi
    fi
  done < "$MANIFEST"
}

cmd_install_cron() {
  SCHED="${1:-*/15 * * * *}"
  BIN="$INSTALL_PATH"
  [ -x "$0" ] && BIN="$0"
  LINE="$SCHED $BIN sync >/dev/null 2>&1 # dothub-sync"
  if [ "$STANDALONE" = "1" ] && [ -d /etc/crontabs ]; then
    CRON_FILE="/etc/crontabs/root"
    TMP_CRON="$(mktemp "${TMPDIR:-/tmp}/dothub-cron.XXXXXX")"
    if [ -f "$CRON_FILE" ]; then
      grep -v '# dothub-sync$' "$CRON_FILE" > "$TMP_CRON" || true
    else
      : > "$TMP_CRON"
    fi
    printf '%s\n' "$LINE" >> "$TMP_CRON"
    mv "$TMP_CRON" "$CRON_FILE"
    if [ -x /etc/init.d/cron ]; then
      /etc/init.d/cron reload >/dev/null 2>&1 || /etc/init.d/cron restart >/dev/null 2>&1 || true
    fi
    echo "installed OpenWrt cron: $LINE"
  elif command -v crontab >/dev/null 2>&1; then
    TMP_CRON="$(mktemp "${TMPDIR:-/tmp}/dothub-cron.XXXXXX")"
    (crontab -l 2>/dev/null | grep -v '# dothub-sync$' || true) > "$TMP_CRON"
    printf '%s\n' "$LINE" >> "$TMP_CRON"
    crontab "$TMP_CRON"
    rm -f "$TMP_CRON"
    echo "installed user cron: $LINE"
  else
    die "crontab not found"
  fi
}

cmd_self_update() {
  SELF="$0"
  [ -w "$SELF" ] || SELF="$INSTALL_PATH"
  mkdir -p "$(dirname "$SELF")"
  TMP_SELF="${SELF}.tmp.$$"
  fetch_file "$BASE/dothub-sync" "$TMP_SELF"
  head -n 1 "$TMP_SELF" | grep -q '^#!/bin/sh' || { rm -f "$TMP_SELF"; die "downloaded file is not a valid sh script"; }
  chmod 0755 "$TMP_SELF"
  mv "$TMP_SELF" "$SELF"
  echo "updated $SELF"
}

CMD="${1:-sync}"
[ $# -gt 0 ] && shift
case "$CMD" in
  sync) cmd_sync "$@" ;;
  status) cmd_status "$@" ;;
  diff) cmd_diff "$@" ;;
  install-cron) cmd_install_cron "$@" ;;
  self-update) cmd_self_update "$@" ;;
  -h|--help|help)
    sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    die "unknown command: $CMD (try: sync, status, diff, install-cron, self-update)"
    ;;
esac
"##;

    format!("{header}{body}")
}

pub fn render_install_ps1(origin: &str, token: &str, system: &str) -> String {
    format!(
        r#"$ErrorActionPreference = 'Stop'
$Base = {base}
$Manifest = Invoke-RestMethod -Uri "$Base/manifest.json"
foreach ($Item in $Manifest.files) {{
  $Dest = Join-Path $HOME $Item.target
  $Dir = Split-Path -Parent $Dest
  if ($Dir -and -not (Test-Path $Dir)) {{ New-Item -ItemType Directory -Force -Path $Dir | Out-Null }}
  if (Test-Path $Dest) {{
    $Cur = (Get-FileHash -Algorithm SHA256 $Dest).Hash.ToLowerInvariant()
    if ($Cur -eq $Item.sha256.ToLowerInvariant()) {{ continue }}
  }}
  Write-Host "sync $($Item.target) <- $($Item.source)"
  $Body = Invoke-WebRequest -Uri "$Base/raw/$($Item.source)" -UseBasicParsing
  [System.IO.File]::WriteAllBytes($Dest, $Body.Content)
}}
Write-Host "dotfiles synced."
"#,
        base = ps_quote(&format!("{origin}/d/{token}/{system}")),
    )
}

/// Build an uncompressed POSIX tar archive from `path -> content`.
pub fn build_tar(files: &BTreeMap<String, String>) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    {
        let mut builder = tar::Builder::new(&mut buf);
        for (path, content) in files {
            let bytes = content.as_bytes();
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_mtime(0);
            header.set_cksum();
            builder.append_data(&mut header, path, bytes)?;
        }
        builder.finish()?;
    }
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str, sha256: &str) -> FileEntry {
        FileEntry {
            path: path.into(),
            content: String::new(),
            sha256: sha256.into(),
            version: 1,
            updated_at: "2026-01-01T00:00:00Z".into(),
            updated_by: "test".into(),
        }
    }

    #[test]
    fn openwrt_layer_skips_common_and_resolves_standalone_files() {
        let entries = vec![
            entry("common/.bashrc", "aaa"),
            entry("common/etc/profile", "bbb"),
            entry("linux/.bashrc", "ccc"),
            entry("openwrt/etc/config/dothub-sync", "ddd"),
            entry("openwrt/etc/honk/config.dae", "eee"),
            entry("os/openwrt/etc/config/dothub-sync", "fff"),
        ];

        let openwrt = resolve_dotfiles(&entries, "openwrt");
        let openwrt_targets: Vec<(&str, &str)> = openwrt
            .iter()
            .map(|f| (f.target.as_str(), f.source.as_str()))
            .collect();
        assert_eq!(
            openwrt_targets,
            vec![
                ("etc/config/dothub-sync", "os/openwrt/etc/config/dothub-sync"),
                ("etc/honk/config.dae", "openwrt/etc/honk/config.dae"),
            ]
        );

        let linux = resolve_dotfiles(&entries, "linux");
        assert!(linux.iter().any(|f| f.target == ".bashrc" && f.source == "linux/.bashrc"));
        assert!(linux.iter().any(|f| f.target == "etc/profile" && f.source == "common/etc/profile"));
    }

    #[test]
    fn install_sh_uses_root_dest_and_downloader_fallback_for_openwrt() {
        let owrt = render_install_sh("https://hub.example.com", "tok123", "openwrt");
        assert!(owrt.contains(r#"DEST="/$TARGET""#));
        assert!(!owrt.contains(r#"DEST="$HOME/$TARGET""#));
        assert!(owrt.contains("uclient-fetch"));
        assert!(owrt.contains("curl -fsSL"));
        assert!(owrt.contains("wget -qO"));

        let linux = render_install_sh("https://hub.example.com", "tok123", "linux");
        assert!(linux.contains(r#"DEST="$HOME/$TARGET""#));
        assert!(!linux.contains(r#"DEST="/$TARGET""#));
    }

    #[test]
    fn sync_meta_merges_layers_excludes_config_file_and_affects_etag() {
        let mut common_sync = entry("common/.dothub-sync.yaml", "s0");
        common_sync.content = r#"
files:
  .bashrc:
    mode: "0644"
    reload: "echo common"
  etc/honk/config.dae:
    mode: "0777"
"#
        .into();

        let mut owrt_sync = entry("openwrt/.dothub-sync.yaml", "s1");
        owrt_sync.content = r#"
files:
  /etc/honk/config.dae:
    mode: "0600"
    reload: "/usr/bin/honk-core reload"
  etc/config/firewall:
    mode: 0644
    manual: true
    reload: "/etc/init.d/firewall reload"
  etc/config/badmode:
    mode: "not-octal"
"#
        .into();

        let entries = vec![
            common_sync,
            owrt_sync,
            entry("common/.bashrc", "aaa"),
            entry("openwrt/etc/honk/config.dae", "eee"),
            entry("openwrt/etc/config/firewall", "fff"),
            entry("openwrt/etc/config/badmode", "ggg"),
        ];

        let owrt = resolve_dotfiles(&entries, "openwrt");
        // .dothub-sync.yaml itself must never be emitted as a target file
        assert!(!owrt.iter().any(|f| f.target.contains(".dothub-sync.yaml")));
        // openwrt skips common/.dothub-sync.yaml
        let dae = owrt.iter().find(|f| f.target == "etc/honk/config.dae").unwrap();
        assert_eq!(dae.mode.as_deref(), Some("0600"));
        assert_eq!(dae.reload.as_deref(), Some("/usr/bin/honk-core reload"));
        assert!(!dae.manual);

        let fw = owrt.iter().find(|f| f.target == "etc/config/firewall").unwrap();
        assert_eq!(fw.mode.as_deref(), Some("0644"));
        assert!(fw.manual);
        assert_eq!(fw.reload.as_deref(), Some("/etc/init.d/firewall reload"));

        let bad = owrt.iter().find(|f| f.target == "etc/config/badmode").unwrap();
        assert_eq!(bad.mode, None);

        let etag1 = manifest_etag(&owrt);
        let mut owrt2 = owrt.clone();
        owrt2[0].mode = Some("0640".into());
        assert_ne!(etag1, manifest_etag(&owrt2));
    }

    #[test]
    fn dotfile_template_renders_dae_fragments_and_preserves_unknown_placeholders() {
        let sample_dae = r#"global {
  # comment with stray { brace
  wan_interface: auto
}

node {
  azure_jp_anytls: 'anytls://pw@jp.example:443'
  xizao: 'trojan://pw@hk.example:443'
}

group {
  proxy {
    filter: name(azure_jp_anytls, xizao)
    policy: min_moving_avg
  }
  ai {
    filter: name(azure_jp_anytls)
    policy: fixed(0)
  }
}

dns {
  upstream {
    alidns: 'udp://223.5.5.5:53'
  }
  routing {
    request {
      qname(geosite:cn) -> alidns
      fallback: alidns
    }
  }
}

routing {
  dip(geoip:private) -> direct
  domain(suffix: 'openai.com') -> ai
  domain(geosite:cn) -> direct
  fallback: proxy
}
"#;
        let tpl = r#"# custom header {{ chezmoi.hostname }}
{{ sub:router:dae.node }}

{{ sub:router:dae.group }}

routing {
  mac('bc:24:11:10:64:e1') -> direct
{{ sub:router:dae.routing_for:ai }}
  fallback: proxy
}
"#;
        let mut calls = 0usize;
        let rendered = render_dotfile_template(tpl, |name, target| {
            assert_eq!(name, "router");
            assert_eq!(target, "dae");
            calls += 1;
            Ok(sample_dae.to_string())
        })
        .unwrap();
        // Same (sub, target) should be cached within one file render
        assert_eq!(calls, 1);
        assert!(rendered.contains("{{ chezmoi.hostname }}"));
        assert!(rendered.contains("azure_jp_anytls: 'anytls://pw@jp.example:443'"));
        assert!(rendered.contains("policy: min_moving_avg"));
        assert!(rendered.contains("  domain(suffix: 'openai.com') -> ai"));
        assert!(!rendered.contains("domain(geosite:cn) -> direct"));
    }

    #[test]
    fn sync_client_sh_adapts_paths_for_openwrt_and_linux() {
        let owrt = render_sync_client_sh("https://hub.example.com", "tok123", "openwrt");
        assert!(owrt.contains("STANDALONE=1"));
        assert!(owrt.contains(r#"STATE_DIR="/etc/dothub-sync""#));
        assert!(owrt.contains(r#"INSTALL_PATH="/usr/bin/dothub-sync""#));
        assert!(owrt.contains("format=sync-tsv"));
        assert!(owrt.contains("dothub-bak"));
        assert!(owrt.contains("install-cron"));

        let linux = render_sync_client_sh("https://hub.example.com", "tok123", "linux");
        assert!(linux.contains("STANDALONE=0"));
        assert!(linux.contains(r#"DEST_ROOT="$HOME""#));
        assert!(linux.contains(r#"INSTALL_PATH="$HOME/.local/bin/dothub-sync""#));

        #[cfg(unix)]
        for (name, script) in [("openwrt", &owrt), ("linux", &linux)] {
            let status = std::process::Command::new("sh")
                .arg("-n")
                .stdin(std::process::Stdio::piped())
                .spawn()
                .and_then(|mut child| {
                    use std::io::Write;
                    child.stdin.as_mut().unwrap().write_all(script.as_bytes())?;
                    child.wait()
                })
                .expect("failed to run sh -n");
            assert!(status.success(), "dothub-sync ({name}) failed sh -n syntax check");
        }
    }

    #[cfg(unix)]
    #[test]
    fn sync_client_sh_handles_empty_tsv_columns_and_validate_placeholders() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let home_dir = tmp.path().join("my home");
        let state_dir = tmp.path().join("state");
        let bin_dir = tmp.path().join("bin");
        let srv_dir = tmp.path().join("srv");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(srv_dir.join("raw/linux")).unwrap();

        let plain_body = "plain-content\n";
        let manual_body = "manual-content\n";
        let validated_body = "validated-ok\n";
        std::fs::write(srv_dir.join("raw/linux/plain.conf"), plain_body).unwrap();
        std::fs::write(srv_dir.join("raw/linux/manual.conf"), manual_body).unwrap();
        std::fs::write(srv_dir.join("raw/linux/secret.conf"), validated_body).unwrap();

        let reload_log = tmp.path().join("reload.log");
        let manifest = format!(
            "plain.conf\tlinux/plain.conf\t{}\t\t0\t\t\n\
             manual.conf\tlinux/manual.conf\t{}\t\t1\t\techo manual >> {}\n\
             secret.conf\tlinux/secret.conf\t{}\t0600\t0\tgrep -q validated-ok %s\techo reloaded >> {}\n",
            sha256_hex(plain_body),
            sha256_hex(manual_body),
            reload_log.display(),
            sha256_hex(validated_body),
            reload_log.display(),
        );
        std::fs::write(srv_dir.join("manifest.tsv"), &manifest).unwrap();

        // Mock curl that serves manifest.tsv and raw/* from srv_dir
        let mock_curl = bin_dir.join("curl");
        std::fs::write(
            &mock_curl,
            format!(
                r#"#!/bin/sh
OUT=""
HDR=""
URL=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) OUT="$2"; shift 2 ;;
    -D) HDR="$2"; shift 2 ;;
    -H) shift 2 ;;
    -w) shift 2 ;;
    -*) shift ;;
    *) URL="$1"; shift ;;
  esac
done
[ -n "$HDR" ] && printf 'HTTP/1.1 200 OK\r\nETag: "test-etag"\r\n\r\n' > "$HDR"
case "$URL" in
  *manifest.json*)
    cp "{srv}/manifest.tsv" "$OUT"
    printf '200'
    ;;
  */raw/*)
    REL="${{URL#*/raw/}}"
    cp "{srv}/raw/$REL" "$OUT"
    ;;
  *)
    exit 1
    ;;
esac
"#,
                srv = srv_dir.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_curl, std::fs::Permissions::from_mode(0o755)).unwrap();

        let script = render_sync_client_sh("https://hub.example.com", "tok123", "linux");
        let script_path = tmp.path().join("dothub-sync");
        std::fs::write(&script_path, &script).unwrap();
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let orig_path = std::env::var("PATH").unwrap_or_default();
        let out = std::process::Command::new("sh")
            .arg(&script_path)
            .arg("sync")
            .env("HOME", &home_dir)
            .env("XDG_CONFIG_HOME", &state_dir)
            .env("PATH", format!("{}:{}", bin_dir.display(), orig_path))
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "dothub-sync failed:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );

        // 1. plain.conf synced with empty mode (must NOT be chmod 0000)
        let plain_dest = home_dir.join("plain.conf");
        assert_eq!(std::fs::read_to_string(&plain_dest).unwrap(), plain_body);
        let plain_mode = std::fs::metadata(&plain_dest).unwrap().permissions().mode() & 0o777;
        assert_ne!(plain_mode, 0, "empty mode must not strip permissions");

        // 2. manual.conf skipped because manual=1 even though mode was empty
        assert!(!home_dir.join("manual.conf").exists());

        // 3. secret.conf validated via %s (with space in HOME), chmod 0600, and reloaded once
        let secret_dest = home_dir.join("secret.conf");
        assert_eq!(std::fs::read_to_string(&secret_dest).unwrap(), validated_body);
        let secret_mode = std::fs::metadata(&secret_dest).unwrap().permissions().mode() & 0o777;
        assert_eq!(secret_mode, 0o600);
        assert_eq!(std::fs::read_to_string(&reload_log).unwrap(), "reloaded\n");
    }
}

