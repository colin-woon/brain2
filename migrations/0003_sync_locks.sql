-- Per-path lock so two backup syncs of one file never overlap, even across
-- Worker instances. A lock past expires_at (Unix ms) is free to take over.
CREATE TABLE sync_locks (
  path       TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- When each file's backup was last tried, so the retry pass rotates through
-- every unsynced file instead of retrying the same failing ones forever.
ALTER TABLE memories ADD COLUMN sync_attempted_at TEXT;
ALTER TABLE pending_deletes ADD COLUMN attempted_at TEXT;
