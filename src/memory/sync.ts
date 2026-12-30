/**
 * One-way mirror of memory files to a private GitHub repo (D1 → GitHub).
 * D1 is the source of truth: on any disagreement the D1 content wins.
 * Each change becomes one commit through the GitHub Contents API.
 */

import { Buffer } from "node:buffer";
import { commitMessage } from "./commits";

export type GitHubBackup = {
	/** Fine-grained token with Contents read & write on `repo` only. */
	token: string;
	/** "owner/name" of the private backup repo. */
	repo: string;
	/** Injected in tests. */
	fetch?: typeof fetch;
};

/** Files handled per sync pass, to stay well inside the Worker subrequest limit. */
export const MAX_FILES_PER_PASS = 15;

class GitHubError extends Error {
	constructor(readonly status: number) {
		super(`GitHub API returned ${status}`);
	}
}

/** Returns the backup settings, or null if the token or repo is not configured. */
export function backupFromEnv(env: {
	GITHUB_BACKUP_TOKEN?: string;
	GITHUB_BACKUP_REPO?: string;
}) {
	const { GITHUB_BACKUP_TOKEN: token, GITHUB_BACKUP_REPO: repo } = env;
	return token && repo ? { token, repo } : null;
}

/** How long a sync lock is held before another sync may take it over. */
const LOCK_TTL_MS = 120_000;
/** Timeout for each GitHub request, so a hung request cannot outlive the lock. */
const REQUEST_TIMEOUT_MS = 10_000;
/** Sync passes per locked file, to pick up changes made during a push. */
const MAX_PASSES_PER_FILE = 3;

/**
 * Syncs one file: pushes its current content if unsynced, or removes it if deleted.
 * Holds a per-path lock in D1, so syncs of one file never overlap across Worker
 * instances. If another sync holds it, this returns at once: the holder checks
 * the file again before letting go, and the cron pass covers anything left.
 */
export async function syncFile(
	db: D1Database,
	backup: GitHubBackup,
	path: string,
): Promise<void> {
	const token = crypto.randomUUID();
	if (!(await acquireLock(db, path, token))) return;
	try {
		for (let pass = 0; pass < MAX_PASSES_PER_FILE; pass++) {
			if (!(await syncOnce(db, backup, path))) break;
		}
	} finally {
		await db
			.prepare("DELETE FROM sync_locks WHERE path = ? AND token = ?")
			.bind(path, token)
			.run();
	}
}

/** One sync step for a locked path. Returns true if it pushed or removed anything. */
async function syncOnce(
	db: D1Database,
	backup: GitHubBackup,
	path: string,
): Promise<boolean> {
	const now = new Date().toISOString();
	// Notes first: each is saved with its change, so the content read next
	// already holds every change these notes describe.
	const notes = await readNotes(db, path);
	const row = await db
		.prepare(
			"SELECT content, version, synced_sha, sync_status FROM memories WHERE path = ?",
		)
		.bind(path)
		.first<{
			content: string;
			version: number;
			synced_sha: string | null;
			sync_status: string;
		}>();

	if (row) {
		if (row.sync_status === "synced") return false;
		await db
			.prepare("UPDATE memories SET sync_attempted_at = ? WHERE path = ?")
			.bind(now, path)
			.run();
		await pushFile(db, backup, path, row, notes);
		return true;
	}

	const pending = await db
		.prepare("SELECT sha, deleted_at FROM pending_deletes WHERE path = ?")
		.bind(path)
		.first<{ sha: string | null; deleted_at: string }>();
	if (!pending) return false;
	await db
		.prepare("UPDATE pending_deletes SET attempted_at = ? WHERE path = ?")
		.bind(now, path)
		.run();
	await removeFile(db, backup, path, pending, notes);
	return true;
}

type Notes = { texts: string[]; lastId: number };

/** The file's change notes not yet in a commit, oldest first. */
async function readNotes(db: D1Database, path: string): Promise<Notes> {
	const { results } = await db
		.prepare("SELECT id, note FROM change_notes WHERE path = ? ORDER BY id")
		.bind(path)
		.all<{ id: number; note: string }>();
	return {
		texts: results.map((r) => r.note),
		lastId: results.length ? results[results.length - 1].id : 0,
	};
}

/** Drops the notes a commit carried; notes added since stay for the next one. */
function clearNotes(db: D1Database, path: string, notes: Notes) {
	return db
		.prepare("DELETE FROM change_notes WHERE path = ? AND id <= ?")
		.bind(path, notes.lastId);
}

