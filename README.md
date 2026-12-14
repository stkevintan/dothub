<p>
  <img src="docs/assets/icon.svg" alt="DotHub" width="56" height="56" />
</p>

# DotHub

A self-hosted web portal for managing **proxy subscriptions** (Mihomo / sing-box / dae) and **cross-platform dotfiles** (including OpenWrt) in one place.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img alt="DotHub Overview" src="docs/assets/architecture-light.svg" />
</picture>

## Install

Requires Docker. No `.env` file or manual secrets required — DotHub auto-generates and persists its encryption key in `/data/.encryption-key` on first start.

**Quick start (one command):**

```bash
docker run -d --name dothub -p 127.0.0.1:8080:8080 -v dothub-data:/data --restart unless-stopped ghcr.io/stkevintan/dothub:latest
```

Or with Docker Compose:

```bash
mkdir -p /opt/dothub/data && cd /opt/dothub
curl -fsSLO https://raw.githubusercontent.com/stkevintan/dothub/main/compose.yaml
docker compose up -d
```

**First-run setup:**

1. Read the one-time **Setup Token** from container logs:
   ```bash
   docker logs dothub
   ```
2. Open `http://127.0.0.1:8080` (or your HTTPS domain), paste the Setup Token, and set your admin password (stored as an Argon2id hash in SQLite; the setup endpoint disables itself permanently afterward).

Put it behind HTTPS with Caddy (or any reverse proxy — `COOKIE_SECURE=auto` and subscription URLs automatically detect `X-Forwarded-Proto`):

```caddyfile
dothub.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

## Usage

### 1. Proxy Subscriptions (Mihomo, sing-box & dae)

1. **Add Local Nodes or Remote Sources** — Open **Nodes** to paste individual proxy links (`vless://`, `anytls://`, `hysteria2://`, `trojan://`, `ss://`, etc.) with optional tags, or switch to **Remote Sources** to pull upstream Base64 / Clash YAML / sing-box subscriptions with scheduled auto-refresh, invalid/info node filtering, include/exclude regex, name prefix & regex renaming, and automatic `Subscription-Userinfo` traffic header passthrough/merging.
2. **Create a Subscription** — Open **Subs → + New Subscription**, choose nodes by name or tags, and use **Auto URL** (`/<token>`, auto-detects Mihomo, sing-box, or dae / honk-core by client `User-Agent`, or override with `?target=mihomo|singbox|dae`), **Import Clash** / **Import sing-box** one-click deep links, explicit **Mihomo URL** / **sing-box URL** / **dae URL**, or **QR Code** (responses include `Content-Disposition` so clients display the subscription name automatically).

![Subscriptions](docs/assets/screenshot-subscriptions.png)

3. **Edit Routing Visually** — Click **Edit** on any subscription to drag-and-drop **Proxy Groups** and **Routing Rules** (works on desktop and mobile), then click **Check** to validate before using.

![Visual Routing Editor](docs/assets/screenshot-routing.png)

### 2. Dotfiles Sync

1. **Organize by OS Layer** — Open **Dotfiles** and place shared files under `common/` and OS-specific overrides under `macos/`, `linux/`, or `windows/`. Use the standalone `openwrt/` layer for router configs (skips desktop `common/` inheritance and installs root-relative `/$TARGET` paths, pairing seamlessly with `luci-app-dothub-sync`).
2. **Bootstrap Any Machine** — Open **Dotfiles → Sync Tokens → + New Token**, pick the OS layer, and run the copied one-liner on your machine (`curl | sh` on macOS/Linux/OpenWrt with `uclient-fetch`/`wget` fallback, or PowerShell on Windows). Files sync automatically in the background.

![Dotfiles Sync](docs/assets/screenshot-dotfiles.png)

<details>
<summary>Optional Configuration (OIDC, Pre-configured Password, Data Directory)</summary>

| Variable | Default | Description |
| --- | --- | --- |
| `ENCRYPTION_KEY` | Auto-generated in `/data/.encryption-key` | Override the AES-256-GCM key used for nodes and tokens |
| `ADMIN_PASSWORD` | Set via web Setup Token | Pre-configure an admin password via env (skips web setup) |
| `SUB_BASE_URL` | Auto-detected from request headers | Pin the external origin used in generated subscription URLs |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | — | Enable OIDC sign-in (Logto, Entra ID, etc.); callback URL is `https://<domain>/auth/callback` |
| `OIDC_ALLOWED_EMAILS` / `OIDC_ALLOWED_SUBS` | — | Comma-separated allowlists for OIDC users (skips web setup when configured) |
| `DATA_DIR` | `./data` | SQLite database, `.encryption-key`, and rule-set cache directory |
| `PORT` | `8080` | HTTP listen port |
| `COOKIE_SECURE` | `auto` | `auto` (follows `X-Forwarded-Proto` / `SUB_BASE_URL`), `true`, or `false` |

</details>


