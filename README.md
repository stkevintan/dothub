# sub-worker

A self-hosted proxy subscription & dotfiles portal written in **Rust** (`axum` + `tokio` + `rusqlite`) with a React/Monaco Web UI, published as a single GHCR container image (`ghcr.io/stkevintan/sub-worker:latest`).

One config renders live on every request to both **mihomo (Clash.Meta)** and **sing-box**; node credentials and subscription tokens are encrypted at rest in SQLite (AES-256-GCM `v1:` format, directly compatible with prior Cloudflare D1 exports).

```
Portal UI (/, password or OIDC login + HttpOnly session cookie, API under /v1/*)
        │
        ▼
  SQLite (/data/sub-worker.db: files + encrypted proxy_nodes + proxy_subscriptions)
        │
        ▼  (live render + on-demand .srs compile + local verify)
  sub-worker (Rust container with embedded sing-box & mihomo)
   ├─ GET /<token>/mihomo | /singbox
   ├─ GET /<token>/lists/<name>.srs | .json | .list
   ├─ GET /dotfiles/<token>/manifest.json | bundle.tar | install.sh | install.ps1 | raw/*
   ├─ GET /gh/<owner>/<repo>/<ref>/<path>  (disk-cached mirror)
   └─ GET /healthz
```

- **Native `.srs` compilation**: embedded `sing-box` compiles both local rule sets and single-source remote rule sets (e.g. Loyalsoldier `.txt`) to binary `.srs` on demand with disk caching (`CACHE_DIR`).
- **Instant local config verification**: `/v1/check` runs embedded `sing-box check` and `mihomo -t` directly inside the container and returns results in seconds.
- **Encrypted at rest**: `proxy_nodes.config_enc` and `proxy_subscriptions.token_enc` are encrypted with AES-256-GCM using `ENCRYPTION_KEY`.

## Deployment (Docker Compose + Caddy)

```bash
mkdir -p /opt/sub-worker/data
# Create /opt/sub-worker/.env with ENCRYPTION_KEY, ADMIN_PASSWORD, SUB_BASE_URL
docker compose pull && docker compose up -d
```

Reverse proxy with Caddy:

```caddyfile
sub.divcat.net {
    reverse_proxy 127.0.0.1:8080
}
```

### Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENCRYPTION_KEY` | Yes | — | Base64-encoded 32-byte AES-256-GCM key |
| `ADMIN_PASSWORD` | Yes | — | Portal `/` login password (empty disables auth for local dev) |
| `ADMIN_EMAIL` | No | `admin@local` | Audit author recorded on portal edits |
| `SUB_BASE_URL` | No | from request headers | Public origin used in rendered subscription & rule-set URLs |
| `PORT` | No | `8080` | HTTP listen port |
| `DATA_DIR` | No | `./data` | Directory for `sub-worker.db` and `cache/` |
| `COOKIE_SECURE` | No | `true` | Set `Secure` flag on session cookies |

## Local development

```bash
npm ci
npm run build:portal
cargo test --locked
cargo run
```

- **Subscriptions**: create/manage per-device subscriptions, filter nodes by tag/name/regex, copy
  Mihomo/sing-box links, live **Preview**, rotate tokens, and run on-demand **Check**.
- **Proxy Nodes**: add via form or paste (share links, Clash YAML, sing-box JSON), organize with
  **tags**, toggle **enabled/disabled** without deleting, and edit without ever exposing stored
  passwords/UUIDs.
- **Proxy Rules**: VS Code-style file tree for `rules/`, `rule-sets/` (`rule-local` / `rule-remote`),
  and `base/` templates, with full version history.
- **Dotfiles**: dedicated per-system tab (`common/` + `macos/` / `linux/` / `windows/` / custom
  systems), with encrypted per-machine sync tokens and one-line silent background sync installers.

## Files

