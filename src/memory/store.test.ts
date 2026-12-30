import { beforeEach, describe, expect, it } from "vitest";
import { useTestD1 } from "../test/d1";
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

const getDb = useTestD1();
let db: D1Database;
beforeEach(() => {
	db = getDb();
});

const search = (query: string, prefix = "/") => {
	const fts = toFtsQuery(query, "all");
	if (!fts) throw new Error(`Expected searchable FTS query for: ${query}`);
	return searchMemories(db, fts, prefix, 10);
};

describe("writeMemory", () => {
	it("creates, then updates only at the expected version", async () => {
		expect(await writeMemory(db, "/a.md", "one", "new")).toMatchObject({
			ok: true,
			version: 1,
			created: true,
		});
		expect(await writeMemory(db, "/a.md", "dup", "new")).toMatchObject({
			ok: false,
			kind: "conflict",
		});
		expect(await writeMemory(db, "/a.md", "two", 1)).toMatchObject({
			ok: true,
			version: 2,
			created: false,
		});
		expect(await writeMemory(db, "/a.md", "stale", 1)).toMatchObject({
			ok: false,
			kind: "conflict",
			current: { version: 2, content: "two" },
		});
		expect(await writeMemory(db, "/missing.md", "x", 3)).toEqual({
			ok: false,
			kind: "not_found",
		});
	});

	it("rejects a file re-created at the same version when content is expected", async () => {
		await writeMemory(db, "/a.md", "old", "new");
		await deleteMemory(db, "/a.md", 1);
		await writeMemory(db, "/a.md", "recreated", "new");
		expect(
			await writeMemory(db, "/a.md", "old, edited", 1, "old"),
		).toMatchObject({
			ok: false,
			kind: "conflict",
			current: { version: 1, content: "recreated" },
		});
		expect(
			await writeMemory(db, "/a.md", "recreated, edited", 1, "recreated"),
		).toMatchObject({
			ok: true,
			version: 2,
		});
	});

	it("overwrites without if_version", async () => {
		await writeMemory(db, "/a.md", "one");
		expect(await writeMemory(db, "/a.md", "two")).toMatchObject({
			ok: true,
			version: 2,
		});
	});
});

describe("listMemories and readMemories", () => {
	it("treats '_' in a prefix literally", async () => {
		await writeMemory(db, "/people/sam_x.md", "a");
		await writeMemory(db, "/people/samyx.md", "b");
		expect((await listMemories(db, "/people/sam_")).map((f) => f.path)).toEqual(
			["/people/sam_x.md"],
		);
		expect(await listMemories(db, "/")).toHaveLength(2);
	});

	it("reports only files that exist", async () => {
		await writeMemory(db, "/a.md", "a");
		expect([...(await readMemories(db, ["/a.md", "/b.md"])).keys()]).toEqual([
			"/a.md",
		]);
	});
});

describe("editMemory", () => {
	beforeEach(async () => {
		await writeMemory(db, "/a.md", "likes tea\nlikes cake\n", "new");
	});

	it("replaces a unique passage and bumps the version", async () => {
		expect(await editMemory(db, "/a.md", "tea", "coffee", 1)).toMatchObject({
			ok: true,
			version: 2,
		});
		expect((await readMemory(db, "/a.md"))?.content).toBe(
			"likes coffee\nlikes cake\n",
		);
	});

	it("rejects zero or multiple matches without writing", async () => {
		expect(await editMemory(db, "/a.md", "juice", "x", 1)).toEqual({
			ok: false,
			kind: "match_count",
			matches: 0,
		});
		expect(await editMemory(db, "/a.md", "likes", "x", 1)).toEqual({
			ok: false,
			kind: "match_count",
			matches: 2,
		});
		expect((await readMemory(db, "/a.md"))?.version).toBe(1);
	});

	it("rejects a stale version and a missing file", async () => {
		expect(await editMemory(db, "/a.md", "tea", "x", 9)).toMatchObject({
			ok: false,
			kind: "conflict",
		});
		expect(await editMemory(db, "/b.md", "tea", "x", 1)).toEqual({
			ok: false,
			kind: "not_found",
		});
	});

	it("rejects a result over the size limit", async () => {
		expect(
			await editMemory(db, "/a.md", "tea", "x".repeat(100_001), 1),
		).toMatchObject({
			ok: false,
			kind: "too_large",
		});
	});
});

