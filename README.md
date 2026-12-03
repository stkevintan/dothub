# sub-worker

A personal proxy subscription service on Cloudflare's free tier. One config in git
renders to both **mihomo (Clash.Meta)** and **sing-box**; secrets live in a
Bitwarden-compatible vault (e.g. [Warden](https://github.com/stkevintan/warden-worker)).

```
D1 config + bot vault  ──(Portal: validate → render)──▶  Workers KV  ──▶  Worker
   (portal edits)        (optional CI: deploy / Check)                    GET /<token>/mihomo
                                                                          GET /<token>/singbox
```

- **Config portal (`cfg-portal`)** validates syntax & schema on every save and syncs rendered
  subscriptions straight to `SUBS` Workers KV. Full CI publish (`deploy.yml`) is optional.
- **On-demand Check** (`verify-profile.yml`, triggered from each profile's **Check** button in the
  portal) runs the real `sing-box check` and `mihomo -t` binaries on that profile when you want
  client-binary verification.
- **The Worker (`sub-worker`)** only serves KV content to holders of a token. It never sees the vault.

## Config portal

`https://sub.divcat.net/ui` is a mobile-friendly editor for this repo (and later the dotfiles repo),
behind Cloudflare Access with Microsoft login. Code in `portal/` (Worker `cfg-portal`, reached via a
service binding from `sub-worker`); design in [`docs/portal-design.md`](docs/portal-design.md).
Its GitHub token comes from the bot-vault item `portal-github-token`; Access settings are the
`[vars]` in `portal/wrangler.toml`.

## Files

| Path | What |
|---|---|
| *(bot vault)* | Servers: items `node-*`, each holding one share link (ss, vmess, vless incl. Reality, trojan, hysteria2, tuic), added from the portal. An optional `config/nodes.yaml` can instead list nodes, airport subscriptions (mihomo only) or another `vault_nodes.prefix` |
| `defaults/rules/<name>.yaml` (seed; live copies in D1) | Rule sets: `default` (mainland direct, the rest proxied) and `blacklist` (only listed sites proxied, `final: DIRECT`). |
| *(D1)* `subscriptions/<name>.yaml` | A subscription: rule set + node selection; its token is the bot-vault item `sub-<name>`; link `https://<domain>/<token>/mihomo` or `…/singbox` |
| | Rule set contents: proxy groups (`select` / `url-test` / `fallback`, members + regex include/exclude), rule sets, rules, final |
| `defaults/base/mihomo.yaml`, `defaults/base/singbox.json` (seed; live copy in D1) | Everything else (DNS, inbounds, TUN, sniffing). Generated sections are merged in. With `final: DIRECT` the sing-box DNS rules are generated from the route rules (proxied domains: fake IP; the rest: the local server, the one without `detour`), and rule files download through `Proxy` |
| `src/` | Schema, validation, secret resolution, renderers, CLI |
| `worker/` | The Cloudflare Worker: subscriptions, public SSH keys, and a rule-file mirror at `/gh/<owner>/<repo>/<ref>/<path>` (repositories in `src/mirror.ts`); and own lists at `/<token>/lists/<name>.json|.list`; deploy renders with `SUB_BASE_URL` so clients download both directly |

## Secret references

| Reference | Value |
|---|---|
| `${bw:ITEM}` | login password of item `ITEM` |
| `${bw:ITEM#username}` / `#password` / `#notes` / `#uri` | that part of the item |
| `${bw:ITEM#FIELD}` | custom field `FIELD` |

Item names must be unique in the bot vault. `npm run refs` lists every item the config needs.

## Commands

```sh
npm run check                     # validate + render with fake secrets
npm run refs                      # vault items the config needs
npm run render -- --out out --fake && scripts/verify.sh out   # full check with real clients (Linux)
npm test
```

## First-time setup

1. **Bot vault account**: register a separate account on your Warden for automation; add the items `npm run refs` lists,
   and an item `sub-tokens` whose password (and any custom field values) are the subscription tokens
   (≥ 16 chars each, comma-separated allowed; one per device). Each deploy sets them on the Worker as `SUB_TOKENS`.
2. **Cloudflare** (`npx wrangler login`):
   - `npx wrangler kv namespace create SUBS` → put the id in `wrangler.toml`
   - set the custom domain in `wrangler.toml` `routes`
   - create an API token with *Workers Scripts: Edit*, *Workers KV Storage: Edit* and *Workers Routes / Zone: Edit* for the zone
3. **GitHub** (repository settings → Actions secrets and variables):
   - variable `BW_SERVER` (your Warden URL)
   - secrets `BW_EMAIL`, `BW_PASSWORD` (bot account), `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
4. Push to `main` (or run the *deploy* workflow). Subscribe clients to
   `https://<domain>/<token>/mihomo` or `https://<domain>/<token>/singbox`.

To revoke a link, remove its token from the `sub-tokens` vault item and run *deploy*. Secret-only changes (rotated password in the vault) need a manual *deploy* run.

## Dotfiles and SSH public keys

Edited in the portal (Files → space `dotfiles` / `ssh`), stored in D1 with history and backups
(design section 15).

**Dotfiles on a machine** (chezmoi does the applying):

1. Zero Trust → Access → Service credentials → **Service Tokens** → create one for the machine.
2. On the portal's Access application add a policy: Action **Service Auth**, Include
   **Service Token** = that token (a machine can only download `/ui/api/export/dotfiles.tar`).
3. On the machine: install chezmoi, copy `machine/cfg` into `PATH`, run `cfg init` (paste the
   token's id and secret), then `cfg diff` / `cfg sync`. Optionally run `cfg sync` from cron.

Secrets in templates come from your own vault on that machine, e.g.
`{{ (rbw "github-token").data.password }}`; they never pass through the portal.

**SSH public keys**: `keys/<group>.keys` (authorized_keys format) is published at
`https://<domain>/keys/<group>`. On a server:
`AuthorizedKeysCommand /usr/bin/curl -fsS https://<domain>/keys/servers` (with
`AuthorizedKeysCommandUser nobody`), or render `authorized_keys` from a dotfiles template.
Private keys stay in your personal Warden (SSH-key items).
