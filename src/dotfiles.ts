/**
 * Per-system dotfiles layering, manifest/ETag computation, and silent-sync installer scripts.
 *
 * Files in the D1 `dotfiles` space are organized by top-level layer:
 *   common/<relative-path>   — shared across every system
 *   <system>/<relative-path> — system-specific files or overrides (macos, linux, windows, or custom)
 *
 * When a machine syncs for <system>, the Worker merges `common/` + `<system>/` (system wins on
 * collision), strips the layer prefix, and serves the resulting tree as a tar bundle or JSON
 * manifest with a deterministic ETag for zero-cost 304 polling.
 */
import { sha256Hex } from "./crypto.js";

export const BUILTIN_SYSTEMS = ["macos", "linux", "windows"] as const;
export const SYSTEM_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const TOKEN_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface RawDotfile {
  path: string;
  content: string;
}

export interface ResolvedDotfile {
  /** Target path relative to $HOME (layer prefix stripped). */
  path: string;
  content: string;
  /** Layer that supplied this file ("common" or <system>). */
  source: string;
  /** Original path in the D1 `dotfiles` space. */
  storagePath: string;
}

export interface DotfileManifestEntry {
  path: string;
  source: string;
  sha256: string;
  size: number;
}

export interface DotfileManifest {
  system: string;
  etag: string;
  files: DotfileManifestEntry[];
}

export function isValidSystem(system: string): boolean {
  return SYSTEM_NAME.test(system) && system !== "common";
}

export function isSafeRelPath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.startsWith("\\") || rel.includes("\0") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  if (rel.startsWith(".config/dotfiles-sync/")) return false;
  return true;
}

/** Return built-in systems plus any custom top-level system directories found in D1. */
export function discoverSystems(files: { path: string }[]): string[] {
  const builtin = new Set<string>(BUILTIN_SYSTEMS);
  const custom = new Set<string>();
  for (const f of files) {
    const slash = f.path.indexOf("/");
    if (slash <= 0) continue;
    const top = f.path.slice(0, slash);
    if (isValidSystem(top) && !builtin.has(top)) custom.add(top);
  }
  return [...BUILTIN_SYSTEMS, ...[...custom].sort()];
}

