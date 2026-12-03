-- Structured proxy nodes stored directly in D1 (credentials encrypted with ENCRYPTION_KEY).
CREATE TABLE IF NOT EXISTS proxy_nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  server TEXT NOT NULL,
  port INTEGER NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  config_enc TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

-- Structured proxy subscriptions stored directly in D1 (tokens encrypted; token_hash for O(1) lookup).
CREATE TABLE IF NOT EXISTS proxy_subscriptions (
  name TEXT PRIMARY KEY,
  rules TEXT NOT NULL,
  nodes_json TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  token_enc TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
