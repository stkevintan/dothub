# Config Portal — PRD and design

Status: **decisions recorded (§11)**, awaiting approval to start M1.

## 1. Background

Personal configuration is being moved into git with secrets kept in Warden (a self-hosted
Bitwarden-compatible server on Cloudflare):

| What | Where | Secrets |
|---|---|---|
| Proxy servers, groups, rules (`config/`, `base/`) | `stkevintan/sub-worker` | `${bw:…}` references, filled by CI from the Warden bot account |
| Proxy secrets (passwords, tokens) | Warden bot account (§12) | managed from the portal |
| Dotfiles, shell config | `stkevintan/dotfiles` (chezmoi, planned) | chezmoi `rbw` templates pointing at Warden |
| SSH keys | Warden (personal account), used by an SSH agent | never in git |

Today these files can only be changed by cloning the repos, using GitHub's web editor, or asking
an agent. None of these is pleasant on a phone.

## 2. Goals

1. **One place to view and edit** every config file above, from a desktop or a phone browser.
2. **Sign in with a Microsoft account**; nobody else gets in.
3. **Syntax highlighting and immediate feedback**: YAML/JSON/shell highlighting, and for proxy
   config the same validation CI runs, plus a preview of the rendered mihomo and sing-box output.
4. **Same safety as today**: every change is a git commit, reviewable and revertible; merging to
   `main` remains the only way to deploy.
5. **Never expose a secret**: the portal shows and writes only `${bw:…}` references.

### Non-goals (v1)

- Editing secret values: done in the Bitwarden apps against Warden.
- Managing SSH keys: they stay in Warden and the SSH agent.
- Real-time collaboration, offline editing, arbitrary repos, creating new repos.
- Replacing GitHub for code review: the portal opens a PR and links to it.

## 3. Users and use cases

Single owner (you), possibly a second account later. Agents keep using git directly; the portal's
API can be reused by agents later (see §10).

| # | Use case | Device |
|---|---|---|
| U1 | Add a new proxy server from a phone, check it renders, open a PR | phone |
| U2 | Route a site through a different group (`rules.yaml`) | phone/desktop |
| U3 | Look at the exact mihomo / sing-box config clients receive (secrets masked) | either |
| U4 | Edit `.zshrc` or another dotfile, commit | desktop/phone |
| U5 | See what is pending: open PRs from the portal or agents, their CI status | phone |

## 4. Requirements

### Functional

| ID | Requirement | Priority |
|---|---|---|
| F1 | Sign in with a Microsoft account; only allow-listed emails get in | must |
| F2 | File tree of the configured repos and paths (`sub-worker`: `config/`, `base/`; `dotfiles`: all) | must |
| F3 | Editor with highlighting for YAML, JSON/JSONC, shell, TOML, plain text; chezmoi `*.tmpl` highlighted by the underlying file type | must |
| F4 | Proxy config: live validation (schema + cross-references) with errors listed and, where the YAML position is known, marked on the line | must |
| F5 | Proxy config: live preview of rendered mihomo YAML and sing-box JSON with fake secrets | must |
| F6 | Secret lint: block saving `config/` files that contain raw-looking secrets (UUIDs, Reality keys, `password:` values not written as `${bw:…}`) | must |
| F7 | Save: review a diff of every changed file, enter a message, then **commit to a new branch and open a PR** (default) or commit directly to `main` (per-repo setting) | must |
| F8 | Edit several files and save them as one commit | should |
| F9 | Conflict detection: refuse to save if the file changed on the base branch since it was opened; offer reload | must |
| F10 | List open PRs with CI status and a link to GitHub; continue editing a PR's branch | should |
| F11 | Show which `${bw:…}` items the config needs (`npm run refs`) so they can be added in Warden | should |
| F12 | Local drafts survive a page reload (browser storage) | could |

### Non-functional

- **Mobile first**: usable at 360 px width; touch selection works; on-screen keyboard does not
  cover the toolbar; files open in ≤ 2 taps.
- **Fast**: first load ≤ 300 KB gzipped JS; opening a file ≤ 1 s on 4G.
- **Free**: runs on Cloudflare free tier (Workers, Access ≤ 50 users) and GitHub free.
- **Secure**: see §7.

## 5. UX

