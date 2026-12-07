-- Per-subscription sing-box template override (NULL inherits global default).
ALTER TABLE proxy_subscriptions ADD COLUMN singbox_template TEXT;