/** Merge `common/` + `<system>/` (system overrides common on identical relative paths). */
export function resolveSystemFiles(files: RawDotfile[], system: string): ResolvedDotfile[] {
  if (!isValidSystem(system)) return [];
  const merged = new Map<string, ResolvedDotfile>();
  const applyLayer = (layer: string) => {
    const prefix = `${layer}/`;
    for (const f of files) {
      if (!f.path.startsWith(prefix)) continue;
      const rel = f.path.slice(prefix.length);
      if (!isSafeRelPath(rel)) continue;
      merged.set(rel, { path: rel, content: f.content, source: layer, storagePath: f.path });
    }
  };
  applyLayer("common");
  applyLayer(system);
  return [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
}

const enc = new TextEncoder();

export async function computeManifest(system: string, resolved: ResolvedDotfile[]): Promise<DotfileManifest> {
  const entries: DotfileManifestEntry[] = [];
  for (const f of resolved) {
    const bytes = enc.encode(f.content);
    entries.push({
      path: f.path,
      source: f.source,
      sha256: await sha256Hex(f.content),
      size: bytes.byteLength,
    });
  }
  const digestInput = entries.map((e) => `${e.path}\0${e.sha256}`).join("\n");
  const etag = `"${(await sha256Hex(`${system}\n${digestInput}`)).slice(0, 24)}"`;
  return { system, etag, files: entries };
}

/** Single-quote escape for POSIX shell. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Single-quote escape for PowerShell. */
function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * One-line installer for macOS & Linux:
 *   curl -fsSL https://sub.divcat.net/d/<token>/<system>/install.sh | sh
 *
 * Installs ~/.local/bin/dotfiles-sync, stores the token URL in ~/.config/dotfiles-sync/config
 * (mode 600), runs an initial sync (backing up any pre-existing unmanaged files), and schedules
 * silent background syncing every 5 minutes via launchd (macOS) or systemd --user / cron (Linux).
 */
export function renderPosixInstallScript(baseUrl: string, token: string, system: string, label: string): string {
  const bundleUrl = `${baseUrl.replace(/\/+$/, "")}/d/${encodeURIComponent(token)}/${encodeURIComponent(system)}/bundle.tar`;
  return POSIX_INSTALL_TEMPLATE
    .replaceAll("__BUNDLE_URL__", shQuote(bundleUrl))
    .replaceAll("__SYSTEM_NAME__", shQuote(system))
    .replaceAll("__LABEL__", shQuote(label));
}

const POSIX_INSTALL_TEMPLATE = [
  "#!/bin/sh",
  "set -eu",
  "",
  "BUNDLE_URL=__BUNDLE_URL__",
  "SYSTEM_NAME=__SYSTEM_NAME__",
  "LABEL=__LABEL__",
  'CONF_DIR="${HOME}/.config/dotfiles-sync"',
  'BIN_DIR="${HOME}/.local/bin"',
  'SYNC_BIN="${BIN_DIR}/dotfiles-sync"',
  "",
  'mkdir -p "${CONF_DIR}" "${BIN_DIR}"',
  'chmod 700 "${CONF_DIR}"',
  "",
  "umask 077",
  'cat > "${CONF_DIR}/config" <<\'CFG_EOF\'',
  "BUNDLE_URL=__BUNDLE_URL__",
  "SYSTEM_NAME=__SYSTEM_NAME__",
  "LABEL=__LABEL__",
  "CFG_EOF",
  'chmod 600 "${CONF_DIR}/config"',
  "",
  'cat > "${SYNC_BIN}" <<\'SYNC_EOF\'',
  "#!/bin/sh",
  "set -eu",
  "",
  'CONF_DIR="${HOME}/.config/dotfiles-sync"',
  '[ -f "${CONF_DIR}/config" ] || exit 0',
  '. "${CONF_DIR}/config"',
  "",
  'ETAG_FILE="${CONF_DIR}/etag"',
  'MANAGED_FILE="${CONF_DIR}/managed"',
  'OLD_ETAG=""',
  '[ -f "${ETAG_FILE}" ] && OLD_ETAG="$(cat "${ETAG_FILE}" 2>/dev/null || true)"',
  "",
  'TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dotfiles-sync.XXXXXX")"',
  'trap \'rm -rf "${TMP_DIR}"\' EXIT INT TERM',
  "",
  'HDR_FILE="${TMP_DIR}/headers"',
  'TAR_FILE="${TMP_DIR}/bundle.tar"',
  "",
  'if [ -n "${OLD_ETAG}" ]; then',
  '  CODE="$(curl -fsSL -D "${HDR_FILE}" -H "If-None-Match: ${OLD_ETAG}" -o "${TAR_FILE}" -w "%{http_code}" "${BUNDLE_URL}" 2>/dev/null || echo "000")"',
  "else",
  '  CODE="$(curl -fsSL -D "${HDR_FILE}" -o "${TAR_FILE}" -w "%{http_code}" "${BUNDLE_URL}" 2>/dev/null || echo "000")"',
  "fi",
  "",
  '[ "${CODE}" = "304" ] && exit 0',
  '[ "${CODE}" = "200" ] || exit 1',
  "",
  'STAGE="${TMP_DIR}/stage"',
  'mkdir -p "${STAGE}"',
  'if [ -s "${TAR_FILE}" ]; then',
  '  tar -xf "${TAR_FILE}" -C "${STAGE}"',
  "fi",
  "",
  'NEW_LIST="${TMP_DIR}/new_managed"',
  "(cd \"${STAGE}\" && find . -type f | sed 's|^\\./||' | LC_ALL=C sort) > \"${NEW_LIST}\"",
  'touch "${MANAGED_FILE}"',
  "",
  'BACKUP_DIR=""',
  "while IFS= read -r rel; do",
  '  [ -n "${rel}" ] || continue',
  '  case "${rel}" in',
  "    /*|*../*|*/..|..) continue ;;",
  "  esac",
  '  dest="${HOME}/${rel}"',
  '  if [ -e "${dest}" ] && ! grep -Fxq "${rel}" "${MANAGED_FILE}"; then',
  '    if [ -z "${BACKUP_DIR}" ]; then',
  '      BACKUP_DIR="${HOME}/.dotfiles-backup/$(date +%Y%m%d-%H%M%S)"',
  '      mkdir -p "${BACKUP_DIR}"',
  "    fi",
  '    mkdir -p "${BACKUP_DIR}/$(dirname "${rel}")"',
  '    cp -p "${dest}" "${BACKUP_DIR}/${rel}"',
  "  fi",
  '  mkdir -p "$(dirname "${dest}")"',
  '  cp "${STAGE}/${rel}" "${dest}"',
  'done < "${NEW_LIST}"',
  "",
  "while IFS= read -r old; do",
  '  [ -n "${old}" ] || continue',
  '  if ! grep -Fxq "${old}" "${NEW_LIST}"; then',
  '    rm -f "${HOME}/${old}"',
  "  fi",
  'done < "${MANAGED_FILE}"',
  "",
  'mv "${NEW_LIST}" "${MANAGED_FILE}"',
  'NEW_ETAG="$(awk \'tolower($1)=="etag:"{sub(/^[^:]+:[[:space:]]*/, ""); sub(/\\r$/, ""); print; exit}\' "${HDR_FILE}")"',
  'if [ -n "${NEW_ETAG}" ]; then',
  '  printf \'%s\' "${NEW_ETAG}" > "${ETAG_FILE}"',
  "fi",
  "SYNC_EOF",
  'chmod 700 "${SYNC_BIN}"',
  "",
  "# Initial sync",
  '"${SYNC_BIN}"',
  "",
  "# Schedule silent background sync every 5 minutes",
  'OS="$(uname -s)"',
  'if [ "${OS}" = "Darwin" ]; then',
  '  PLIST="${HOME}/Library/LaunchAgents/net.divcat.dotfiles-sync.plist"',
  '  mkdir -p "${HOME}/Library/LaunchAgents"',
  '  cat > "${PLIST}" <<PLIST_EOF',
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  "<dict>",
  "  <key>Label</key><string>net.divcat.dotfiles-sync</string>",
  '  <key>ProgramArguments</key><array><string>${SYNC_BIN}</string></array>',
  "  <key>RunAtLoad</key><true/>",
  "  <key>StartInterval</key><integer>300</integer>",
  "  <key>StandardOutPath</key><string>/dev/null</string>",
  "  <key>StandardErrorPath</key><string>/dev/null</string>",
  "</dict>",
  "</plist>",
  "PLIST_EOF",
  '  launchctl bootout "gui/$(id -u)" "${PLIST}" 2>/dev/null || launchctl unload "${PLIST}" 2>/dev/null || true',
  '  launchctl bootstrap "gui/$(id -u)" "${PLIST}" 2>/dev/null || launchctl load -w "${PLIST}"',
  '  echo "Installed dotfiles-sync (macOS LaunchAgent, every 5 min) for system=${SYSTEM_NAME}."',
  "elif command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then",
  '  UNIT_DIR="${HOME}/.config/systemd/user"',
  '  mkdir -p "${UNIT_DIR}"',
  '  cat > "${UNIT_DIR}/dotfiles-sync.service" <<SVC_EOF',
  "[Unit]",
  'Description=Silent dotfiles sync (${SYSTEM_NAME})',
  "",
  "[Service]",
  "Type=oneshot",
  'ExecStart=${SYNC_BIN}',
  "SVC_EOF",
  '  cat > "${UNIT_DIR}/dotfiles-sync.timer" <<TMR_EOF',
  "[Unit]",
  "Description=Run dotfiles-sync every 5 minutes",
  "",
  "[Timer]",
  "OnBootSec=1min",
  "OnUnitActiveSec=5min",
  "Unit=dotfiles-sync.service",
  "",
  "[Install]",
  "WantedBy=timers.target",
  "TMR_EOF",
  "  systemctl --user daemon-reload",
  "  systemctl --user enable --now dotfiles-sync.timer",
  '  echo "Installed dotfiles-sync (systemd --user timer, every 5 min) for system=${SYSTEM_NAME}."',
  "elif command -v crontab >/dev/null 2>&1; then",
  '  (crontab -l 2>/dev/null | grep -v \'# dotfiles-sync\' || true; echo "*/5 * * * * ${SYNC_BIN} >/dev/null 2>&1 # dotfiles-sync") | crontab -',
  '  echo "Installed dotfiles-sync (cron, every 5 min) for system=${SYSTEM_NAME}."',
  "else",
  '  echo "Installed ${SYNC_BIN} and synced once. Add a periodic job to run it automatically."',
  "fi",
  "",
].join("\n");

/**
 * One-line installer for Windows PowerShell:
 *   irm https://sub.divcat.net/d/<token>/<system>/install.ps1 | iex
 */
export function renderWindowsInstallScript(baseUrl: string, token: string, system: string, label: string): string {
  const bundleUrl = `${baseUrl.replace(/\/+$/, "")}/d/${encodeURIComponent(token)}/${encodeURIComponent(system)}/bundle.tar`;
  return WINDOWS_INSTALL_TEMPLATE
    .replaceAll("__BUNDLE_URL__", psQuote(bundleUrl))
    .replaceAll("__SYSTEM_NAME__", psQuote(system))
    .replaceAll("__LABEL__", psQuote(label));
}

const WINDOWS_INSTALL_TEMPLATE = [
  "$ErrorActionPreference = 'Stop'",
  "$BundleUrl = __BUNDLE_URL__",
  "$SystemName = __SYSTEM_NAME__",
  "$Label = __LABEL__",
  "",
  "$ConfDir = Join-Path $env:USERPROFILE '.config\\dotfiles-sync'",
  "$BinDir  = Join-Path $env:USERPROFILE '.local\\bin'",
  "$SyncPs1 = Join-Path $BinDir 'dotfiles-sync.ps1'",
  "",
  "New-Item -ItemType Directory -Force -Path $ConfDir, $BinDir | Out-Null",
  "@{ bundleUrl = $BundleUrl; system = $SystemName; label = $Label } | ConvertTo-Json | Set-Content -Encoding UTF8 -Path (Join-Path $ConfDir 'config.json')",
  "",
  "@'",
  "$ErrorActionPreference = 'Stop'",
  "$ConfDir = Join-Path $env:USERPROFILE '.config\\dotfiles-sync'",
  "$ConfPath = Join-Path $ConfDir 'config.json'",
  "if (-not (Test-Path $ConfPath)) { exit 0 }",
  "$Conf = Get-Content -Raw $ConfPath | ConvertFrom-Json",
  "",
  "$EtagPath = Join-Path $ConfDir 'etag.txt'",
  "$ManagedPath = Join-Path $ConfDir 'managed.txt'",
  "$OldEtag = if (Test-Path $EtagPath) { (Get-Content -Raw $EtagPath).Trim() } else { '' }",
  "",
  '$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("dotfiles-sync-" + [System.Guid]::NewGuid().ToString(\'N\'))',
  "New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null",
  "try {",
  "  $TarPath = Join-Path $TmpDir 'bundle.tar'",
  "  $Headers = @{}",
  "  if ($OldEtag) { $Headers['If-None-Match'] = $OldEtag }",
  "  try {",
  "    $Resp = Invoke-WebRequest -Uri $Conf.bundleUrl -Headers $Headers -OutFile $TarPath -PassThru -UseBasicParsing",
  "  } catch {",
  "    $Status = $_.Exception.Response.StatusCode.value__",
  "    if ($Status -eq 304) { exit 0 }",
  "    throw",
  "  }",
  "",
  "  $Stage = Join-Path $TmpDir 'stage'",
  "  New-Item -ItemType Directory -Force -Path $Stage | Out-Null",
  "  if ((Get-Item $TarPath).Length -gt 0) {",
  "    & tar.exe -xf $TarPath -C $Stage",
  '    if ($LASTEXITCODE -ne 0) { throw "tar.exe failed with exit code $LASTEXITCODE" }',
  "  }",
  "",
  "  $OldManaged = if (Test-Path $ManagedPath) { @(Get-Content $ManagedPath | Where-Object { $_ }) } else { @() }",
  "  $NewManaged = @()",
  "  $BackupDir = $null",
  "  $StageRoot = (Resolve-Path $Stage).Path",
  "",
  "  Get-ChildItem -Path $Stage -Recurse -File | ForEach-Object {",
  "    $Rel = $_.FullName.Substring($StageRoot.Length).TrimStart('\\', '/').Replace('\\', '/')",
  "    if ($Rel.StartsWith('/') -or $Rel -match '(^|/)\\.\\.(/|$)') { return }",
  "    $NewManaged += $Rel",
  "    $Dest = Join-Path $env:USERPROFILE ($Rel.Replace('/', '\\'))",
  "    if ((Test-Path $Dest) -and ($OldManaged -notcontains $Rel)) {",
  "      if (-not $BackupDir) {",
  '        $BackupDir = Join-Path $env:USERPROFILE (".dotfiles-backup\\" + (Get-Date -Format \'yyyyMMdd-HHmmss\'))',
  "      }",
  "      $Bk = Join-Path $BackupDir ($Rel.Replace('/', '\\'))",
  "      New-Item -ItemType Directory -Force -Path (Split-Path $Bk -Parent) | Out-Null",
  "      Copy-Item -Force $Dest $Bk",
  "    }",
  "    New-Item -ItemType Directory -Force -Path (Split-Path $Dest -Parent) | Out-Null",
  "    Copy-Item -Force $_.FullName $Dest",
  "  }",
  "",
  "  foreach ($Old in $OldManaged) {",
  "    if ($NewManaged -notcontains $Old) {",
  "      $Target = Join-Path $env:USERPROFILE ($Old.Replace('/', '\\'))",
  "      if (Test-Path $Target) { Remove-Item -Force $Target }",
  "    }",
  "  }",
  "",
  "  ($NewManaged | Sort-Object) | Set-Content -Encoding UTF8 -Path $ManagedPath",
  "  $NewEtag = $Resp.Headers['ETag']",
  "  if ($NewEtag) { ($NewEtag -join '').Trim() | Set-Content -Encoding UTF8 -NoNewline -Path $EtagPath }",
  "} finally {",
  "  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $TmpDir",
  "}",
  "'@ | Set-Content -Encoding UTF8 -Path $SyncPs1",
  "",
  "# Initial sync",
  "& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $SyncPs1",
  "",
  "# Schedule silent background sync every 5 minutes (current user, no admin required)",
  '$Action = New-ScheduledTaskAction -Execute \'powershell.exe\' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$SyncPs1`""',
  "$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)",
  "$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 2)",
  'Register-ScheduledTask -TaskName \'DotfilesSync\' -Action $Action -Trigger $Trigger -Settings $Settings -Description "Silent dotfiles sync ($SystemName)" -Force | Out-Null',
  'Write-Host "Installed dotfiles-sync (Windows Scheduled Task \'DotfilesSync\', every 5 min) for system=$SystemName."',
  "",
].join("\n");