```
Phone                                   Desktop
┌──────────────────────────┐            ┌────────────┬─────────────────────────┬──────────────┐
│ ☰  config/nodes.yaml  ●  │            │ Files      │ Editor (tabs)           │ Problems /   │
├──────────────────────────┤            │ sub-worker │                         │ Preview      │
│                          │            │  config/   │                         │ (mihomo |    │
│   editor                 │            │  base/     │                         │  sing-box)   │
│                          │            │ dotfiles   │                         │              │
├──────────────────────────┤            │  …         │                         │              │
│ ⚠ 2 problems   Preview   │            ├────────────┴─────────────────────────┴──────────────┤
│ [ Undo ] [ Find ] [Save] │            │ status: branch main · 1 changed file · ✓ valid      │
└──────────────────────────┘            └─────────────────────────────────────────────────────┘
```

- Phone: file tree in a drawer (☰); Problems and Preview as bottom sheets; a fixed toolbar above
  the keyboard (Undo, Redo, Find, Indent/Outdent — hard to type on phones — and Save).
- `●` marks unsaved changes. Save opens a full-screen diff (side by side on desktop, unified on
  phone), a message field and "Open PR" / "Commit to main".
- After a PR is opened: link to it and its CI status; the edited files stay open on that branch.
- Dark/light follows the system.

## 6. Architecture

```
Browser (SPA)                            Cloudflare (sub.divcat.net)                               GitHub
┌───────────────────────────┐   HTTPS    ┌──────────────────────────────┐  REST   ┌──────────────┐
│ Preact + CodeMirror 6     │──────────▶ │ Access (Microsoft login)     │         │ sub-worker   │
│ renderer (shared TS) runs │            │   ↓ signed JWT               │────────▶│ dotfiles     │
│ validation + preview      │◀────────── │ sub-worker ─/ui→ cfg-portal  │         │ (PRs, CI)    │
└───────────────────────────┘            │  static assets + /api/*      │         └──────────────┘
                                         │  secret: GITHUB_TOKEN        │
                                         └──────────────────────────────┘
```

### 6.1 Hosting

- **One hostname**: the portal lives at **`https://sub.divcat.net/ui`**, next to the subscription
  links `https://sub.divcat.net/<token>/…`.
- Code stays in a **separate Worker `cfg-portal`** (this repo, `portal/`, deployed by the same CI)
  with no KV binding, so a portal bug cannot read rendered subscriptions.
- `sub-worker` keeps the custom domain and forwards every request under `/ui` to `cfg-portal`
  through a **service binding** (a few lines; no network hop, `cfg-portal` has no public route of
  its own). Tokens are ≥ 16 characters, so `/ui` can never collide with a subscription path.
- Static assets via Workers Static Assets under `/ui/`; API routes under `/ui/api/*`.

### 6.2 Authentication — Cloudflare Access

- An Access application covers the **path** `sub.divcat.net/ui` (and everything below it); policy:
  allow the listed emails. Subscription paths stay outside Access, because clients cannot sign in.
- Identity provider: **Microsoft** (§11.1):
  **Generic OIDC** against the consumer endpoint
  (`https://login.microsoftonline.com/consumers/v2.0`) for a personal Microsoft account, with an
  app registration in the Azure portal (free). (The Entra ID connector would be for work/school
  accounts; not used.)
- Defense in depth: the Worker verifies the `Cf-Access-Jwt-Assertion` JWT (signature from the
  team's `/cdn-cgi/access/certs`, `aud` = the application's tag, expiry) and re-checks the email
  against `ALLOWED_EMAILS`. Requests without a valid JWT get 403 even if Access were misconfigured.
- No sessions, passwords or OAuth code of our own.

### 6.3 GitHub access

- A **fine-grained personal access token** limited to `sub-worker` and `dotfiles`, permissions
  *Contents: read/write*, *Pull requests: read/write*, *Metadata: read*, *Commit statuses / Checks:
  read*. Stored as Worker secret `GITHUB_TOKEN`; never sent to the browser.
- Later option: a GitHub App (short-lived installation tokens, no expiry to manage).
- Commits: author = the signed-in user's name/email from Access; committer = the token owner.
  The PR body records "via cfg-portal".

### 6.4 API (Worker)

All JSON; all mutating requests require header `X-Portal: 1` (blocks cross-site form posts) and a
valid Access JWT.