| Path | What |
|---|---|
| `wrangler.toml` | Unified Cloudflare Worker config (D1 `DB`, `[assets]` from `portal/dist`, Access vars) |
| `migrations/` | D1 SQL migrations (`files`, `history`, `proxy_nodes`, `proxy_subscriptions`) |
| `defaults/` | Seed files (`rules/`, `rule-sets/`, `base/mihomo.yaml`, `base/singbox.json`) loaded into D1 on first deploy |
| `src/` | Schema, AES-256-GCM crypto (`src/crypto.ts`), link/Clash parsers, rule-set converters, renderers, CLI |
| `worker/` | Single Cloudflare Worker entrypoint: `/ui/*` (Portal), `/<token>/mihomo\|clash\|singbox`, `/<token>/lists/*`, `/gh/*` |
| `portal/` | Portal API (`portal/worker/`) and React + shadcn/ui SPA (`portal/web/`) |
| `scripts/migrate-warden-to-d1.ts` | One-time idempotent migration from Bitwarden `node-*` / `sub-token-*` + legacy D1 `subscriptions/*.yaml` into encrypted D1 tables |

- **OIDC login**: register `https://<your-domain>/auth/callback` as the Redirect URI in your identity provider (legacy `/ui/auth/callback` redirects to `/auth/callback` preserving query parameters, and `/ui` redirects to `/`).

## Commands

```sh
npm run typecheck                 # TypeScript check (worker + portal web)
npm run build:portal              # Build Portal SPA into portal/dist/ui
npm run check                     # Validate + render defaults with dummy nodes
npm test                          # Run vitest suite
```

## Setup & Secrets

1. **Cloudflare**:
   - Create a D1 database `cfg` and put its `database_id` in `wrangler.toml`.
   - Set custom domain `routes` and Cloudflare Access `[vars]` in `wrangler.toml`.
2. **GitHub Actions secrets**:
   - `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
   - `ENCRYPTION_KEY`: random secret (≥ 32 chars, e.g. `openssl rand -base64 32`) synced to the Worker and used by `verify-profile.yml`
   - `PORTAL_GITHUB_TOKEN` (optional): fine-grained GitHub PAT (`actions: write`) so the Portal's **Check** button can dispatch `verify-profile.yml`
3. Push to `main` (or run *Deploy*). Subscribe clients to `https://<domain>/<token>/mihomo` or `…/singbox`.

### One-time migration from Bitwarden/Warden

If upgrading from the older Bitwarden-backed setup:

```sh
export ENCRYPTION_KEY="..."   # same value configured on the Worker
bw list items | npx tsx scripts/migrate-warden-to-d1.ts          # dry run
bw list items | npx tsx scripts/migrate-warden-to-d1.ts --apply  # idempotent INSERT OR IGNORE into D1
```

## Dotfiles (per-system silent sync)

Edited in the portal (**Dotfiles** tab), stored in D1 with full history and nightly backups (`backup.yml`).

- **Layered by system**: put shared files under `common/` (e.g. `.gitconfig`, `.tmux.conf`) and OS-specific
  files or overrides under `macos/`, `linux/`, `windows/`, or any custom system name (e.g. `wsl`).
  When a machine syncs `<system>`, `common/` and `<system>/` are merged (`<system>/` wins on conflict).
- **One-line silent background sync**: open **Dotfiles → Sync Machines**, create a token for each machine
  (scoped to its system), and run the generated one-line installer once:
  - **macOS / Linux**: `curl -fsSL https://<domain>/d/<token>/<system>/install.sh | sh`
    (installs `~/.local/bin/dotfiles-sync`, backs up any existing unmanaged files to `~/.dotfiles-backup/`,
    and enables silent 5-minute polling via macOS `launchd` LaunchAgent or Linux `systemd --user` timer / `cron`).
  - **Windows**: `irm https://<domain>/d/<token>/windows/install.ps1 | iex`
    (installs `%USERPROFILE%\.local\bin\dotfiles-sync.ps1` with state in `%USERPROFILE%\.config\dotfiles-sync\`
    and registers a hidden 5-minute Scheduled Task `DotfilesSync`).
- **Zero-bandwidth idle polling**: `manifest.json` and `bundle.tar` support `ETag` / `If-None-Match` (`304 Not Modified`),
  so unchanged polls do no disk writes. Deleting a file in the portal automatically removes it from synced machines on the next poll.
- *(Legacy note)*: `machine/cfg` (chezmoi export via `/v1/export/dotfiles.tar`) is superseded by per-system sync; any pre-existing unlayered files remain visible and editable under **Unlayered / Legacy** in the Dotfiles tab with a one-click move to `common/`.
