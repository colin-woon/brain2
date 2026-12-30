import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { getPlatformProxy } from "wrangler";

/**
 * Gives a test file a throwaway local D1 database with the real migrations
 * applied, emptied before each test. Call at the top level of a test file;
 * the returned function gives the database inside tests.
 */
export function useTestD1(): () => D1Database {
	// Wrangler stores `--persist-to` data under v3/, where the platform proxy reads it.
	const stateDir = mkdtempSync(join(tmpdir(), "brain2-test-"));
	let proxy:
		| Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>
		| undefined;
	let db: D1Database | undefined;

	beforeAll(async () => {
		execFileSync(
			"npx",
			[
				"wrangler",
				"d1",
				"migrations",
				"apply",
				"brain2",
				"--local",
				"--persist-to",
				stateDir,
			],
			{
				stdio: "ignore",
			},
		);
		proxy = await getPlatformProxy<{ DB: D1Database }>({
			persist: { path: join(stateDir, "v3") },
		});
		db = proxy.env.DB;
	}, 60_000);

	afterAll(async () => {
		await proxy?.dispose();
		rmSync(stateDir, { recursive: true, force: true });
	});

	const requireDb = (): D1Database => {
		if (!db) throw new Error("Test D1 database has not been initialized.");
		return db;
	};

	beforeEach(async () => {
		const database = requireDb();
		await database.batch([
			database.prepare("DELETE FROM memories"),
			database.prepare("DELETE FROM pending_deletes"),
			database.prepare("DELETE FROM sync_locks"),
			database.prepare("DELETE FROM change_notes"),
		]);
	});

	return requireDb;
}