describe("appendMemory", () => {
	it("creates with 'new', then appends on a new line", async () => {
		expect(await appendMemory(db, "/log.md", "- first", "new")).toMatchObject({
			ok: true,
			version: 1,
		});
		expect(await appendMemory(db, "/log.md", "- second", 1)).toMatchObject({
			ok: true,
			version: 2,
		});
		expect((await readMemory(db, "/log.md"))?.content).toBe(
			"- first\n- second",
		);
		expect(await appendMemory(db, "/log.md", "- third", 1)).toMatchObject({
			ok: false,
			kind: "conflict",
		});
		expect(await appendMemory(db, "/log.md", "dup", "new")).toMatchObject({
			ok: false,
			kind: "conflict",
		});
	});
});

describe("deleteMemory", () => {
	it("needs the current version and records a pending GitHub delete", async () => {
		await writeMemory(db, "/a.md", "a");
		expect(await deleteMemory(db, "/a.md", 2)).toMatchObject({
			ok: false,
			kind: "conflict",
		});
		expect(await deleteMemory(db, "/a.md", 1)).toEqual({ ok: true });
		expect(await deleteMemory(db, "/a.md", 1)).toEqual({
			ok: false,
			kind: "not_found",
		});
		expect(
			(await db.prepare("SELECT path FROM pending_deletes").all()).results,
		).toEqual([{ path: "/a.md" }]);
	});

	it("clears the pending delete when the file is re-created", async () => {
		await writeMemory(db, "/a.md", "a");
		await deleteMemory(db, "/a.md", 1);
		await writeMemory(db, "/a.md", "back", "new");
		expect(
			(await db.prepare("SELECT path FROM pending_deletes").all()).results,
		).toEqual([]);
	});
});

describe("searchMemories", () => {
	beforeEach(async () => {
		await writeMemory(
			db,
			"/people/sam.md",
			"# Sam\nBirthday is 3 March. Loves climbing.",
		);
		await writeMemory(db, "/topics/food.md", "Prefers oat milk coffee.");
	});

	it("matches content by word prefix, with a highlighted snippet", async () => {
		const hits = await search("birth");
		expect(hits.map((h) => h.path)).toEqual(["/people/sam.md"]);
		expect(hits[0].snippet).toContain("**Birthday**");
	});

	it("matches path words and respects the prefix", async () => {
		expect((await search("food")).map((h) => h.path)).toEqual([
			"/topics/food.md",
		]);
		expect(await search("coffee", "/people/")).toEqual([]);
	});

	it("follows edits and deletes", async () => {
		await editMemory(db, "/topics/food.md", "oat milk", "soy milk", 1);
		expect(await search("oat")).toEqual([]);
		expect((await search("soy")).map((h) => h.path)).toEqual([
			"/topics/food.md",
		]);
		await deleteMemory(db, "/topics/food.md", 2);
		expect(await search("soy")).toEqual([]);
	});
});

describe("change notes", () => {
	const notes = async () =>
		(
			await db
				.prepare("SELECT path, note FROM change_notes ORDER BY id")
				.all<{ path: string; note: string }>()
		).results;

	it("stores notes with each successful change", async () => {
		await writeMemory(db, "/a.md", "one", "new", undefined, ["create a"]);
		await editMemory(db, "/a.md", "one", "two", 1, ["change one to two"]);
		await appendMemory(db, "/a.md", "three", 2, ["add three", "and more"]);
		await writeMemory(db, "/a.md", "four", undefined, undefined, [
			"replace all",
		]);
		await deleteMemory(db, "/a.md", 4, ["no longer needed"]);
		expect((await notes()).map((n) => n.note)).toEqual([
			"create a",
			"change one to two",
			"add three",
			"and more",
			"replace all",
			"no longer needed",
		]);
	});

	it("stores no notes when a change is rejected", async () => {
		await writeMemory(db, "/a.md", "one", "new");
		await writeMemory(db, "/a.md", "dup", "new", undefined, [
			"rejected create",
		]);
		await writeMemory(db, "/a.md", "stale", 9, undefined, ["rejected write"]);
		await writeMemory(db, "/missing.md", "x", 1, undefined, [
			"rejected missing",
		]);
		await editMemory(db, "/a.md", "one", "two", 9, ["rejected edit"]);
		await editMemory(db, "/a.md", "nope", "two", 1, ["rejected match"]);
		await appendMemory(db, "/a.md", "more", 9, ["rejected append"]);
		await deleteMemory(db, "/a.md", 9, ["rejected delete"]);
		expect(await notes()).toEqual([]);
	});
});
