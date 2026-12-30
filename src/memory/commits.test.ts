import { describe, expect, it } from "vitest";
import {
	cleanNotes,
	commitMessage,
	MAX_NOTE_LENGTH,
	MAX_NOTES_PER_CHANGE,
} from "./commits";

describe("cleanNotes", () => {
	it("splits lines and strips bullet markers and blank lines", () => {
		expect(
			cleanNotes(
				"* change age to 31\n\n- add Sam's birthday  \r\n  plain line",
			),
		).toEqual(["change age to 31", "add Sam's birthday", "plain line"]);
	});

	it("returns nothing for blank input", () => {
		expect(cleanNotes("  \n * \n-")).toEqual([]);
	});

	it("caps the number and length of notes", () => {
		expect(
			cleanNotes(Array.from({ length: 15 }, (_, i) => `n${i}`).join("\n")),
		).toHaveLength(MAX_NOTES_PER_CHANGE);
		const [long] = cleanNotes("x".repeat(500));
		expect(long).toHaveLength(MAX_NOTE_LENGTH);
		expect(long.endsWith("…")).toBe(true);
	});
});

describe("commitMessage", () => {
	it("uses a Conventional Commit subject without the leading slash", () => {
		expect(commitMessage("add", "/people/sam.md", [])).toBe(
			"docs: add people/sam.md",
		);
		expect(commitMessage("update", "/profile.md", [])).toBe(
			"docs: update profile.md",
		);
		expect(commitMessage("remove", "/old.md", [])).toBe("docs: remove old.md");
	});

	it("puts notes as bullets after a blank line", () => {
		expect(
			commitMessage("update", "/profile.md", ["change age to 31", "add city"]),
		).toBe("docs: update profile.md\n\n* change age to 31\n* add city");
	});

	it("wraps long bullets at 72 characters with a two-space indent", () => {
		const note =
			"add the full list of coffee orders for the team offsite, including who wants oat milk and who wants none";
		const message = commitMessage("update", "/a.md", [note]);
		const body = message.split("\n").slice(2);
		expect(body.length).toBeGreaterThan(1);
		expect(body[0].startsWith("* ")).toBe(true);
		for (const line of body.slice(1)) expect(line.startsWith("  ")).toBe(true);
		for (const line of body) expect(line.length).toBeLessThanOrEqual(72);
		expect(body.map((l) => l.replace(/^[* ] /, "").trim()).join(" ")).toBe(
			note,
		);
	});
});
