-- Inline routing YAML per subscription (nullable for backward compatibility with legacy rules/<name>.yaml).
ALTER TABLE proxy_subscriptions ADD COLUMN routing_yaml TEXT;
