<p>
  <img src="docs/assets/icon.svg" alt="DotHub" width="56" height="56" />
</p>

# DotHub

A self-hosted web portal for managing **proxy subscriptions** (Mihomo / sing-box) and **cross-platform dotfiles** in one place.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img alt="DotHub Overview" src="docs/assets/architecture-light.svg" />
</picture>

## Install

Requires Docker and Docker Compose.

**1. Download `compose.yaml`**

```bash
mkdir -p /opt/dothub/data && cd /opt/dothub
curl -fsSLO https://raw.githubusercontent.com/stkevintan/dothub/main/compose.yaml
```

**2. Create `.env`**

```env
ENCRYPTION_KEY=<run: openssl rand -base64 32>
ADMIN_PASSWORD=<your-portal-password>
SUB_BASE_URL=https://dothub.example.com
```

**3. Start DotHub**

```bash
docker compose pull && docker compose up -d
```

Put it behind HTTPS with Caddy (or any reverse proxy):

```caddyfile
dothub.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Open `https://dothub.example.com` and sign in with `ADMIN_PASSWORD`.

## Usage

### 1. Proxy Subscriptions (Mihomo & sing-box)

1. **Add Nodes** — Open **Nodes** and paste your proxy links (`vless://`, `hysteria2://`, `trojan://`, `ss://`, etc.) with optional tags like `asia`, `us`, `eu`.
2. **Create a Subscription** — Open **Subs → + New Subscription**, choose nodes by name or tags, and click **Mihomo URL**, **sing-box URL**, or **QR Code** to import into your client.

![Subscriptions](docs/assets/screenshot-subscriptions.png)

3. **Edit Routing Visually** — Click **Edit** on any subscription to drag-and-drop **Proxy Groups** and **Routing Rules** (works on desktop and mobile), then click **Check** to validate before using.

![Visual Routing Editor](docs/assets/screenshot-routing.png)

### 2. Dotfiles Sync

1. **Organize by OS Layer** — Open **Dotfiles** and place shared files under `common/` and OS-specific overrides under `macos/`, `linux/`, or `windows/`.
2. **Bootstrap Any Machine** — Open **Dotfiles → Sync Tokens → + New Token**, pick the OS layer, and run the copied one-liner on your machine (`curl | sh` on macOS/Linux or PowerShell on Windows). Files sync automatically in the background.

![Dotfiles Sync](docs/assets/screenshot-dotfiles.png)

<details>
<summary>Optional Configuration (OIDC, Port, Data Directory)</summary>

| Variable | Default | Description |
| --- | --- | --- |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | — | Enable OIDC sign-in (Logto, Entra ID, etc.); callback URL is `https://<domain>/auth/callback` |
| `OIDC_ALLOWED_EMAILS` / `OIDC_ALLOWED_SUBS` | — | Comma-separated allowlists for OIDC users (omit `ADMIN_PASSWORD` for OIDC-only mode) |
| `DATA_DIR` | `./data` | SQLite database and rule-set cache directory |
| `PORT` | `8080` | HTTP listen port |
| `COOKIE_SECURE` | `true` | Set to `false` only for plain HTTP local testing |

</details>


