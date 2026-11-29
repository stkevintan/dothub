# Agent guide

This repo renders proxy subscriptions. Read `README.md` for the architecture.

## Rules

- **Never write a secret into the repo**: no passwords, UUIDs, Reality keys/short ids, subscription
  URLs or tokens. Use `${bw:ITEM}` / `${bw:ITEM#FIELD}` references. If a needed vault item does not
  exist, say which item and field the owner must add; do not invent values.
- Change config through a pull request; never push to `main` directly. Merging deploys to production.
- Before opening a PR run `npm run check` and `npm test`. On Linux also
  `npm run -s render -- --out out --fake && scripts/verify.sh out`.
- Keep the names `Proxy` (group) and `geosite-cn` (rule set): `base/singbox.json` DNS refers to them.
- Rules are first-match; put specific rules above broad rule sets like `geosite-cn` / `geoip-cn`.
- Code changes need tests in `test/`. Renderer changes must keep `scripts/verify.sh` passing for
  both clients.

## Common edits

- Add a server: servers live in the bot vault as share links (items `node-*`, see `config/nodes.yaml`
  `vault_nodes`); the owner adds them in the portal (Secrets → Add node). Agents never handle the
  links. Groups with a matching `include` regex pick new nodes up by name.
- Route a site: add `{ domain_suffix: [example.com], target: GROUP }` to `config/rules.yaml` `rules`.
- Add a rule set: add it under `rule_sets` with both a mihomo (`.mrs`) and a sing-box (`.srs`) URL,
  e.g. from `MetaCubeX/meta-rules-dat` branches `meta` and `sing`.
