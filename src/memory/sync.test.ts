import { Buffer } from "node:buffer";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestD1 } from "../test/d1";
import { appendMemory, deleteMemory, editMemory, writeMemory } from "./store";
import {
	backupFromEnv,
	backupStatus,
	type GitHubBackup,
	MAX_FILES_PER_PASS,
	syncAll,
	syncFile,
	syncFileSafely,
} from "./sync";

/** In-memory stand-in for the GitHub Contents API of one repo. */
class FakeGitHub {
	files = new Map<string, { sha: string; content: string }>();
	calls: {
		method: string;
		path: string;
		body?: { message: string; sha?: string };
	}[] = [];
	/** When set, every request returns this status. */
	failWith?: number;
	/** Status for the repo itself; 404 simulates a token that cannot see it. */
	repoStatus = 200;
	/** Runs before a PUT is applied, to simulate a change in D1 during the push. */
	beforePut?: () => Promise<void>;
	/** Runs before a DELETE is applied, to simulate a change in D1 during the removal. */
	beforeDelete?: () => Promise<void>;
	private nextSha = 0;

	addFile(path: string, content: string) {
		const sha = `sha${++this.nextSha}`;
		this.files.set(path, { sha, content });
		return sha;
	}

	fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const { pathname } = new URL(String(input));
		const method = init?.method ?? "GET";
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		if (pathname === "/repos/owner/backup") {
			this.calls.push({ method, path: "<repo>" });
			return respond(this.failWith ?? this.repoStatus, {});
		}
		const path = decodeURIComponent(
			pathname.replace("/repos/owner/backup/contents/", ""),
		);
		this.calls.push({ method, path, body });
		if (this.failWith) return respond(this.failWith, {});

		const file = this.files.get(path);
		switch (method) {
			case "GET":
				return file ? respond(200, { sha: file.sha }) : respond(404, {});
			case "PUT": {
				await this.beforePut?.();
				if (file && !body.sha) return respond(422, {});
				if (file && body.sha !== file.sha) return respond(409, {});
				if (!file && body.sha) return respond(404, {});
				const sha = this.addFile(
					path,
					Buffer.from(body.content, "base64").toString("utf8"),
				);
				return respond(file ? 200 : 201, { content: { sha } });
			}
			case "DELETE":
				await this.beforeDelete?.();
				if (!file) return respond(404, {});
				if (body.sha !== file.sha) return respond(409, {});
				this.files.delete(path);
				return respond(200, {});
		}
		return respond(405, {});
	}) as typeof fetch;
}

function respond(status: number, body: object) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

const getDb = useTestD1();
let db: D1Database;
let github: FakeGitHub;
let backup: GitHubBackup;

beforeEach(() => {
	db = getDb();
	github = new FakeGitHub();
	backup = { token: "test-token", repo: "owner/backup", fetch: github.fetch };
});

const row = (path: string) =>
	db
		.prepare(
			"SELECT version, synced_sha, sync_status FROM memories WHERE path = ?",
		)
		.bind(path)
		.first();

