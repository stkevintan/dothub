//! Dotfiles layering (common/ -> os/<os>/ -> hosts/<host>/), manifest, install scripts, and tar export.

use crate::crypto::sha256_hex;
use crate::db::FileEntry;
use anyhow::Result;
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedDotfile {
    pub target: String,
    pub source: String,
    pub sha256: String,
    pub updated_at: String,
}

pub fn is_valid_segment(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub fn is_safe_target(p: &str) -> bool {
    if p.is_empty() || p.starts_with('/') || p.ends_with('/') || p.contains('\\') || p.contains('\0') {
        return false;
    }
    if p == ".config/dotfiles-sync" || p.starts_with(".config/dotfiles-sync/") {
        return false;
    }
    !p.split('/').any(|s| s.is_empty() || s == "." || s == "..")
}

/// Systems that represent standalone targets (e.g. OpenWrt router `/etc/...` files)
/// and must not inherit desktop `common/` dotfiles.
pub fn is_standalone_system(system: &str) -> bool {
    system.eq_ignore_ascii_case("openwrt")
}

/// Resolve layered dotfiles for a token's `system`: `common/` < `<system>/` < `os/<system>/`.
/// Standalone systems such as `openwrt` skip `common/` inheritance so desktop configs never leak onto routers.
pub fn resolve_dotfiles(entries: &[FileEntry], system: &str) -> Vec<ResolvedDotfile> {
    let mut prefixes = Vec::new();
    if !is_standalone_system(system) {
        prefixes.push("common/".to_string());
    }
    if is_valid_segment(system) && system != "common" {
        prefixes.push(format!("{system}/"));
        prefixes.push(format!("os/{system}/"));
    }

    let mut resolved: BTreeMap<String, ResolvedDotfile> = BTreeMap::new();
    for prefix in &prefixes {
        for e in entries {
            let Some(target) = e.path.strip_prefix(prefix) else {
                continue;
            };
            if !is_safe_target(target) {
                continue;
            }
            resolved.insert(
                target.to_string(),
                ResolvedDotfile {
                    target: target.to_string(),
                    source: e.path.clone(),
                    sha256: e.sha256.clone(),
                    updated_at: e.updated_at.clone(),
                },
            );
        }
    }
    resolved.into_values().collect()
}

pub fn manifest_etag(files: &[ResolvedDotfile]) -> String {
    let mut summary = String::new();
    for f in files {
        summary.push_str(&f.target);
        summary.push(':');
        summary.push_str(&f.sha256);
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
}

