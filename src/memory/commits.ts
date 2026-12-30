/**
 * Commit messages for the private backup repo. They follow the code repo's
 * convention: a Conventional Commit subject, then one `* ` bullet per change,
 * taken from the change notes the AI passed with each write.
 */

export const MAX_NOTES_PER_CHANGE = 10;
export const MAX_NOTE_LENGTH = 200;
const WRAP_AT = 72;

/**
 * Turns a change_note into bullet texts: one per non-empty line, with any
 * leading `-` or `*` removed, at most 10 lines of at most 200 characters.
 */
export function cleanNotes(note: string): string[] {
	return note
		.split(/\r?\n/)
		.map((line) =>
			line
				.trim()
				.replace(/^[-*]\s*/, "")
				.trim(),
		)
		.filter((line) => line !== "")
		.slice(0, MAX_NOTES_PER_CHANGE)
		.map((line) =>
			line.length > MAX_NOTE_LENGTH
				? `${line.slice(0, MAX_NOTE_LENGTH - 1)}…`
				: line,
		);
}

export type CommitKind = "add" | "update" | "remove";

/** Builds e.g. "docs: update people/sam.md", a blank line, then the notes as wrapped bullets. */
export function commitMessage(
	kind: CommitKind,
	path: string,
	notes: string[],
): string {
	const subject = `docs: ${kind} ${path.replace(/^\//, "")}`;
	if (notes.length === 0) return subject;
	return `${subject}\n\n${notes.map(bullet).join("\n")}`;
}

/** Formats one note as a `* ` bullet wrapped at 72 characters, continuation lines indented by two spaces. */
function bullet(note: string): string {
	const lines: string[] = [];
	let line = "*";
	for (const word of note.split(/\s+/)) {
		if (line.length > 2 && line.length + 1 + word.length > WRAP_AT) {
			lines.push(line);
			line = " ";
		}
		line += ` ${word}`;
	}
	lines.push(line);
	return lines.join("\n");
}
