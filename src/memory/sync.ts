/**
 * One-way mirror of memory files to a private GitHub repo (D1 → GitHub).
 * D1 is the source of truth: on any disagreement the D1 content wins.
 * Each change becomes one commit through the GitHub Contents API.
 */

import { Buffer } from "node:buffer";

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
export function backupFromEnv(env: { GITHUB_BACKUP_TOKEN?: string; GITHUB_BACKUP_REPO?: string }) {
	const { GITHUB_BACKUP_TOKEN: token, GITHUB_BACKUP_REPO: repo } = env;
	return token && repo ? { token, repo } : null;
}

/** Syncs one file: pushes its current content if unsynced, or removes it if deleted. */
export async function syncFile(db: D1Database, backup: GitHubBackup, path: string): Promise<void> {
	const row = await db
		.prepare("SELECT content, version, synced_sha, sync_status FROM memories WHERE path = ?")
		.bind(path)
		.first<{ content: string; version: number; synced_sha: string | null; sync_status: string }>();

	if (row) {
		if (row.sync_status !== "synced") await pushFile(db, backup, path, row);
		return;
	}

	const pending = await db
		.prepare("SELECT sha, deleted_at FROM pending_deletes WHERE path = ?")
		.bind(path)
		.first<{ sha: string | null; deleted_at: string }>();
	if (pending) await removeFile(db, backup, path, pending);
}

/** Retry and reconcile pass, run by the Cron Trigger. Never throws. */
export async function syncAll(db: D1Database, backup: GitHubBackup): Promise<void> {
	const { results } = await db
		.prepare(
			`SELECT path FROM memories WHERE sync_status != 'synced'
			 UNION SELECT path FROM pending_deletes
			 LIMIT ?`,
		)
		.bind(MAX_FILES_PER_PASS)
		.all<{ path: string }>();
	for (const { path } of results) {
		await syncFileSafely(db, backup, path);
	}
}

/** Like syncFile, but logs failures instead of throwing (for waitUntil and cron). */
export async function syncFileSafely(db: D1Database, backup: GitHubBackup, path: string) {
	try {
		await syncFile(db, backup, path);
	} catch (error) {
		// Status or error type only: never memory content or the token.
		const reason = error instanceof GitHubError ? error.status : error instanceof Error ? error.name : "unknown";
		console.error(`backup sync failed for ${path}: ${reason}`);
	}
}

async function pushFile(
	db: D1Database,
	backup: GitHubBackup,
	path: string,
	row: { content: string; version: number; synced_sha: string | null },
) {
	const message = `brain2: update ${path.slice(1)} (v${row.version})`;
	let sha: string | null;
	try {
		sha = await putContents(backup, path, row.content, row.synced_sha, message);
		if (sha === null) {
			// Stale or missing sha (e.g. the file was re-created): D1 wins, overwrite.
			sha = await putContents(backup, path, row.content, await getSha(backup, path), message);
		}
		if (sha === null) throw new GitHubError(409);
	} catch (error) {
		await db
			.prepare("UPDATE memories SET sync_status = 'failed' WHERE path = ? AND version = ?")
			.bind(path, row.version)
			.run();
		throw error;
	}

	// Mark synced only if the row still holds what was pushed. If it changed
	// during the push it stays pending, and the next sync pushes the new content.
	await db
		.prepare(
			`UPDATE memories SET synced_sha = ?, sync_status = 'synced'
			 WHERE path = ? AND version = ? AND content = ?`,
		)
		.bind(sha, path, row.version, row.content)
		.run();
}

async function removeFile(
	db: D1Database,
	backup: GitHubBackup,
	path: string,
	pending: { sha: string | null; deleted_at: string },
) {
	const message = `brain2: delete ${path.slice(1)}`;
	let sha = pending.sha ?? (await getSha(backup, path));
	if (sha && !(await deleteContents(backup, path, sha, message))) {
		sha = await getSha(backup, path);
		if (sha && !(await deleteContents(backup, path, sha, message))) throw new GitHubError(409);
	}
	// Keep a newer pending delete for the same path, if one was recorded meanwhile.
	await db
		.prepare("DELETE FROM pending_deletes WHERE path = ? AND deleted_at = ?")
		.bind(path, pending.deleted_at)
		.run();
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
async function deleteContents(backup: GitHubBackup, path: string, sha: string, message: string) {
	const response = await request(backup, "DELETE", path, { message, sha });
	if (response.status === 200 || response.status === 404) return true;
	if (response.status === 409 || response.status === 422) return false;
	throw new GitHubError(response.status);
}

/** Returns the file's current blob sha in the backup repo, or null if it doesn't exist. */
async function getSha(backup: GitHubBackup, path: string): Promise<string | null> {
	const response = await request(backup, "GET", path);
	if (response.status === 404) return null;
	if (response.status !== 200) throw new GitHubError(response.status);
	return ((await response.json()) as { sha: string }).sha;
}

function request(backup: GitHubBackup, method: string, path: string, body?: object) {
	// The repo path is the memory path minus its leading '/'.
	const filePath = path.slice(1).split("/").map(encodeURIComponent).join("/");
	return (backup.fetch ?? fetch)(`https://api.github.com/repos/${backup.repo}/contents/${filePath}`, {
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
