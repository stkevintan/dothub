# Agent guide

This repo is a self-hosted Rust proxy subscription & dotfiles service (`axum` + `rusqlite` + React portal), published to GHCR (`ghcr.io/stkevintan/sub-worker:latest`). Read `README.md` for the architecture.

## Rules

- **Never write a secret into the repo**: no passwords, UUIDs, Reality keys/short ids, subscription URLs or tokens.
- Code changes go through a pull request; never push to `main` directly. Merging builds and publishes the GHCR image.
- Live config (`rules/<name>.yaml`, `rule-sets/<name>.yaml`, `templates/*`, nodes, subscriptions, dotfiles) lives in SQLite (`DATA_DIR/sub-worker.db`) with AES-256-GCM encrypted node payloads and subscription tokens (`v1:` format, compatible with prior D1 exports); `defaults/` only seeds an empty store. Built-in base templates (`templates/base/mihomo.yaml`, `templates/base/singbox.json`) are read-only; duplicate them into custom `templates/` files and select them as global defaults or per-subscription overrides in the `Subscriptions` tab.
- Before opening a PR run `cargo clippy --all-targets -- -D warnings`, `cargo test --locked`, `npm run typecheck`, and `npm run build:portal`.
- Keep the names `Proxy` (group) and `geosite-cn` (rule set) in every routing profile: `base/singbox.json` DNS refers to them.
- Rules are first-match; put specific rules above broad rule sets like `geosite-cn` / `geoip-cn`.
- `.srs` rule-set compilation and `sing-box check` / `mihomo -t` verification run locally inside the container via embedded `sing-box` and `mihomo` binaries (with disk caching in `CACHE_DIR`).

## Common edits

- Add a server: add in the portal (`Nodes` tab: share link, Clash proxy YAML, sing-box outbound JSON, or form). Groups with a matching `include` regex pick new nodes up by name.
- Route a site: in the portal (`Proxy` tab), add `{ domain_suffix: [example.com], target: GROUP }` to `rules/<name>.yaml`.
- Add a rule set: create `rule-sets/<name>.yaml` in the portal (`rule-remote` or `rule-local`), then reference it by name in `rules/<name>.yaml` (`rule_set: [<name>]`). Local rule sets are served at `/<token>/lists/<name>.srs|.json|.list`.
