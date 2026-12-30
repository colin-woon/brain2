import { describe, expect, it } from "vitest";
import { appendOnNewLine, likePrefix, replaceOnce, toFtsQuery } from "./text";

describe("replaceOnce", () => {
	it("replaces a unique match", () => {
		expect(replaceOnce("a b c", "b", "X")).toEqual({
			ok: true,
			content: "a X c",
		});
	});

	it("rejects zero or multiple matches", () => {
		expect(replaceOnce("a b c", "z", "X")).toEqual({ ok: false, matches: 0 });
		expect(replaceOnce("b a b", "b", "X")).toEqual({ ok: false, matches: 2 });
	});

	it("treats special characters literally", () => {
		expect(replaceOnce("cost: $5 (approx.)", "$5 (approx.)", "$6")).toEqual({
			ok: true,
			content: "cost: $6",
		});
	});

	it("can delete a passage", () => {
		expect(replaceOnce("keep\ndrop\n", "drop\n", "")).toEqual({
			ok: true,
			content: "keep\n",
		});
	});
});

describe("appendOnNewLine", () => {
	it("adds a newline only when needed", () => {
		expect(appendOnNewLine("line", "next")).toBe("line\nnext");
		expect(appendOnNewLine("line\n", "next")).toBe("line\nnext");
		expect(appendOnNewLine("", "first")).toBe("first");
	});
});

describe("toFtsQuery", () => {
	it("quotes each word as a prefix term", () => {
		expect(toFtsQuery("Sam birthday", "all")).toBe('"sam"* AND "birthday"*');
		expect(toFtsQuery("Sam birthday", "any")).toBe('"sam"* OR "birthday"*');
	});

	it("neutralises FTS5 syntax and punctuation", () => {
		expect(toFtsQuery('NOT "x" OR (y*) -z', "all")).toBe(
			'"not"* AND "x"* AND "or"* AND "y"* AND "z"*',
		);
	});

	it("keeps non-ASCII words and drops duplicates", () => {
		expect(toFtsQuery("café café", "all")).toBe('"café"*');
	});

	it("returns null when there are no words", () => {
		expect(toFtsQuery("?! --", "all")).toBeNull();
	});
});

describe("likePrefix", () => {
	it("escapes LIKE wildcards", () => {
		expect(likePrefix("/a_b%")).toBe("/a\\_b\\%%");
	});
});
