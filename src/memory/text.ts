/** Pure text helpers for editing and searching memory files. */

export type ReplaceResult =
	{ ok: true; content: string } | { ok: false; matches: number };

/** Replaces `oldStr` with `newStr` only if it occurs exactly once in `content`. */
export function replaceOnce(
	content: string,
	oldStr: string,
	newStr: string,
): ReplaceResult {
	const matches = content.split(oldStr).length - 1;
	if (matches !== 1) return { ok: false, matches };
	const at = content.indexOf(oldStr);
	return {
		ok: true,
		content: content.slice(0, at) + newStr + content.slice(at + oldStr.length),
	};
}

/** Appends `addition` on a new line, without adding a blank line if `existing` already ends with one. */
export function appendOnNewLine(existing: string, addition: string): string {
	if (existing === "" || existing.endsWith("\n")) return existing + addition;
	return `${existing}\n${addition}`;
}

const MAX_SEARCH_TERMS = 20;

/**
 * Turns free text into a safe FTS5 query: each word becomes a quoted prefix
 * term, so FTS5 operators and punctuation in the input can't cause syntax
 * errors. `all` requires every term; `any` matches files with at least one.
 * Returns null if the text has no words.
 */
export function toFtsQuery(text: string, mode: "all" | "any"): string | null {
	const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
	if (!words) return null;
	const terms = [...new Set(words)]
		.slice(0, MAX_SEARCH_TERMS)
		.map((w) => `"${w}"*`);
	return terms.join(mode === "all" ? " AND " : " OR ");
}

/** Escapes a path prefix for `LIKE ... ESCAPE '\'` ('_' is a valid path character). */
export function likePrefix(prefix: string): string {
	return `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