/** Takes the path's sync lock if it is free or expired. Returns true if taken. */
async function acquireLock(
	db: D1Database,
	path: string,
	token: string,
): Promise<boolean> {
	const now = Date.now();
	const taken = await db
		.prepare(
			`INSERT INTO sync_locks (path, token, expires_at) VALUES (?1, ?2, ?3)
			 ON CONFLICT(path) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
			 WHERE sync_locks.expires_at <= ?4
			 RETURNING token`,
		)
		.bind(path, token, now + LOCK_TTL_MS, now)
		.first<{ token: string }>();
	return taken?.token === token;
}

/**
 * Retry and reconcile pass, run by the Cron Trigger. Never throws.
 * Files never tried come first, then the least recently tried, so files that
 * keep failing cannot crowd out the rest.
 */
export async function syncAll(
	db: D1Database,
	backup: GitHubBackup,
): Promise<SyncSummary> {
	const { results } = await db
		.prepare(
			`SELECT path FROM (
			   SELECT path, sync_attempted_at AS attempted_at FROM memories WHERE sync_status != 'synced'
			   UNION ALL SELECT path, attempted_at FROM pending_deletes
			 )
			 ORDER BY attempted_at IS NOT NULL, attempted_at
			 LIMIT ?`,
		)
		.bind(MAX_FILES_PER_PASS)
		.all<{ path: string }>();
	let failed = 0;
	for (const { path } of results) {
		if (!(await syncFileSafely(db, backup, path))) failed++;
	}
	return { attempted: results.length, failed };
}

export type SyncSummary = {
	/** Files the pass tried (at most MAX_FILES_PER_PASS). */
	attempted: number;
	/** Of those, files whose sync threw. */
	failed: number;
};

export type BackupStatus = {
	pending: number;
	failed: number;
	pendingDeletes: number;
	/** updated_at of the oldest file not yet backed up, or null if none. */
	oldestUnsynced: string | null;
	/** Up to 10 files whose last sync failed. */
	failedPaths: string[];
};

/** Counts what is not backed up yet. Reads D1 only; never calls GitHub. */
export async function backupStatus(db: D1Database): Promise<BackupStatus> {
	const [counts, failedRows] = await db.batch([
		db.prepare(
			`SELECT
			   (SELECT count(*) FROM memories WHERE sync_status = 'pending') AS pending,
			   (SELECT count(*) FROM memories WHERE sync_status = 'failed') AS failed,
			   (SELECT count(*) FROM pending_deletes) AS pendingDeletes,
			   (SELECT min(updated_at) FROM memories WHERE sync_status != 'synced') AS oldestUnsynced`,
		),
		db.prepare(
			"SELECT path FROM memories WHERE sync_status = 'failed' ORDER BY path LIMIT 10",
		),
	]);
	const c = counts.results[0] as Omit<BackupStatus, "failedPaths">;
	return {
		...c,
		failedPaths: (failedRows.results as { path: string }[]).map((r) => r.path),
	};
}

/** Like syncFile, but logs failures instead of throwing (for waitUntil and cron). Returns false on failure. */
export async function syncFileSafely(
	db: D1Database,
	backup: GitHubBackup,
	path: string,
): Promise<boolean> {
	try {
		await syncFile(db, backup, path);
		return true;
	} catch (error) {
		// Status or error type only: never memory content or the token.
		const reason =
			error instanceof GitHubError
				? error.status
				: error instanceof Error
					? error.name
					: "unknown";
		console.error(`backup sync failed for ${path}: ${reason}`);
		return false;
	}
}

async function pushFile(
	db: D1Database,
	backup: GitHubBackup,
	path: string,
	row: { content: string; version: number; synced_sha: string | null },
	notes: Notes,
) {
	const message = commitMessage(
		row.synced_sha ? "update" : "add",
		path,
		notes.texts,
	);
	let sha: string | null;
	try {
		sha = await putContents(backup, path, row.content, row.synced_sha, message);
		if (sha === null) {
			// Stale or missing sha (e.g. the file was re-created): D1 wins, overwrite.
			sha = await putContents(
				backup,
				path,
				row.content,
				await getSha(backup, path),
				message,
			);
		}
		if (sha === null) throw new GitHubError(409);
	} catch (error) {
		await db
			.prepare(
				"UPDATE memories SET sync_status = 'failed' WHERE path = ? AND version = ?",
			)
			.bind(path, row.version)
			.run();
		throw error;
	}

	// Store the new sha either way: it is what GitHub now holds. Mark synced only
	// if the row still holds what was pushed. If it changed during the push it
	// stays pending, and the next sync pushes the new content with the notes
	// added since. The notes read before this push are in this commit.
	await db.batch([
		db
			.prepare(
				`UPDATE memories SET synced_sha = ?1,
				   sync_status = CASE WHEN version = ?3 AND content = ?4 THEN 'synced' ELSE sync_status END
				 WHERE path = ?2`,
			)
			.bind(sha, path, row.version, row.content),
		clearNotes(db, path, notes),
	]);
}

