# Agent guide

This repo renders proxy subscriptions. Read `README.md` for the architecture.

## Rules

- **Never write a secret into the repo**: no passwords, UUIDs, Reality keys/short ids, subscription
  URLs or tokens. Use `${bw:ITEM}` / `${bw:ITEM#FIELD}` references. If a needed vault item does not
  exist, say which item and field the owner must add; do not invent values.
- Code changes go through a pull request; never push to `main` directly. Merging deploys to production.
- The live config (`rules/<name>.yaml`, `base/*`, `subscriptions/<name>.yaml`) is stored in Cloudflare D1 and edited in the portal
  (versions, history, validation on save); `defaults/` only seeds an empty store. Backups land on the
  `config-backup` branch; `restore` workflow writes one back.
- Before opening a PR run `npm run check` and `npm test`. On Linux also
  `npx tsx src/cli.ts check --out out && for d in out/*/; do scripts/verify.sh "$d"; done`.
- Keep the names `Proxy` (group) and `geosite-cn` (rule set) in every rule set: `base/singbox.json` DNS refers to them.
- Subscriptions (rule set + node selection, token generated per subscription) are created in the
  portal (Subscriptions); tokens live in the bot vault as `sub-<name>` and are never written anywhere else.
- Before opening a PR touching the renderer: `npm run check` renders `defaults/` with fake secrets.
- Rules are first-match; put specific rules above broad rule sets like `geosite-cn` / `geoip-cn`.
- Code changes need tests in `test/`. Renderer changes must keep `scripts/verify.sh` passing for
  both clients.

## Common edits

- Add a server: servers live in the bot vault (items `node-*`: a share link, a Clash proxy, or the portal's JSON — sing-box outbounds import into it; there is no
  `config/nodes.yaml`); the owner adds them in the portal (Secrets → Add node: form or import). Agents never handle the
  values. Groups with a matching `include` regex pick new nodes up by name.
- Route a site: in the portal, add `{ domain_suffix: [example.com], target: GROUP }` to the rule set `rules/<name>.yaml`.
- Add a rule set: create `rule-sets/<name>.yaml` in the portal (`rule-remote` with `behavior`,
  `mihomo`, `singbox` URLs, or `rule-local` with `domain`, `domain_suffix`, `domain_keyword`,
  `ip_cidr`), then reference it by name in `rules/<name>.yaml` (`rule_set: [<name>]`). Local rule
  sets are served by the Worker at `/<token>/lists/<name>.json|.list`; clients get edits on their
  next rule-set update (saving also republishes). Inline `rule_sets:` in `rules/<name>.yaml` and
  legacy `lists/<name>.yaml` remain supported.
