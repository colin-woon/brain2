/**
 * D1 access for memory files. Functions return results instead of throwing for
 * expected outcomes (not found, version conflict) so tool handlers can turn them
 * into readable messages.
 */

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

export type DeleteResult =
	| { ok: true }
	| { ok: false; kind: "conflict"; current: MemoryFile }
	| { ok: false; kind: "not_found" };

export async function listMemories(db: D1Database, prefix: string): Promise<MemoryListing[]> {
	// '_' is a valid path character but a LIKE wildcard, so escape it (and '%', '\').
	const pattern = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
	const { results } = await db
		.prepare(
			`SELECT path, length(CAST(content AS BLOB)) AS size, updated_at
			 FROM memories WHERE path LIKE ? ESCAPE '\\' ORDER BY path`,
		)
		.bind(pattern)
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

export async function writeMemory(
	db: D1Database,
	path: string,
	content: string,
	ifVersion?: IfVersion,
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
				 WHERE path = ?1 AND version = ?4 RETURNING version`,
			)
			.bind(path, content, now, ifVersion)
			.first();
	}

	if (!row) {
		const current = await readMemory(db, path);
		return current ? { ok: false, kind: "conflict", current } : { ok: false, kind: "not_found" };
	}

	// A file re-created after a delete must not be removed from the backup later.
	await db.prepare("DELETE FROM pending_deletes WHERE path = ?").bind(path).run();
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
