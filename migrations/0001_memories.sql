-- Brain2 memory files. D1 is the source of truth; GitHub is a backup mirror (Phase 3).
CREATE TABLE memories (
  path        TEXT PRIMARY KEY,              -- e.g. '/people/sam.md'
  content     TEXT NOT NULL,                 -- full markdown
  created_at  TEXT NOT NULL,                 -- ISO 8601
  updated_at  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,    -- optimistic concurrency
  synced_sha  TEXT,                          -- GitHub blob sha after last successful commit
  sync_status TEXT NOT NULL DEFAULT 'pending' -- 'pending' | 'synced' | 'failed'
);

-- Deleted files whose removal still has to be mirrored to GitHub.
CREATE TABLE pending_deletes (
  path       TEXT PRIMARY KEY,
  sha        TEXT,
  deleted_at TEXT NOT NULL
);
