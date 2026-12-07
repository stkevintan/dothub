-- Per-subscription Mihomo template override (NULL inherits global default).
ALTER TABLE proxy_subscriptions ADD COLUMN mihomo_template TEXT;