| Method | Path | Purpose |
|---|---|---|
| GET | `/ui/api/repos` | configured repos, editable paths, default save mode |
| GET | `/ui/api/tree?repo&ref` | file list (filtered to editable paths) |
| GET | `/ui/api/file?repo&path&ref` | content + blob sha |
| POST | `/ui/api/commit` | `{repo, base, files:[{path, content, sha}], message, mode: "pr" \| "direct"}` → creates one commit via the Git Data API (blobs → tree → commit), then a branch `portal/<date>-<slug>` + PR, or fast-forwards `main`. 409 if any `sha` no longer matches (F9) |
| GET | `/ui/api/prs?repo` | open PRs with check status |

Server-side checks on `/ui/api/commit`: path is inside an editable path; size ≤ 256 KB per file;
for `sub-worker` `config/`, the secret lint (F6) runs again on the server.

### 6.5 Validation and preview in the browser

- The existing renderer (`src/schema.ts`, `src/secrets.ts`, `src/render/*`) is shared with the
  SPA. Needed refactor: remove the Node `Buffer` use in `shapeFakes` (use `btoa`/`Uint8Array`).
- On each edit (debounced 300 ms) the SPA renders with fake secrets: errors go to Problems; the
  outputs go to Preview. Zod paths are mapped to YAML line numbers via the `yaml` library's
  document positions so errors can be marked in the editor.
- The real check (with secrets, plus `sing-box check` / `mihomo -t`) remains CI's job; the PR shows
  its status.

### 6.6 Editor

- **CodeMirror 6** rather than Monaco: Monaco does not support mobile browsers officially (touch
  selection and IME are unreliable); CodeMirror 6 is built for touch and is ~5× smaller.
- Packages: `@codemirror/lang-yaml`, `lang-json`, `legacy-modes` (shell, TOML), `lint`, `search`,
  `merge` (diff view).
- UI framework: **Preact** + Vite (small bundle).

## 7. Security

| Threat | Mitigation |
|---|---|
| Someone else reaches the portal | Access in front; Worker re-verifies JWT and email allowlist |
| A path variant (`/UI`, `//ui`, `/ui%2F…`) slips past the path-scoped Access app | `sub-worker` forwards only exact `/ui` or `/ui/…`; everything else is the subscription handler (404 without a token). `cfg-portal` rejects any request without a valid JWT regardless of path |
| Portal leaks proxy secrets | It never has them: repos contain only references; the Worker has no vault or KV access |
| Secret pasted into a config by mistake | Secret lint in the browser and on the server (F6); CI also fails on unknown refs |
| GitHub token theft | Token only in a Worker secret, scoped to two repos; rotate in GitHub; option to move to a GitHub App |
| CSRF | Access cookie is SameSite; mutating API requires custom header; JSON-only |
| Bad config reaches clients | Default save mode is PR; deploy only on merge after CI renders and checks with real clients |
| Lost history | Every change is a git commit |

## 8. Repository layout (planned)

```
portal/
  worker/        # API + JWT verification
  web/           # Preact SPA, CodeMirror setup
  wrangler.toml  # cfg-portal: assets, no public route (reached via sub-worker service binding)
src/             # shared renderer (made browser-safe)
docs/portal-design.md
```

## 9. Milestones

| M | Scope | Done when |
|---|---|---|
| M1 | Access + Microsoft login, `/ui` forwarding, Worker with JWT check, read-only tree and editor | you can open `sub.divcat.net/ui` on the phone and read `nodes.yaml` |
| M2 | Live validation + preview for proxy config, secret lint | errors and rendered output update as you type |
| M3 | Diff, save as PR or direct commit, conflict detection, PR list | U1, U2 work end to end from a phone |
| M4 | Add the dotfiles repo once the owner has created it | U4 works |

Tests: unit tests for the API (JWT verification with test keys, path filtering, commit building,
conflict), renderer tests already exist; a Playwright smoke test at phone and desktop sizes.

## 10. Future

- **MCP / agent access**: expose the same API to agents through an Access *service token*, so an
  agent can read files, validate and open PRs without a GitHub token of its own.
- GitHub App instead of a PAT.
- Show which nodes are reachable (health) next to `nodes.yaml`.

## 11. Decisions

