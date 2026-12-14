-- Per-subscription immutable target client capabilities (JSON array of "mihomo", "singbox", "dae").
-- NULL means legacy subscription with all clients enabled.
ALTER TABLE proxy_subscriptions ADD COLUMN clients_json TEXT;
