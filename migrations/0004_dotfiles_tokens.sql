-- Per-machine sync tokens for per-system dotfiles distribution (token encrypted at rest with ENCRYPTION_KEY).
CREATE TABLE IF NOT EXISTS dotfiles_tokens (
  name       TEXT PRIMARY KEY,
  system     TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_enc  TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