async function removeFile(
	db: D1Database,
	backup: GitHubBackup,
	path: string,
	pending: { sha: string | null; deleted_at: string },
	notes: Notes,
) {
	const message = commitMessage("remove", path, notes.texts);
	let sha = pending.sha ?? (await getSha(backup, path));
	if (sha && !(await deleteContents(backup, path, sha, message))) {
		sha = await getSha(backup, path);
		if (sha && !(await deleteContents(backup, path, sha, message)))
			throw new GitHubError(409);
	}
	// Keep a newer pending delete for the same path, if one was recorded meanwhile.
	// The notes go too: they were in the commit, or the file never reached GitHub.
	await db.batch([
		db
			.prepare("DELETE FROM pending_deletes WHERE path = ? AND deleted_at = ?")
			.bind(path, pending.deleted_at),
		clearNotes(db, path, notes),
	]);
}

/** Creates or updates a file. Returns the new blob sha, or null if `sha` is stale. */
async function putContents(
	backup: GitHubBackup,
	path: string,
	content: string,
	sha: string | null,
	message: string,
): Promise<string | null> {
	const response = await request(backup, "PUT", path, {
		message,
		content: Buffer.from(content, "utf8").toString("base64"),
		...(sha ? { sha } : {}),
	});
	if (response.status === 200 || response.status === 201) {
		const body = (await response.json()) as { content: { sha: string } };
		return body.content.sha;
	}
	if (response.status === 409 || response.status === 422) return null;
	// With a sha, 404 means the file it points at is gone. Without one, the repo
	// itself is missing or the token can't see it, so report the real error.
	if (response.status === 404 && sha) return null;
	throw new GitHubError(response.status);
}

/** Deletes a file. Returns false if `sha` is stale; a file already gone counts as deleted. */
async function deleteContents(
	backup: GitHubBackup,
	path: string,
	sha: string,
	message: string,
) {
	const response = await request(backup, "DELETE", path, { message, sha });
	if (response.status === 200) return true;
	if (response.status === 404) {
		await assertRepoReadable(backup);
		return true;
	}
	if (response.status === 409 || response.status === 422) return false;
	throw new GitHubError(response.status);
}

/** Returns the file's current blob sha in the backup repo, or null if it doesn't exist. */
async function getSha(
	backup: GitHubBackup,
	path: string,
): Promise<string | null> {
	const response = await request(backup, "GET", path);
	if (response.status === 404) {
		await assertRepoReadable(backup);
		return null;
	}
	if (response.status !== 200) throw new GitHubError(response.status);
	return ((await response.json()) as { sha: string }).sha;
}

/**
 * GitHub answers 404 both for a missing file and for a private repo the token
 * cannot see. Before a 404 counts as "file absent", check the repo itself is
 * readable; if not, throw, so a pending delete is kept for a later retry.
 */
async function assertRepoReadable(backup: GitHubBackup): Promise<void> {
	const response = await call(
		backup,
		"GET",
		`https://api.github.com/repos/${backup.repo}`,
	);
	if (response.status !== 200) throw new GitHubError(response.status);
}

function request(
	backup: GitHubBackup,
	method: string,
	path: string,
	body?: object,
) {
	// The repo path is the memory path minus its leading '/'.
	const filePath = path.slice(1).split("/").map(encodeURIComponent).join("/");
	return call(
		backup,
		method,
		`https://api.github.com/repos/${backup.repo}/contents/${filePath}`,
		body,
	);
}

function call(
	backup: GitHubBackup,
	method: string,
	url: string,
	body?: object,
) {
	return (backup.fetch ?? fetch)(url, {
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		method,
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${backup.token}`,
			"User-Agent": "brain2-backup",
			"X-GitHub-Api-Version": "2022-11-28",
			...(body ? { "Content-Type": "application/json" } : {}),
		},
		body: body ? JSON.stringify(body) : undefined,
	});
}