describe("pushing files", () => {
	it("creates a file and marks the row synced", async () => {
		await writeMemory(db, "/people/sam.md", "# Sam", "new");
		await syncFile(db, backup, "/people/sam.md");

		expect(github.files.get("people/sam.md")?.content).toBe("# Sam");
		expect(github.calls).toMatchObject([
			{ method: "PUT", body: { message: "docs: add people/sam.md" } },
		]);
		expect(github.calls[0].body).not.toHaveProperty("sha");
		expect(await row("/people/sam.md")).toEqual({
			version: 1,
			synced_sha: "sha1",
			sync_status: "synced",
		});
	});

	it("updates with the stored sha", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		await editMemory(db, "/a.md", "one", "two", 1);
		await syncFile(db, backup, "/a.md");

		expect(github.calls[1]).toMatchObject({
			method: "PUT",
			body: { sha: "sha1" },
		});
		expect(github.files.get("a.md")?.content).toBe("two");
		expect(await row("/a.md")).toMatchObject({
			synced_sha: "sha2",
			sync_status: "synced",
		});
	});

	it("does nothing for a synced row", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		await syncFile(db, backup, "/a.md");
		expect(github.calls).toHaveLength(1);
	});

	it("overwrites a file changed in GitHub, since D1 wins", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		github.addFile("a.md", "edited on GitHub"); // new sha, stored sha now stale
		await editMemory(db, "/a.md", "one", "two", 1);
		await syncFile(db, backup, "/a.md");

		expect(github.calls.map((c) => c.method)).toEqual([
			"PUT",
			"PUT",
			"GET",
			"PUT",
		]);
		expect(github.files.get("a.md")?.content).toBe("two");
		expect(await row("/a.md")).toMatchObject({ sync_status: "synced" });
	});

	it("overwrites a leftover file when a path is re-created", async () => {
		github.addFile("a.md", "old file");
		await writeMemory(db, "/a.md", "new file", "new");
		await syncFile(db, backup, "/a.md");

		expect(github.calls.map((c) => c.method)).toEqual(["PUT", "GET", "PUT"]);
		expect(github.files.get("a.md")?.content).toBe("new file");
	});

	it("pushes again if the row changes during the push", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		github.beforePut = async () => {
			github.beforePut = undefined;
			await editMemory(db, "/a.md", "one", "two", 1);
		};
		await syncFile(db, backup, "/a.md");

		// The first push sent "one"; a second pass in the same sync sends "two".
		expect(github.calls[0]).toMatchObject({
			method: "PUT",
			body: { message: "docs: add a.md" },
		});
		expect(github.files.get("a.md")?.content).toBe("two");
		expect(await row("/a.md")).toMatchObject({
			version: 2,
			sync_status: "synced",
		});
	});

	it("pushes again if the row is deleted and re-created at the same version during the push", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		github.beforePut = async () => {
			github.beforePut = undefined;
			await deleteMemory(db, "/a.md", 1);
			await writeMemory(db, "/a.md", "different", "new");
		};
		await syncFile(db, backup, "/a.md");
		expect(github.files.get("a.md")?.content).toBe("different");
		expect(await row("/a.md")).toMatchObject({
			version: 1,
			sync_status: "synced",
		});
	});

	it("marks the row failed on an API error, and a later pass recovers", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		github.failWith = 500;
		await expect(syncFile(db, backup, "/a.md")).rejects.toThrow("500");
		expect(await row("/a.md")).toMatchObject({ sync_status: "failed" });
		await expect(syncFileSafely(db, backup, "/a.md")).resolves.toBe(false);

		github.failWith = undefined;
		await syncAll(db, backup);
		expect(await row("/a.md")).toMatchObject({ sync_status: "synced" });
	});
});

describe("deleting files", () => {
	const pendingDeletes = async () =>
		(await db.prepare("SELECT path FROM pending_deletes").all()).results;

	it("deletes with the stored sha and clears the pending delete", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		await deleteMemory(db, "/a.md", 1);
		await syncFile(db, backup, "/a.md");

		expect(github.calls[1]).toMatchObject({
			method: "DELETE",
			body: { sha: "sha1", message: "docs: remove a.md" },
		});
		expect(github.files.has("a.md")).toBe(false);
		expect(await pendingDeletes()).toEqual([]);
	});

	it("only clears the pending delete for a file never pushed", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await deleteMemory(db, "/a.md", 1);
		await syncFile(db, backup, "/a.md");

		// The 404 counts as "absent" only after the repo itself proves readable.
		expect(github.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"GET a.md",
			"GET <repo>",
		]);
		expect(await pendingDeletes()).toEqual([]);
	});

	it("removes a leftover file even without a stored sha", async () => {
		github.addFile("a.md", "old file");
		await writeMemory(db, "/a.md", "new file", "new");
		await deleteMemory(db, "/a.md", 1);
		await syncFile(db, backup, "/a.md");

		expect(github.files.has("a.md")).toBe(false);
		expect(await pendingDeletes()).toEqual([]);
	});

	it("retries with a fresh sha when the stored one is stale", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		github.addFile("a.md", "edited on GitHub");
		await deleteMemory(db, "/a.md", 1);
		await syncFile(db, backup, "/a.md");

		expect(github.calls.map((c) => c.method)).toEqual([
			"PUT",
			"DELETE",
			"GET",
			"DELETE",
		]);
		expect(github.files.has("a.md")).toBe(false);
	});

	it("keeps the pending delete when the API fails", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		await deleteMemory(db, "/a.md", 1);
		github.failWith = 503;
		await syncFileSafely(db, backup, "/a.md");
		expect(await pendingDeletes()).toEqual([{ path: "/a.md" }]);
	});

	it("keeps the pending delete when the token cannot see the repo", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		await deleteMemory(db, "/a.md", 1);
		github.failWith = 404; // a private repo the token lost access to
		await expect(syncFile(db, backup, "/a.md")).rejects.toThrow("404");
		expect(await pendingDeletes()).toEqual([{ path: "/a.md" }]);

		github.failWith = undefined;
		await syncAll(db, backup);
		expect(github.files.has("a.md")).toBe(false);
		expect(await pendingDeletes()).toEqual([]);
	});

	it("pushes a file re-created while its removal was running", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await syncFile(db, backup, "/a.md");
		await deleteMemory(db, "/a.md", 1);
		github.beforeDelete = async () => {
			github.beforeDelete = undefined;
			await writeMemory(db, "/a.md", "back again", "new");
			await syncFile(db, backup, "/a.md"); // lock held: returns without touching GitHub
		};
		await syncFile(db, backup, "/a.md");

		expect(github.files.get("a.md")?.content).toBe("back again");
		expect(await row("/a.md")).toMatchObject({ sync_status: "synced" });
		expect(await pendingDeletes()).toEqual([]);
	});
});

