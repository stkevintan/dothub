CREATE TABLE IF NOT EXISTS remote_subscriptions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  url_enc TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  refresh_interval_secs INTEGER NOT NULL DEFAULT 21600,
  user_agent TEXT,
  filter_invalid INTEGER NOT NULL DEFAULT 1,
  include_pattern TEXT,
  exclude_pattern TEXT,
  rename_prefix TEXT,
  rename_pattern TEXT,
  rename_replacement TEXT,
  nodes_enc TEXT NOT NULL DEFAULT '',
  node_count INTEGER NOT NULL DEFAULT 0,
  userinfo TEXT,
  profile_update_interval INTEGER,
  last_fetched_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_remote_subs_enabled ON remote_subscriptions(enabled);
