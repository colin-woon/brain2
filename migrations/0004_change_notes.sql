-- What changed in each memory file since its last backup commit, one row per
-- bullet. The AI passes these as change_note on every write or delete; the
-- next sync turns them into the commit body and then removes them. A table,
-- not a column, because several quick edits collapse into one commit.
CREATE TABLE change_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  path       TEXT NOT NULL,
  note       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX change_notes_path ON change_notes (path, id);
