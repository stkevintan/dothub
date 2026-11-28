# Config Portal — PRD and design

Status: **decisions recorded (§11)**, awaiting approval to start M1.

## 1. Background

Personal configuration is being moved into git with secrets kept in Warden (a self-hosted
Bitwarden-compatible server on Cloudflare):

| What | Where | Secrets |
|---|---|---|
| Proxy servers, groups, rules (`config/`, `base/`) | `stkevintan/sub-worker` | `${bw:…}` references, filled by CI from the Warden bot account |
| Proxy secrets (passwords, tokens) | Azure Key Vault `divcat-kv` (§12) | managed from the portal |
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

## 12. Secrets on Azure Key Vault (added 2026-11-28)

### Why

The owner wants the service to manage secrets, without editing a vault by hand. Writing to the
Warden bot vault from a Worker would mean reimplementing Bitwarden client crypto; Azure Key Vault
is a managed secret store with a plain REST API, RBAC, versioning, soft delete and audit, and the
owner already has an Azure subscription. **Warden stays the personal password manager and SSH key
store; the bot account is retired.**

### Requirements

| ID | Requirement | Priority |
|---|---|---|
| S1 | Config refers to secrets as `${kv:NAME}` (Key Vault names: letters, digits, `-`) | must |
| S2 | Portal **Secrets** page: list secret names with last-updated time; set (create or new version) a value; delete (soft) | must |
| S3 | Values are **write-only** in the portal: never returned to the browser | must |
| S4 | "Missing secrets" checklist: every `${kv:…}` the config uses that does not exist in the vault, with a one-tap "set" | must |
| S5 | CI reads only the secrets the config references, without any stored password | must |
| S6 | Agents can use the same store with `az keyvault secret …` when given a role | could |

### Design

- **Vault**: `divcat-kv` (Standard tier, RBAC authorization, soft delete on), in its own resource
  group. One secret per value, e.g. `node-home-password`, `node-home-method`,
  `node-azure-password`, `sub-tokens` (comma-separated), `portal-github-token`.
- **Portal → Key Vault**: Entra app `cfg-portal` (confidential client) with role
  *Key Vault Secrets Officer* scoped to the vault only. The Worker gets a token with the
  client-credentials grant (`scope=https://vault.azure.net/.default`, cached per isolate until
  expiry) and calls the Key Vault REST API: list `/secrets`, `PUT /secrets/{name}`,
  `DELETE /secrets/{name}`. Vars: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `KEY_VAULT_URL`; secret:
  `AZURE_CLIENT_SECRET`. The role could read values, but the portal API has no route that returns
  them (S3).
- **Portal API additions**: `GET /ui/api/secrets` (names, updated, enabled),
  `PUT /ui/api/secrets/{name}` (body `{value}`), `DELETE /ui/api/secrets/{name}`. Mutations require
  the `X-Portal: 1` header; names must match `^[A-Za-z0-9-]{1,127}$`; values ≤ 25 KB.
- **CI → Key Vault**: Entra app `sub-worker-ci` with a **federated credential** for
  `repo:stkevintan/sub-worker:ref:refs/heads/main` (GitHub OIDC; no client secret) and role
  *Key Vault Secrets User* (read-only). The deploy job: `azure/login` → `npm run refs` →
  `az keyvault secret show` for each name → a JSON map piped to the renderer. Only `main`
  can read secrets.
- **Renderer**: `${kv:NAME}` replaces `${bw:ITEM#FIELD}`; the lookup is a name → value map.
  Missing names are listed in one error, as now.
- **Bootstrap**: the portal's `GITHUB_TOKEN` and `AZURE_CLIENT_SECRET` are set once with
  `wrangler secret put`; every other secret is then managed from the portal.

### Security

| Threat | Mitigation |
|---|---|
| Portal compromise reads secrets | No read route in the API; the client secret lives only as a Worker secret and is rotated before expiry |
| CI token misuse from a PR branch | The federated credential trusts only `refs/heads/main` |
| Accidental deletion | Soft delete (90 days) and versioning |
| Wider Azure access | Roles scoped to the single vault, not the subscription |

### Milestone

**MS — Secrets** (before M2): Key Vault and Entra apps (via `az`), renderer and CI switched to
`${kv:…}`, portal Secrets page with the missing-secrets checklist. Done when the owner sets the
node secrets and `sub-tokens` from a phone and the first real deploy publishes both links.