describe("syncAll", () => {
	it("pushes unsynced rows and processes deletes, skipping synced rows", async () => {
		await writeMemory(db, "/synced.md", "s", "new");
		await syncFile(db, backup, "/synced.md");
		await writeMemory(db, "/gone.md", "g", "new");
		await syncFile(db, backup, "/gone.md");
		github.calls = [];

		await writeMemory(db, "/new.md", "n", "new");
		await deleteMemory(db, "/gone.md", 1);
		await syncAll(db, backup);

		expect(github.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([
			"DELETE gone.md",
			"PUT new.md",
		]);
		expect([...github.files.keys()].sort()).toEqual(["new.md", "synced.md"]);
	});

	it("rotates through files so ones that keep failing cannot block the rest", async () => {
		// More failed files than one pass handles, each tried before, oldest first.
		// Seeded in one batch: failing each through the API is too slow for CI.
		const failing = Array.from(
			{ length: MAX_FILES_PER_PASS + 1 },
			(_, i) => `/fail${String(i).padStart(2, "0")}.md`,
		);
		await db.batch(
			failing.map((path, i) =>
				db
					.prepare(
						`INSERT INTO memories (path, content, created_at, updated_at, sync_status, sync_attempted_at)
						 VALUES (?1, 'x', ?2, ?2, 'failed', ?2)`,
					)
					.bind(path, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()),
			),
		);

		await writeMemory(db, "/healthy.md", "h", "new");
		github.calls = [];
		await syncAll(db, backup);

		// The untried file goes first; the rest of the pass takes the oldest attempts.
		expect(github.calls[0].path).toBe("healthy.md");
		expect(await row("/healthy.md")).toMatchObject({ sync_status: "synced" });
		const pushed = new Set(github.calls.map((c) => c.path));
		expect(pushed.size).toBe(MAX_FILES_PER_PASS);
		expect(pushed.has(failing[failing.length - 1].slice(1))).toBe(false);

		// The next pass reaches the file the first one left out.
		await syncAll(db, backup);
		expect(await row(failing[failing.length - 1])).toMatchObject({
			sync_status: "synced",
		});
	}, 30_000); // 16 real syncs against local D1; slow on the CI build machine.
});

describe("locking", () => {
	it("skips a sync while another holds the lock, and the holder sends the latest content", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		github.beforePut = async () => {
			github.beforePut = undefined;
			await editMemory(db, "/a.md", "one", "two", 1);
			const before = github.calls.length;
			await syncFile(db, backup, "/a.md");
			expect(github.calls).toHaveLength(before);
		};
		await syncFile(db, backup, "/a.md");

		expect(github.files.get("a.md")?.content).toBe("two");
		expect(await row("/a.md")).toMatchObject({
			version: 2,
			sync_status: "synced",
		});
		expect(
			(await db.prepare("SELECT * FROM sync_locks").all()).results,
		).toEqual([]);
	});

	it("takes over an expired lock", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await db
			.prepare(
				"INSERT INTO sync_locks (path, token, expires_at) VALUES ('/a.md', 'stale', 0)",
			)
			.run();
		await syncFile(db, backup, "/a.md");
		expect(github.files.get("a.md")?.content).toBe("one");
	});

	it("releases the lock when the sync fails", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		github.failWith = 500;
		await syncFileSafely(db, backup, "/a.md");
		expect(
			(await db.prepare("SELECT * FROM sync_locks").all()).results,
		).toEqual([]);
	});
});

describe("backupFromEnv", () => {
	it("needs both the token and the repo", () => {
		expect(backupFromEnv({ GITHUB_BACKUP_REPO: "owner/backup" })).toBeNull();
		expect(backupFromEnv({ GITHUB_BACKUP_TOKEN: "t" })).toBeNull();
		expect(
			backupFromEnv({
				GITHUB_BACKUP_TOKEN: "t",
				GITHUB_BACKUP_REPO: "owner/backup",
			}),
		).toEqual({
			token: "t",
			repo: "owner/backup",
		});
	});
});

