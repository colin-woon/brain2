-- Full-text search over memory paths and content.
-- A standalone FTS5 table (not external-content): memories has a TEXT primary
-- key, so its implicit rowid is not stable enough to link the two tables.
-- Triggers keep it in step with memories, keyed by path.
CREATE VIRTUAL TABLE memories_fts USING fts5(path, content);

INSERT INTO memories_fts (path, content) SELECT path, content FROM memories;

CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (path, content) VALUES (new.path, new.content);
END;

CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE path = old.path;
END;

CREATE TRIGGER memories_fts_update AFTER UPDATE OF path, content ON memories BEGIN
  DELETE FROM memories_fts WHERE path = old.path;
  INSERT INTO memories_fts (path, content) VALUES (new.path, new.content);
END;
