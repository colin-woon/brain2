/**
 * D1 access for memory files. Functions return results instead of throwing for
 * expected outcomes (not found, version conflict) so tool handlers can turn them
 * into readable messages.
 */

import { validateContent } from "./paths";
import { appendOnNewLine, likePrefix, replaceOnce } from "./text";

export type MemoryFile = {
	path: string;
	content: string;
	version: number;
	updated_at: string;
};

export type MemoryListing = {
	path: string;
	size: number;
	updated_at: string;
};

/** `"new"` means the file must not exist yet. */
export type IfVersion = number | "new";

export type WriteResult =
	| { ok: true; version: number; created: boolean }
	| { ok: false; kind: "conflict"; current: MemoryFile }
	| { ok: false; kind: "not_found" };

export type EditResult =
	| WriteResult
	| { ok: false; kind: "match_count"; matches: number }
	| { ok: false; kind: "too_large"; message: string };

export type SearchHit = {
	path: string;
	snippet: string;
	updated_at: string;
};

export type DeleteResult =
	| { ok: true }
	| { ok: false; kind: "conflict"; current: MemoryFile }
	| { ok: false; kind: "not_found" };

export async function listMemories(db: D1Database, prefix: string): Promise<MemoryListing[]> {
	const { results } = await db
		.prepare(
			`SELECT path, length(CAST(content AS BLOB)) AS size, updated_at
			 FROM memories WHERE path LIKE ? ESCAPE '\\' ORDER BY path`,
		)
		.bind(likePrefix(prefix))
		.all<MemoryListing>();
	return results;
}

export async function readMemory(db: D1Database, path: string): Promise<MemoryFile | null> {
	return db
		.prepare("SELECT path, content, version, updated_at FROM memories WHERE path = ?")
		.bind(path)
		.first<MemoryFile>();
}

export async function readMemories(
	db: D1Database,
	paths: string[],
): Promise<Map<string, MemoryFile>> {
	const placeholders = paths.map(() => "?").join(", ");
	const { results } = await db
		.prepare(
			`SELECT path, content, version, updated_at FROM memories WHERE path IN (${placeholders})`,
		)
		.bind(...paths)
		.all<MemoryFile>();
	return new Map(results.map((r) => [r.path, r]));
}

/**
 * With a numeric `ifVersion`, `expectedContent` also requires the stored content
 * to be unchanged. A file deleted and re-created at the same path restarts at
 * version 1, so the version alone cannot tell it apart from the old file.
 */
export async function writeMemory(
	db: D1Database,
	path: string,
	content: string,
	ifVersion?: IfVersion,
	expectedContent?: string,
): Promise<WriteResult> {
	const now = new Date().toISOString();
	let row: { version: number } | null;

	if (ifVersion === undefined) {
		// Unconditional create-or-replace.
		row = await db
			.prepare(
				`INSERT INTO memories (path, content, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
				 ON CONFLICT(path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at,
				   version = version + 1, sync_status = 'pending'
				 RETURNING version`,
			)
			.bind(path, content, now)
			.first();
	} else if (ifVersion === "new") {
		row = await db
			.prepare(
				`INSERT INTO memories (path, content, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
				 ON CONFLICT(path) DO NOTHING RETURNING version`,
			)
			.bind(path, content, now)
			.first();
	} else {
		row = await db
			.prepare(
				`UPDATE memories SET content = ?2, updated_at = ?3, version = version + 1, sync_status = 'pending'
				 WHERE path = ?1 AND version = ?4 AND (?5 IS NULL OR content = ?5) RETURNING version`,
			)
			.bind(path, content, now, ifVersion, expectedContent ?? null)
			.first();
	}

	if (!row) {
		const current = await readMemory(db, path);
		return current ? { ok: false, kind: "conflict", current } : { ok: false, kind: "not_found" };
	}

	// A file re-created after a delete must not be removed from the backup later.
	// Only while the row still exists: a delete that ran after this write left a
	// newer pending delete, which must stay.
	await db
		.prepare(
			`DELETE FROM pending_deletes
			 WHERE path = ?1 AND EXISTS (SELECT 1 FROM memories WHERE path = ?1)`,
		)
		.bind(path)
		.run();
	return { ok: true, version: row.version, created: row.version === 1 };
}

export async function deleteMemory(
	db: D1Database,
	path: string,
	ifVersion: number,
): Promise<DeleteResult> {
	const now = new Date().toISOString();
	// A batch runs as one transaction: record the pending GitHub deletion, then delete.
	const [, deleted] = await db.batch([
		db
			.prepare(
				`INSERT OR REPLACE INTO pending_deletes (path, sha, deleted_at)
				 SELECT path, synced_sha, ?3 FROM memories WHERE path = ?1 AND version = ?2`,
			)
			.bind(path, ifVersion, now),
		db.prepare("DELETE FROM memories WHERE path = ?1 AND version = ?2").bind(path, ifVersion),
	]);

	if (deleted.meta.changes === 0) {
		const current = await readMemory(db, path);
		return current ? { ok: false, kind: "conflict", current } : { ok: false, kind: "not_found" };
	}
	return { ok: true };
}

/**
 * Applies `change` to the file's current content and saves it, but only if the
 * file is still at `ifVersion`. The final write checks the version and the
 * content it read, so an update, or a delete and re-create, from another
 * client between the read and the write is a conflict.
 */
async function modifyMemory(
	db: D1Database,
	path: string,
	ifVersion: number,
	change: (content: string) => { ok: true; content: string } | { ok: false; kind: "match_count"; matches: number },
): Promise<EditResult> {
	const current = await readMemory(db, path);
	if (!current) return { ok: false, kind: "not_found" };
	if (current.version !== ifVersion) return { ok: false, kind: "conflict", current };

	const changed = change(current.content);
	if (!changed.ok) return changed;

	const tooLarge = validateContent(changed.content);
	if (tooLarge) return { ok: false, kind: "too_large", message: tooLarge };
	return writeMemory(db, path, changed.content, ifVersion, current.content);
}

export function editMemory(
	db: D1Database,
	path: string,
	oldStr: string,
	newStr: string,
	ifVersion: number,
): Promise<EditResult> {
	return modifyMemory(db, path, ifVersion, (content) => {
		const replaced = replaceOnce(content, oldStr, newStr);
		return replaced.ok ? replaced : { ok: false, kind: "match_count", matches: replaced.matches };
	});
}

export function appendMemory(
	db: D1Database,
	path: string,
	addition: string,
	ifVersion: IfVersion,
): Promise<EditResult> {
	if (ifVersion === "new") return writeMemory(db, path, addition, "new");
	return modifyMemory(db, path, ifVersion, (content) => ({
		ok: true,
		content: appendOnNewLine(content, addition),
	}));
}

/** Full-text search; `ftsQuery` must come from `toFtsQuery`. Best matches first. */
export async function searchMemories(
	db: D1Database,
	ftsQuery: string,
	prefix: string,
	limit: number,
): Promise<SearchHit[]> {
	const { results } = await db
		.prepare(
			`SELECT memories_fts.path AS path,
			        snippet(memories_fts, 1, '**', '**', '…', 16) AS snippet,
			        memories.updated_at AS updated_at
			 FROM memories_fts JOIN memories ON memories.path = memories_fts.path
			 WHERE memories_fts MATCH ?1 AND memories_fts.path LIKE ?2 ESCAPE '\\'
			 ORDER BY bm25(memories_fts)
			 LIMIT ?3`,
		)
		.bind(ftsQuery, likePrefix(prefix), limit)
		.all<SearchHit>();
	return results;
}
