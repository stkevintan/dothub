<p>
  <img src="docs/assets/icon.svg" alt="DotHub" width="56" height="56" />
</p>

# DotHub

A self-hosted **proxy subscription & dotfiles portal** packaged as a single Rust container (`axum` + `tokio` + `rusqlite`) with a React/Monaco Web UI (`ghcr.io/stkevintan/dothub:latest`).

- **Unified Proxy Subscriptions**: Manage nodes, rule sets, templates, and visual routing rules in one place; render live on every request for both **Mihomo (Clash.Meta)** and **sing-box**.
- **Native `.srs` & Instant Verify**: Embedded `sing-box` and `mihomo` binaries compile rule sets to binary `.srs` on demand (disk-cached) and validate rendered configs in seconds.
- **Per-System Dotfiles Sync**: Layer shared `common/` configs with OS-specific overrides (`macos/`, `linux/`, `windows/`, or custom), synced silently via one-line installers with `ETag` / `304` polling.
- **Encrypted & Protected**: Node credentials and subscription/dotfiles tokens are encrypted at rest in SQLite with **AES-256-GCM**; portal access is gated by **OIDC** (Logto, Entra ID, or any standard IdP) and/or password login.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img alt="DotHub Architecture" src="docs/assets/architecture-light.svg" />
</picture>

## Quick Start

```bash
mkdir -p /opt/dothub/data
cd /opt/dothub
curl -fsSLO https://raw.githubusercontent.com/stkevintan/dothub/main/compose.yaml
```

Create `.env`:

```env
ENCRYPTION_KEY=<base64-encoded 32-byte key, e.g. openssl rand -base64 32>
ADMIN_PASSWORD=<portal-login-password>
SUB_BASE_URL=https://dothub.example.com
```

Start the container:

```bash
docker compose pull && docker compose up -d
```

Reverse proxy with Caddy (or any HTTPS terminator):

```caddyfile
dothub.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENCRYPTION_KEY` | Yes | — | Base64-encoded 32-byte AES-256-GCM key for stored secrets |
| `SUB_BASE_URL` | No | request origin | Public base URL embedded in rendered subscription & rule-set links |
| `ADMIN_PASSWORD` | No | — | Password login for `/` (omit when using OIDC-only) |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | No | — | OIDC provider settings; register `https://<domain>/auth/callback` |
| `OIDC_ALLOWED_EMAILS` / `OIDC_ALLOWED_SUBS` | No | — | Comma-separated allowlists for OIDC sign-in |
| `DATA_DIR` | No | `./data` | Directory for SQLite database and rule-set cache |
| `PORT` | No | `8080` | HTTP listen port |
| `COOKIE_SECURE` | No | `true` | Set `Secure` flag on session cookies |

## Key Endpoints

| Endpoint | Purpose |
| --- | --- |
| `/` & `/v1/*` | Web Portal UI and authenticated REST API |
| `/<token>/mihomo` · `/<token>/singbox` | Live-rendered proxy subscriptions |
| `/<token>/lists/<name>.srs\|.json\|.list` | Compiled binary/text rule sets |
| `/d/<token>/<system>/install.sh\|install.ps1` | One-line silent dotfiles sync installers |
| `/gh/<owner>/<repo>/<ref>/<path>` | Disk-cached GitHub raw mirror for remote rule sets |
| `/healthz` | Health check (`200 ok`) |

## Local Development

```bash
npm ci
npm run build:portal
cargo test --locked
cargo run
```