describe("misconfiguration", () => {
	it("reports a missing repo or token access as 404", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		github.failWith = 404;
		await expect(syncFile(db, backup, "/a.md")).rejects.toThrow("404");
	});
});

describe("commit messages", () => {
	const messages = () =>
		github.calls.filter((c) => c.method !== "GET").map((c) => c.body?.message);
	const noteCount = async () =>
		(
			await db
				.prepare("SELECT count(*) AS n FROM change_notes")
				.first<{ n: number }>()
		)?.n ?? 0;

	it("turns the change notes into bullets, and edits made before a sync share one commit", async () => {
		await writeMemory(db, "/profile.md", "age 30", "new", undefined, [
			"create profile",
		]);
		await syncFile(db, backup, "/profile.md");
		await editMemory(db, "/profile.md", "30", "31", 1, ["change age to 31"]);
		await appendMemory(db, "/profile.md", "city: Penang", 2, ["add city"]);
		await syncFile(db, backup, "/profile.md");

		expect(messages()).toEqual([
			"docs: add profile.md\n\n* create profile",
			"docs: update profile.md\n\n* change age to 31\n* add city",
		]);
		expect(await noteCount()).toBe(0);
	});

	it("keeps notes added during a push for the next commit", async () => {
		await writeMemory(db, "/a.md", "one", "new", undefined, ["create a"]);
		github.beforePut = async () => {
			github.beforePut = undefined;
			await editMemory(db, "/a.md", "one", "two", 1, ["change one to two"]);
		};
		await syncFile(db, backup, "/a.md");

		expect(messages()).toEqual([
			"docs: add a.md\n\n* create a",
			"docs: update a.md\n\n* change one to two",
		]);
		expect(await noteCount()).toBe(0);
	});

	it("keeps the notes when the push fails", async () => {
		await writeMemory(db, "/a.md", "one", "new", undefined, ["create a"]);
		github.failWith = 500;
		await syncFileSafely(db, backup, "/a.md");
		expect(await noteCount()).toBe(1);

		github.failWith = undefined;
		await syncFile(db, backup, "/a.md");
		expect(messages().pop()).toBe("docs: add a.md\n\n* create a");
		expect(await noteCount()).toBe(0);
	});

	it("puts the delete note on the remove commit", async () => {
		await writeMemory(db, "/a.md", "one", "new", undefined, ["create a"]);
		await syncFile(db, backup, "/a.md");
		await deleteMemory(db, "/a.md", 1, ["merge into b.md"]);
		await syncFile(db, backup, "/a.md");

		expect(messages().pop()).toBe("docs: remove a.md\n\n* merge into b.md");
		expect(await noteCount()).toBe(0);
	});

	it("drops the notes of a file deleted before it was ever pushed", async () => {
		await writeMemory(db, "/a.md", "one", "new", undefined, ["create a"]);
		await deleteMemory(db, "/a.md", 1, ["typo in path"]);
		await syncFile(db, backup, "/a.md");
		expect(messages()).toEqual([]);
		expect(await noteCount()).toBe(0);
	});
});

describe("sync summary and status", () => {
	it("reports what a pass did and what is still waiting", async () => {
		await writeMemory(db, "/ok.md", "x", "new");
		await writeMemory(db, "/bad.md", "y", "new");
		await writeMemory(db, "/gone.md", "z", "new");
		await deleteMemory(db, "/gone.md", 1);

		let status = await backupStatus(db);
		expect(status).toMatchObject({
			pending: 2,
			failed: 0,
			pendingDeletes: 1,
			failedPaths: [],
		});
		expect(status.oldestUnsynced).not.toBeNull();

		github.failWith = 500;
		await syncFileSafely(db, backup, "/bad.md");
		github.failWith = undefined;
		await syncFile(db, backup, "/ok.md");
		status = await backupStatus(db);
		expect(status).toMatchObject({
			pending: 0,
			failed: 1,
			pendingDeletes: 1,
			failedPaths: ["/bad.md"],
		});

		expect(await syncAll(db, backup)).toEqual({ attempted: 2, failed: 0 });
		expect(await backupStatus(db)).toEqual({
			pending: 0,
			failed: 0,
			pendingDeletes: 0,
			oldestUnsynced: null,
			failedPaths: [],
		});
		expect(await syncAll(db, backup)).toEqual({ attempted: 0, failed: 0 });
	});

	it("counts failed files in the summary", async () => {
		await writeMemory(db, "/a.md", "x", "new");
		github.failWith = 500;
		expect(await syncAll(db, backup)).toEqual({ attempted: 1, failed: 1 });
	});
});
