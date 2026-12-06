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
    !p.split('/').any(|s| s.is_empty() || s == "." || s == "..")
}

/// Resolve layered dotfiles: `common/` < `os/<os>/` < `hosts/<host>/`.
pub fn resolve_dotfiles(
    entries: &[FileEntry],
    os: Option<&str>,
    host: Option<&str>,
) -> Vec<ResolvedDotfile> {
    let mut prefixes = vec!["common/".to_string()];
    if let Some(o) = os.filter(|s| is_valid_segment(s)) {
        prefixes.push(format!("os/{o}/"));
    }
    if let Some(h) = host.filter(|s| is_valid_segment(s)) {
        prefixes.push(format!("hosts/{h}/"));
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

pub fn render_install_sh(origin: &str, token: &str, os: Option<&str>, host: Option<&str>) -> String {
    let mut lines = vec![
        "#!/usr/bin/env sh".to_string(),
        "set -eu".to_string(),
        format!("BASE={}", sh_quote(&format!("{origin}/dotfiles/{token}"))),
        format!("OS={}", sh_quote(os.unwrap_or(""))),
        format!("HOST={}", sh_quote(host.unwrap_or(""))),
        r#"if [ -z "$OS" ]; then
  case "$(uname -s 2>/dev/null || true)" in
    Darwin) OS=macos ;;
    Linux) OS=linux ;;
    MINGW*|MSYS*|CYGWIN*) OS=windows ;;
  esac
fi
if [ -z "$HOST" ]; then
  HOST="$(hostname -s 2>/dev/null || hostname 2>/dev/null || true)"
fi
Q="format=tsv"
[ -n "$OS" ] && Q="$Q&os=$OS"
[ -n "$HOST" ] && Q="$Q&host=$HOST"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
curl -fsSL "$BASE/manifest?$Q" -o "$TMP"
while IFS="$(printf '\t')" read -r TARGET SOURCE SHA; do
  [ -z "$TARGET" ] && continue
  DEST="$HOME/$TARGET"
  mkdir -p "$(dirname "$DEST")"
  if [ -f "$DEST" ] && command -v sha256sum >/dev/null 2>&1; then
    CUR="$(sha256sum "$DEST" | awk '{print $1}')"
    if [ "$CUR" = "$SHA" ]; then continue; fi
  elif [ -f "$DEST" ] && command -v shasum >/dev/null 2>&1; then
    CUR="$(shasum -a 256 "$DEST" | awk '{print $1}')"
    if [ "$CUR" = "$SHA" ]; then continue; fi
  fi
  echo "sync $TARGET <- $SOURCE"
  curl -fsSL "$BASE/raw/$SOURCE" -o "$DEST"
done < "$TMP"
echo "dotfiles synced.""#.to_string(),
    ];
    lines.push(String::new());
    lines.join("\n")
}

pub fn render_install_ps1(origin: &str, token: &str, os: Option<&str>, host: Option<&str>) -> String {
    format!(
        r#"$ErrorActionPreference = 'Stop'
$Base = {base}
$Os = {os}
$HostName = {host}
if (-not $Os) {{ $Os = 'windows' }}
if (-not $HostName) {{ $HostName = $env:COMPUTERNAME }}
$Query = "format=json&os=$([uri]::EscapeDataString($Os))&host=$([uri]::EscapeDataString($HostName))"
$Manifest = Invoke-RestMethod -Uri "$Base/manifest?$Query"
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
        base = ps_quote(&format!("{origin}/dotfiles/{token}")),
        os = ps_quote(os.unwrap_or("windows")),
        host = ps_quote(host.unwrap_or("")),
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
