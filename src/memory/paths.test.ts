import { describe, expect, it } from "vitest";
import {
	MAX_CONTENT_BYTES,
	validateContent,
	validatePath,
	validatePrefix,
} from "./paths";

describe("validatePath", () => {
	it.each([
		"/profile.md",
		"/people/sam.md",
		"/projects/brain2.md",
		"/a/b_c/d-e.md",
	])("accepts %s", (p) => expect(validatePath(p)).toBeNull());

	it.each([
		"profile.md", // no leading slash
		"/profile", // no .md
		"/Profile.md", // uppercase
		"/people//sam.md", // empty segment
		"/people/../sam.md", // traversal
		"/../sam.md",
		"/.md", // empty name
		"/people/sam.md.md", // dot inside name
		" /profile.md", // whitespace
		"/profile.md ",
		"/my notes.md",
		"/people/sam/.md",
		`/${"a".repeat(200)}.md`, // too long
	])("rejects %j", (p) => expect(validatePath(p)).not.toBeNull());
});

describe("validatePrefix", () => {
	it.each(["/", "/people/", "/people", "/people/sa", "/people/sam.md"])(
		"accepts %s",
		(p) => expect(validatePrefix(p)).toBeNull(),
	);

	it.each(["", "people/", "/People/", "/people//", "/../", "/a b/"])(
		"rejects %j",
		(p) => expect(validatePrefix(p)).not.toBeNull(),
	);
});

describe("validateContent", () => {
	it("accepts content at the limit", () => {
		expect(validateContent("a".repeat(MAX_CONTENT_BYTES))).toBeNull();
	});

	it("rejects content over the limit, counting bytes not characters", () => {
		expect(validateContent("a".repeat(MAX_CONTENT_BYTES + 1))).not.toBeNull();
		expect(
			validateContent("é".repeat(MAX_CONTENT_BYTES / 2 + 1)),
		).not.toBeNull();
	});
});