1. **Microsoft account**: personal → Access *generic OIDC* identity provider against the consumer
   endpoint, with an app registration in the Azure portal.
2. **Save mode**: default **PR**; direct commit to `main` stays available as an explicit choice
   in the save dialog.
3. **Dotfiles**: no repo yet; the owner creates it later. The portal reads its repo list from
   configuration, so M4 is just adding the repo once it exists.

## 12. Secrets managed from the portal, stored in Warden (added 2026-11-29)

### Why

The owner wants the service to manage secrets instead of editing a vault by hand, and keeps
Warden (the self-hosted Bitwarden-compatible server at `vault.divcat.net`) as the store.
Azure Key Vault was considered and dropped (owner's choice: one secret store, already running,
free). Secrets live in the **bot account** `bot@divcat.net`; the owner's personal vault is a
different account with different keys and is never touched.

### Requirements

| ID | Requirement | Priority |
|---|---|---|
| S1 | Config keeps referring to secrets as `${bw:ITEM}` / `${bw:ITEM#FIELD}` | must |
| S2 | Portal **Secrets** page: list bot-vault items (name, fields, last updated); create an item; set or rotate its password or a custom field; delete (to trash) | must |
| S3 | Values are **write-only** in the portal: never returned to the browser | must |
| S4 | "Missing secrets" checklist: every `${bw:…}` the config uses that is absent from the vault, with a one-tap "set" | must |
| S5 | "Generate" button for tokens (e.g. `sub-tokens`), generated in the Worker so the value is never shown | should |
| S6 | Items written by the portal are normal Bitwarden items: CI reads them with `bw`, and they open in any Bitwarden app | must |

### How a Worker writes to an end-to-end encrypted vault

Warden never sees plaintext; clients encrypt. So the portal Worker acts as a minimal Bitwarden
client:

