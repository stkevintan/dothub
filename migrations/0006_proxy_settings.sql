-- Global proxy settings (e.g. default_mihomo_template, default_singbox_template).
CREATE TABLE IF NOT EXISTS proxy_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
