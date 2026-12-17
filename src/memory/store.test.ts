import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import {
	appendMemory,
	deleteMemory,
	editMemory,
	listMemories,
	readMemories,
	readMemory,
	searchMemories,
	writeMemory,
} from "./store";
import { toFtsQuery } from "./text";

// Runs the real migrations against a throwaway local D1 database. Wrangler
// stores `--persist-to` data under v3/, where the platform proxy reads it.
const stateDir = mkdtempSync(join(tmpdir(), "brain2-test-"));
let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>;
let db: D1Database;

beforeAll(async () => {
	execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "brain2", "--local", "--persist-to", stateDir], {
		stdio: "ignore",
	});
	proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: { path: join(stateDir, "v3") } });
	db = proxy.env.DB;
}, 60_000);

afterAll(async () => {
	await proxy?.dispose();
	rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(async () => {
	await db.batch([db.prepare("DELETE FROM memories"), db.prepare("DELETE FROM pending_deletes")]);
});

const search = (query: string, prefix = "/") => searchMemories(db, toFtsQuery(query, "all")!, prefix, 10);

describe("writeMemory", () => {
	it("creates, then updates only at the expected version", async () => {
		expect(await writeMemory(db, "/a.md", "one", "new")).toMatchObject({ ok: true, version: 1, created: true });
		expect(await writeMemory(db, "/a.md", "dup", "new")).toMatchObject({ ok: false, kind: "conflict" });
		expect(await writeMemory(db, "/a.md", "two", 1)).toMatchObject({ ok: true, version: 2, created: false });
		expect(await writeMemory(db, "/a.md", "stale", 1)).toMatchObject({
			ok: false,
			kind: "conflict",
			current: { version: 2, content: "two" },
		});
		expect(await writeMemory(db, "/missing.md", "x", 3)).toEqual({ ok: false, kind: "not_found" });
	});

	it("rejects a file re-created at the same version when content is expected", async () => {
		await writeMemory(db, "/a.md", "old", "new");
		await deleteMemory(db, "/a.md", 1);
		await writeMemory(db, "/a.md", "recreated", "new");
		expect(await writeMemory(db, "/a.md", "old, edited", 1, "old")).toMatchObject({
			ok: false,
			kind: "conflict",
			current: { version: 1, content: "recreated" },
		});
		expect(await writeMemory(db, "/a.md", "recreated, edited", 1, "recreated")).toMatchObject({
			ok: true,
			version: 2,
		});
	});

	it("overwrites without if_version", async () => {
		await writeMemory(db, "/a.md", "one");
		expect(await writeMemory(db, "/a.md", "two")).toMatchObject({ ok: true, version: 2 });
	});
});

describe("listMemories and readMemories", () => {
	it("treats '_' in a prefix literally", async () => {
		await writeMemory(db, "/people/sam_x.md", "a");
		await writeMemory(db, "/people/samyx.md", "b");
		expect((await listMemories(db, "/people/sam_")).map((f) => f.path)).toEqual(["/people/sam_x.md"]);
		expect(await listMemories(db, "/")).toHaveLength(2);
	});

	it("reports only files that exist", async () => {
		await writeMemory(db, "/a.md", "a");
		expect([...(await readMemories(db, ["/a.md", "/b.md"])).keys()]).toEqual(["/a.md"]);
	});
});

describe("editMemory", () => {
	beforeEach(async () => {
		await writeMemory(db, "/a.md", "likes tea\nlikes cake\n", "new");
	});

	it("replaces a unique passage and bumps the version", async () => {
		expect(await editMemory(db, "/a.md", "tea", "coffee", 1)).toMatchObject({ ok: true, version: 2 });
		expect((await readMemory(db, "/a.md"))?.content).toBe("likes coffee\nlikes cake\n");
	});

	it("rejects zero or multiple matches without writing", async () => {
		expect(await editMemory(db, "/a.md", "juice", "x", 1)).toEqual({ ok: false, kind: "match_count", matches: 0 });
		expect(await editMemory(db, "/a.md", "likes", "x", 1)).toEqual({ ok: false, kind: "match_count", matches: 2 });
		expect((await readMemory(db, "/a.md"))?.version).toBe(1);
	});

	it("rejects a stale version and a missing file", async () => {
		expect(await editMemory(db, "/a.md", "tea", "x", 9)).toMatchObject({ ok: false, kind: "conflict" });
		expect(await editMemory(db, "/b.md", "tea", "x", 1)).toEqual({ ok: false, kind: "not_found" });
	});

	it("rejects a result over the size limit", async () => {
		expect(await editMemory(db, "/a.md", "tea", "x".repeat(100_001), 1)).toMatchObject({
			ok: false,
			kind: "too_large",
		});
	});
});

describe("appendMemory", () => {
	it("creates with 'new', then appends on a new line", async () => {
		expect(await appendMemory(db, "/log.md", "- first", "new")).toMatchObject({ ok: true, version: 1 });
		expect(await appendMemory(db, "/log.md", "- second", 1)).toMatchObject({ ok: true, version: 2 });
		expect((await readMemory(db, "/log.md"))?.content).toBe("- first\n- second");
		expect(await appendMemory(db, "/log.md", "- third", 1)).toMatchObject({ ok: false, kind: "conflict" });
		expect(await appendMemory(db, "/log.md", "dup", "new")).toMatchObject({ ok: false, kind: "conflict" });
	});
});

describe("deleteMemory", () => {
	it("needs the current version and records a pending GitHub delete", async () => {
		await writeMemory(db, "/a.md", "a");
		expect(await deleteMemory(db, "/a.md", 2)).toMatchObject({ ok: false, kind: "conflict" });
		expect(await deleteMemory(db, "/a.md", 1)).toEqual({ ok: true });
		expect(await deleteMemory(db, "/a.md", 1)).toEqual({ ok: false, kind: "not_found" });
		expect((await db.prepare("SELECT path FROM pending_deletes").all()).results).toEqual([{ path: "/a.md" }]);
	});

	it("clears the pending delete when the file is re-created", async () => {
		await writeMemory(db, "/a.md", "a");
		await deleteMemory(db, "/a.md", 1);
		await writeMemory(db, "/a.md", "back", "new");
		expect((await db.prepare("SELECT path FROM pending_deletes").all()).results).toEqual([]);
	});
});

describe("searchMemories", () => {
	beforeEach(async () => {
		await writeMemory(db, "/people/sam.md", "# Sam\nBirthday is 3 March. Loves climbing.");
		await writeMemory(db, "/topics/food.md", "Prefers oat milk coffee.");
	});

	it("matches content by word prefix, with a highlighted snippet", async () => {
		const hits = await search("birth");
		expect(hits.map((h) => h.path)).toEqual(["/people/sam.md"]);
		expect(hits[0].snippet).toContain("**Birthday**");
	});

	it("matches path words and respects the prefix", async () => {
		expect((await search("food")).map((h) => h.path)).toEqual(["/topics/food.md"]);
		expect(await search("coffee", "/people/")).toEqual([]);
	});

	it("follows edits and deletes", async () => {
		await editMemory(db, "/topics/food.md", "oat milk", "soy milk", 1);
		expect(await search("oat")).toEqual([]);
		expect((await search("soy")).map((h) => h.path)).toEqual(["/topics/food.md"]);
		await deleteMemory(db, "/topics/food.md", 2);
		expect(await search("soy")).toEqual([]);
	});
});