- **Bootstrap (CI, once per bot password change)**: CI already has `BW_EMAIL`/`BW_PASSWORD`. A
  `portal-bootstrap` step runs the expensive KDF (PBKDF2-SHA256, the account's iterations) off
  the Worker, then sets two portal Worker secrets:
  - `BW_LOGIN_HASH`: the master-password hash used by the `password` grant (lets the Worker log
    in, but cannot decrypt anything);
  - `BW_USER_KEY`: the account's 64-byte symmetric user key (32 B AES + 32 B HMAC), decrypted
    from the account's protected key.
  Free Workers have 10 ms CPU per request; with these two values the Worker never runs the KDF.
- **Login**: `POST /identity/connect/token` with `grant_type=password` and `BW_LOGIN_HASH`;
  the access token is cached per isolate until it expires (Warden rate-limits logins to 5/min).
- **Write**: encrypt name, password and custom fields as Bitwarden *type 2* cipher strings
  (`2.<iv>|<ct>|<mac>`: AES-256-CBC + HMAC-SHA256 with the user key; WebCrypto, microseconds)
  and send `POST /api/ciphers` (create) or `PUT /api/ciphers/{id}` (update); delete =
  `PUT /api/ciphers/{id}/delete` (soft, to trash).
- **List**: `GET /api/sync?excludeDomains=true`, decrypt **names and field names only** for the
  list; values are not decrypted except to update an item in place (the update re-sends the
  whole item).
- **CI** is unchanged: `bw` reads the same items.

### Portal API additions

`GET /ui/api/secrets` (items: id, name, field names, updated), `PUT /ui/api/secrets/{name}`
(body `{field?: string, value?: string, generate?: {length}}`; creates the item if missing),
`DELETE /ui/api/secrets/{name}`. Mutations require `X-Portal: 1`; item and field names
`^[A-Za-z0-9._-]{1,64}$`; values ≤ 10 KB.

### Security

| Threat | Mitigation |
|---|---|
| Portal compromise reads secrets | It can decrypt the **bot** vault (same exposure as CI today); no API route returns values; the personal vault is out of reach (different keys) |
| `BW_USER_KEY` / `BW_LOGIN_HASH` leak | Worker secrets only, never in git or the browser; changing the bot master password invalidates both, then CI re-bootstraps |
| Corrupting items | Updates re-encrypt the full item; tests round-trip against `bw`-compatible encryption vectors; Warden keeps deleted items in trash |
| Warden API drift | Warden is the owner's own project; the client uses only create/update/delete/sync |

### Milestone

**MS — Secrets** (before M2): CI bootstrap step, Worker Bitwarden-lite client (login, cipher
string encrypt/decrypt, create/update/delete/sync), Secrets page with the missing-secrets
checklist and "generate". Done when the owner sets the node secrets and `sub-tokens` from a phone
and the first real deploy publishes both subscription links.

### Nodes as share links (added 2026-11-29)

Whole nodes live in the bot vault, not in git: every item named `node-*` holds one standard
share link (`ss://`, `trojan://`, `vless://`, `vmess://`, `hysteria2://`, `tuic://`) in its
password field; `config/nodes.yaml` only says `vault_nodes: { prefix: node- }`. The portal's
**Add node** parses a pasted link (`src/links.ts`), shows type/server/port, and stores it;
`GET /ui/api/nodes` lists summaries without credentials. Deploy collects the items, parses them,
and validates the result with sing-box and mihomo as before. Trade-off: node changes have no git
history or PR review (Bitwarden keeps password history).

### Publishing (added 2026-11-29)

Every change in the Secrets page (node added or removed, value set or deleted) starts the
`deploy` workflow on `main` (`workflow_dispatch`; the portal token needs **Actions: read and
write**). The portal checks format when saving (share links parse, names valid); CI renders and
checks with real sing-box and mihomo before publishing, so a bad change leaves the live
subscriptions as they were. The Secrets page shows the latest run and has **Publish now**.

## 13. Config stored on Cloudflare, backed up by GitHub Actions (2026-11-29)

### Why

Editing through GitHub (a contents API call per file, PRs per change) is slow and heavy for a
personal config. Like warden-worker, the data should live in Cloudflare storage next to the
Workers, with GitHub Actions only taking backups. **Code** (renderer, Workers, CI) stays in git;
**config data** (rules, base configs, later dotfiles) moves to D1.

### Requirements

| ID | Requirement | Priority |
|---|---|---|
| C1 | Config files live in a D1 database; the portal reads and writes them directly (no GitHub on the edit path) | must |
| C2 | Edit in the portal and save; format is checked on save (YAML/JSON parse; for the proxy space the full schema and cross-reference validation with fake secrets) | must |
| C3 | Every save keeps a version: history per file, view any version, restore one | must |
| C4 | Concurrent edits: saving over a newer version is refused (optimistic locking) | must |
| C5 | Publishing is unchanged (§12): a save starts the deploy workflow, which reads the config from D1, renders, checks with real sing-box and mihomo, publishes | must |
| C6 | Daily backup by GitHub Actions, plus one after every publish | must |
| C7 | Restore from a backup with one workflow run | must |
| C8 | Multiple "spaces": `proxy` now (rules.yaml, base/mihomo.yaml, base/singbox.json), `dotfiles` later | should |

### Storage

D1 database `cfg-portal` bound to the portal Worker:

```sql
CREATE TABLE files (
  space TEXT NOT NULL, path TEXT NOT NULL,
  content TEXT NOT NULL, version INTEGER NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  PRIMARY KEY (space, path)
);
CREATE TABLE file_versions (          -- append-only history (C3)
  space TEXT NOT NULL, path TEXT NOT NULL, version INTEGER NOT NULL,
  content TEXT, deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  PRIMARY KEY (space, path, version)
);
```

Saves are one D1 batch (update `files` where `version = :base`, insert into `file_versions`).
History is pruned to the last 100 versions per file. Free-tier limits (5 GB, 5M reads/day) are
far above what this needs. Config files hold no secrets (§12: secrets and nodes are in Warden).

### Portal API (replaces the GitHub-backed file routes)

| Method | Path | Purpose |
|---|---|---|
| GET | `/ui/api/spaces` | spaces and their files' paths |
| GET | `/ui/api/files?space=` | every file with content and version (one request) |
| PUT | `/ui/api/files?space=&path=` | `{content, baseVersion}` → validate (C2) → save; 409 on version conflict; starts publish |
| DELETE | `/ui/api/files?space=&path=` | delete (kept in history) |
| GET | `/ui/api/history?space=&path=` | versions (who, when) |
| GET | `/ui/api/history/content?space=&path=&version=` | one version |
| POST | `/ui/api/restore?space=&path=&version=` | save that version as the newest |

The editor becomes editable (this replaces M3's "save as PR"): Save shows a diff against the
stored version, then saves.

### Publishing (CI)

The deploy workflow gets the config from D1 instead of the checkout:
`wrangler d1 execute cfg-portal --remote --json --command "SELECT path, content FROM files WHERE space='proxy'"`
→ writes `config/` and `base/` in the runner → renders and checks as today.

### Backup and restore

- **backup** workflow: daily 04:00 UTC, after each successful publish, and on demand. Exports
  the `proxy` (and later `dotfiles`) space as plain files and commits them to a backup location
  (see open question) with the message "backup <time>", so history and diffs come for free.
  Also stores the full `wrangler d1 export` SQL dump next to them.
- **restore** workflow (manual, input: backup commit or date): replays the SQL dump into D1.
- D1 Time Travel (30 days on the free plan) remains the first line for "undo the last hour".
- Like warden-worker notes: GitHub disables cron workflows after 60 days without commits; the
  backup commits themselves keep the repository active.

### Migration

1. Create the D1 database and tables (migration in `portal/migrations/`).
2. Seed it from the current `config/rules.yaml`, `base/mihomo.yaml`, `base/singbox.json`.
3. Switch the portal and CI to D1; remove those files from the repository (kept as
   `defaults/` only to seed a fresh install).

### Security

| Threat | Mitigation |
|---|---|
| Config tampering | Only the portal Worker (behind Access, JWT re-checked) and CI (API token) can write D1; every change records the Access email |
| Bad config published | Unchanged: CI checks with real clients before publishing; the live subscription stays otherwise |
| Data loss | D1 Time Travel + daily and per-publish backups outside Cloudflare (GitHub) |
| Backup leaks | Backups contain no secrets (those live in Warden); stored in a private location |

### Decision

Backups go to the `config-backup` branch of this (private) repository.

## 14. Multiple subscriptions (2026-11-29)

### Why

One rule set and one node list produce one subscription. The owner wants several: each picks a
rule set and a selection of nodes, and gets its own link. Tokens are not a setting: a token is
generated when a subscription is created.

### Model

| Thing | Where | Example |
|---|---|---|
| Rule sets | D1 `rules/<name>.yaml` (was `config/rules.yaml`) | `rules/default.yaml`, `rules/global.yaml` |
| Base client configs | D1 `base/mihomo.yaml`, `base/singbox.json` (shared) | |
| Subscriptions | D1 `subscriptions/<name>.yaml` | see below |
| Subscription tokens | Warden bot vault item `sub-<name>` (password) | generated, 32 letters/digits |
| Nodes | Warden items `node-*` (unchanged) | |

```yaml
# subscriptions/phone.yaml
rules: default          # rules/default.yaml
nodes:                  # optional; default = all nodes
  names: [Home, Azure]  # explicit picks
  include: "HK|JP"      # and/or a regex
  exclude: "test"
```

Groups in the rule set (`include: ".*"` etc.) match only the subscription's selected nodes.

### Links and access

`https://sub.divcat.net/<token>/mihomo` (alias `/clash`) and `/<token>/singbox`. The token alone
selects the subscription. The subscription Worker keeps only `sha256(token) → name` in KV
(`t:<hash>`) and the rendered configs (`s:<name>:mihomo`, `s:<name>:singbox`); no token is
stored in plain text on Cloudflare, in D1 or in backups. Regenerating a token (portal) replaces
the vault item; the next publish replaces the mapping, so the old link stops working.

### Publishing

CI renders every subscription that has a token, checks each with real sing-box and mihomo,
then publishes the ones that pass (a failing one keeps its previous version and the run is
marked failed with its name). Mappings for deleted subscriptions or old tokens are removed.

### Portal

- **Subscriptions** list: name, rule set, matched nodes, the two links (copy), Edit,
  Regenerate token, Delete; **New subscription** form (name, rule set, node checkboxes, optional
  regex) with a live preview of the matched nodes.
- API: `GET /ui/api/subscriptions`, `POST /ui/api/subscriptions` (create: writes the D1 file and
  the vault token), `PUT /ui/api/subscriptions/<name>`, `DELETE …/<name>`,
  `POST …/<name>/token` (regenerate). Every change starts a publish.
- The `sub-tokens` item and its "Missing" entry are gone.

### Migration

D1 migration renames `config/rules.yaml` → `rules/default.yaml` (files and history). Existing
links (`SUB_TOKENS`) stop working; nothing was published with them yet.

## 15. Dotfiles and SSH keys (2026-11-29)

### Dotfiles

- **Storage**: a `dotfiles` space in D1 (versions, history, validation by syntax, backups to
  `config-backup` under `dotfiles/`), edited in the portal like the proxy config. Files use
  **chezmoi** source names (`dot_zshrc`, `private_dot_ssh/config.tmpl`, `run_once_*.sh`, …).
- **Applying on machines**: chezmoi does the work (templates per OS/host, permissions, diff,
  secrets). A small script `cfg` (in this repo, `machine/cfg`) installs once per machine:
  - `cfg sync`: download the dotfiles space as a tar archive from the portal into chezmoi's
    source directory, then `chezmoi apply`; `cfg diff`: download and `chezmoi diff` only.
  - Machine identity: a Cloudflare Access **service token** per machine (Access policy
    "Service Auth"), sent as `CF-Access-Client-Id/Secret`. The portal accepts service tokens on
    `GET /ui/api/export/dotfiles` only. Revoke one machine by deleting its service token.
- **Secrets in dotfiles**: templates read them on the machine from the owner's **personal**
  Warden (`{{ (rbw "github-token").data.password }}`); the portal, D1 and backups never hold them.
- Portal: the Files page gets a space switcher (proxy / dotfiles), **New file** and **Delete**.

### SSH keys

- **Private keys** live in the owner's personal Warden as SSH-key items (Warden supports item
  type 5; Bitwarden apps generate and import them). They never reach the portal, D1 or git.
- **Public keys** are managed in the portal (D1 `ssh/<group>.keys`, authorized_keys format with
  comments) and published at `https://sub.divcat.net/keys/<group>` (plain text, like
  github.com/<user>.keys) for `AuthorizedKeysCommand` or a dotfiles template.
- **`warden-ssh-agent`** (in the bitwarden-sdk repository, using the SDK; the SDK gains SSH-key
  item support): an ssh-agent that unlocks the personal vault locally and keeps keys in memory.
  - **Personal socket**: all SSH keys; optional confirmation per signature on the terminal/desktop;
    locks after idle time.
  - **Agent socket**: only keys whose item has custom field `agent = true`; per key a host
    allow-list (field `agent_hosts`, host-key fingerprints or names), enforced with the
    `session-bind@openssh.com` extension (OpenSSH ≥ 8.9); optional approval per signature; every
    signature logged (key, host, time). Closing the socket or removing the field revokes access.
- **Skill** `warden-ssh` (workspace skill, after the agent exists): how agents use the agent
  socket (`SSH_AUTH_SOCK`, `ssh-add -L`), allowed hosts, and the rules (never export keys, report
  refusals instead of retrying around them).

### Milestones

| M | Scope |
|---|---|
| D1 | Dotfiles space, New/Delete file in the portal, export endpoint with service tokens, `cfg` script |
| S1 | Public keys page and `/keys/<group>` |
| S2 | SDK SSH-key items; `warden-ssh-agent` with personal and agent sockets, host allow-list, log |
| S3 | `warden-ssh` skill |

## 16. Rule store (2026-12-01)

### Why

Rule files came from GitHub only, downloaded by clients through a proxy node. Two problems:
clients could not start when the first node did not work (rule files must load before url-test
has picked a node), and there was nowhere to keep your own lists (sites to proxy, block or send
direct) other than long `domain_suffix` arrays in each rule set.

### Model

- **Mirror** (PR #13): the Worker serves rule files of a few GitHub rule repositories at
  `/gh/<owner>/<repo>/<ref>/<path>` (allowlist in `src/mirror.ts`), cached a day. Published
  configs point there and download directly from the subscription domain.
- **Unified rule sets** (`rule-sets/<name>.yaml` in the `proxy` space, edited in the portal with
  history and validation on save):
  - `type: local` (`rule-local`): your own domains/IPs/process names (`domain_suffix`, `domain`,
    `domain_keyword`, `domain_regex`, `ip_cidr`, `process_name`), or pasted native Clash
    (`payload:` YAML / plain classical or domain lines) / sing-box source JSON, served dynamically
    by the Worker in both formats:

    ```yaml
    # rule-sets/my-proxy.yaml
    type: local
    domain_suffix: [example.com, foo.org]
    domain: [api.bar.com]
    domain_keyword: [tracker]
    ip_cidr: [203.0.113.0/24]
    ```

  - `type: remote` (`rule-remote`): upstream `mihomo` and/or `singbox` URLs shared across all
    routing profiles (mirrored through `/gh/...` automatically on publish). Providing only one
    side (text/yaml Clash source or `.json` sing-box source) auto-converts on the fly for the
    other client via `/<token>/lists/<name>.json|.list`; `Loyalsoldier/clash-rules` `.txt` files
    are recognized as `format: yaml`, and `behavior` supports `domain`, `ipcidr`, and `classical`.
    Binary `.mrs`/`.srs` URLs still require the matching URL on the other side:

    ```yaml
    # rule-sets/gfw.yaml
    type: remote
    behavior: domain
    mihomo: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/gfw.mrs
    singbox: https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs
    ```

  Name: `[a-z0-9][a-z0-9-]*`.
- Routing profiles (`rules/<name>.yaml`) reference shared rule sets directly by filename without
  repeating `rule_sets:` blocks (inline `rule_sets:` and legacy `lists/<name>.yaml` remain
  supported for backwards compatibility):

  ```yaml
  rules:
    - { rule_set: [my-proxy], target: Proxy }
  ```

  Validation: every referenced rule set must exist; deleting or renaming a rule set used by any
  `rules/*.yaml` is refused with 422.

### Serving

- The Worker serves `type: local` rule sets from D1 (read-only, as for SSH keys), **behind the
  subscription token**, so only clients with a subscription can read them:
  - `/<token>/lists/<name>.json`: sing-box rule-set source format (`{"version": 3, "rules":
    [{domain_suffix: […], …}]}`)
  - `/<token>/lists/<name>.list`: mihomo `classical` text (`DOMAIN-SUFFIX,example.com`, …)
- Dual-source `type: remote` rule sets return 404 on `/<token>/lists/...`; single-source remote
  rule sets serve the missing client's format (`.json` for `mihomo`-only, `.list` for
  `singbox`-only) by fetching and converting the upstream source with Cloudflare edge caching.
- The renderer turns local rule sets into those URLs (sing-box `format: source`, mihomo
  `behavior: classical`, `format: text`), downloaded directly. Publishing needs the token, which
  `render-all` already reads; `check` renders with a placeholder token.
- The list contents come from D1 on every download, so clients pick up an edit on their next
  rule-set update (sing-box and mihomo refresh remote rule sets daily; restart or update to force
  it). `cache-control: max-age=300`. Saving a rule set also republishes (as every save in the space
  does), which matters when a local rule set switches between domain-only and containing IP ranges:
  only domain-only rule sets take part in blacklist-mode sing-box DNS, and that is decided when
  rendering.

### Portal

- VS Code-style shell: a leftmost Activity Bar switches between **Proxy Config**, **Subscriptions**,
  **Secrets**, and other spaces (`dotfiles`, `ssh`); full-page views (`Subscriptions`, `Secrets`)
  hide the file sidebar on desktop.
- In **Proxy Config**, the explorer is split into three collapsible sections, each with its own
  focused create action (opening a single-purpose sheet without a mixed preset picker):
  - **ROUTING** (`rules/*.yaml`, `+ Route`, with optional copy-from)
  - **RULE SETS** (`rule-sets/*.yaml` and legacy `lists/*.yaml`, `+L` local / `+R` remote, with
    `local` / `remote` badges)
  - **TEMPLATES** (`base/*`, `config/*`, collapsed by default, `+`)
- `subscriptions/` is managed exclusively in the **Subscriptions** view and hidden from the file
  explorer; per-file rename (`✎`) and delete (`🗑`) stay on each row.
- Seed: `defaults/rule-sets/` contains the shared remote rule sets (`private`, `ads`, `geosite-cn`,
  `geoip-cn`, `tld-not-cn`, `gfw`, `telegram-ip`) plus `my-proxy.yaml`.

### Not in scope

Editing upstream lists (e.g. removing one domain from `gfw`): add an own list with a rule above
it instead (first match wins), e.g. `{ rule_set: [my-direct], target: DIRECT }` before `gfw`.
