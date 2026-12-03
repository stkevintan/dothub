-- Config files edited in the portal (design section 13). No secrets live here.
CREATE TABLE IF NOT EXISTS files (
  space TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (space, path)
);

-- Append-only history; deleted = 1 marks a deletion (content NULL).
CREATE TABLE IF NOT EXISTS file_versions (
  space TEXT NOT NULL,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (space, path, version)
);
