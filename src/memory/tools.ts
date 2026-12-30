import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { cleanNotes } from "./commits";
import { validateContent, validatePath, validatePrefix } from "./paths";
import {
	appendMemory,
	deleteMemory,
	type EditResult,
	editMemory,
	listMemories,
	type MemoryFile,
	readMemories,
	searchMemories,
	writeMemory,
} from "./store";
import {
	type BackupStatus,
	backupStatus,
	type GitHubBackup,
	MAX_FILES_PER_PASS,
	type SyncSummary,
	syncAll,
} from "./sync";
import { toFtsQuery } from "./text";

/** The only GitHub login allowed to use the memory tools. */
const ALLOWED_LOGIN = "colin-woon";
const MAX_READ_PATHS = 20;
const MAX_SEARCH_RESULTS = 50;

type ToolResult = {
	content: { type: "text"; text: string }[];
	isError?: boolean;
};

const ok = (text: string): ToolResult => ({
	content: [{ type: "text", text }],
});
const fail = (text: string): ToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
});

/** Runs a handler only for the allowed user, and turns unexpected errors into a readable message. */
function guarded<A>(
	login: string | undefined,
	handler: (args: A) => Promise<ToolResult>,
) {
	return async (args: A): Promise<ToolResult> => {
		if (login !== ALLOWED_LOGIN) {
			return fail(
				"Not authorized: this memory server only serves its owner's GitHub account.",
			);
		}
		try {
			return await handler(args);
		} catch (error) {
			// Log the error type only: never memory content or secrets.
			console.error(
				"memory tool failed:",
				error instanceof Error ? error.name : "unknown",
			);
			return fail(
				"The memory server hit an internal error. Try again in a moment.",
			);
		}
	};
}

function conflictMessage(current: MemoryFile): string {
	return [
		`Version conflict: ${current.path} is now at version ${current.version} (updated ${current.updated_at}).`,
		"Merge your change into the current content below, then retry with if_version set to the current version.",
		"",
		"--- current content ---",
		current.content,
	].join("\n");
}

/** Formats the outcome of edit_memory and append_memory. */
function editOutcome(path: string, result: EditResult): ToolResult {
	if (result.ok) {
		const action = result.created ? "Created" : "Updated";
		return ok(`${action} ${path} (now version ${result.version}).`);
	}
	switch (result.kind) {
		case "conflict":
			return fail(conflictMessage(result.current));
		case "not_found":
			return fail(
				`Not found: no memory file at ${path}. Use write_memory, or append_memory with if_version "new", to create it.`,
			);
		case "match_count":
			return fail(
				result.matches === 0
					? `No match: old_str does not occur in ${path}. Read the file and copy the exact text, including whitespace.`
					: `Ambiguous: old_str occurs ${result.matches} times in ${path}. Include more surrounding text so it matches exactly once.`,
			);
		case "too_large":
			return fail(result.message);
	}
}

const versionSchema = z
	.number()
	.int()
	.positive()
	.describe(
		"The version you last read (from read_memory). If the file changed since, the call is rejected and the current content is returned.",
	);

const pathSchema = z
	.string()
	.describe(
		"Memory file path, e.g. '/people/sam.md'. Lowercase letters, digits, '-', '_' and '/', ending in '.md'.",
	);

const changeNoteSchema = z
	.string()
	.min(1)
	.max(1000)
	.describe(
		"What this change does, in a few words, for the backup history: e.g. 'change age to 31' or " +
			"'add Sam's birthday'. Each line becomes one bullet in the backup commit, so put separate changes on separate lines.",
	);

/** Parses a change_note into commit bullets, or returns an error message. */
function parseNote(note: string): { notes: string[] } | { error: string } {
	const notes = cleanNotes(note);
	return notes.length > 0
		? { notes }
		: {
				error:
					"change_note is empty: say in a few words what this change does.",
			};
}

/** Formats sync_backup's reply: what the pass did (if it ran), then what is still waiting. */
function statusReport(
	summary: SyncSummary | null,
	status: BackupStatus,
): string {
	const lines: string[] = [];
	if (summary) {
		const done = summary.attempted - summary.failed;
		lines.push(
			summary.attempted === 0
				? "Nothing to sync: every change was already backed up."
				: `Synced ${done} of ${summary.attempted} file(s)${summary.failed ? `; ${summary.failed} failed and will be retried` : ""}.`,
		);
	}
	const waiting = status.pending + status.failed + status.pendingDeletes;
	if (waiting === 0) {
		lines.push("Backup status: everything is backed up.");
	} else {
		lines.push(
			`Backup status: ${status.pending} file(s) pending, ${status.failed} failed, ${status.pendingDeletes} deletion(s) waiting.`,
		);
		if (status.oldestUnsynced)
			lines.push(`Oldest change not backed up: ${status.oldestUnsynced}.`);
		if (status.failedPaths.length)
			lines.push(`Failed: ${status.failedPaths.join(", ")}.`);
		if (summary && summary.attempted === MAX_FILES_PER_PASS) {
			lines.push(
				"More remain than one pass handles: call sync_backup again to continue.",
			);
		}
	}
	return lines.join("\n");
}

/**
 * Registers the memory tools. `onChange` is called with the path after every
 * successful create, update or delete (used to start the GitHub backup sync).
 * `backup` is null when the GitHub backup is not configured.
 */
export function registerMemoryTools(
	server: McpServer,
	db: D1Database,
	login: string | undefined,
	backup: GitHubBackup | null,
	onChange: (path: string) => void = () => {},
) {
	server.registerTool(
		"list_memories",
		{
			description:
				"List the user's saved memory files (paths, sizes, last update). Call this at the start of a conversation, " +
				"and before saying you don't know something about the user, to see what is saved. " +
				"Then use read_memory on the files that look relevant, or search_memories to find a topic by keyword.",
			inputSchema: z.object({
				prefix: z
					.string()
					.default("/")
					.describe(
						"Only list paths starting with this, e.g. '/people/'. Defaults to '/' (everything).",
					),
			}),
			annotations: { readOnlyHint: true },
		},
		guarded(login, async ({ prefix }) => {
			const error = validatePrefix(prefix);
			if (error) return fail(error);
			const files = await listMemories(db, prefix);
			if (files.length === 0) {
				return ok(`No memory files under '${prefix}'.`);
			}
			const lines = files.map(
				(f) => `${f.path}  (${f.size} bytes, updated ${f.updated_at})`,
			);
			return ok(
				`${files.length} memory file(s) under '${prefix}':\n${lines.join("\n")}`,
			);
		}),
	);

	server.registerTool(
		"read_memory",
		{
			description:
				"Read one or more of the user's memory files. Returns each file's markdown and its version number; " +
				"pass that version as if_version when you later change or delete the file. " +
				`Give either path or paths (up to ${MAX_READ_PATHS}).`,
			inputSchema: z.object({
				path: pathSchema.optional(),
				paths: z
					.array(pathSchema)
					.max(MAX_READ_PATHS)
					.optional()
					.describe("Several paths to read at once."),
			}),
			annotations: { readOnlyHint: true },
		},
		guarded(login, async ({ path, paths }) => {
			const wanted = [...new Set([...(path ? [path] : []), ...(paths ?? [])])];
			if (wanted.length === 0)
				return fail("Give a path or a list of paths to read.");
			if (wanted.length > MAX_READ_PATHS) {
				return fail(
					`Too many paths: read at most ${MAX_READ_PATHS} at a time.`,
				);
			}
			for (const p of wanted) {
				const error = validatePath(p);
				if (error) return fail(error);
			}
			const found = await readMemories(db, wanted);
			const sections = wanted.map((p) => {
				const file = found.get(p);
				if (!file)
					return `=== ${p} ===\nNot found: no memory file at this path.`;
				return `=== ${p} (version ${file.version}, updated ${file.updated_at}) ===\n${file.content}`;
			});
			return ok(sections.join("\n\n"));
		}),
	);

	server.registerTool(
		"write_memory",
		{
			description:
				"Save durable facts about the user (who they are, people in their life, ongoing projects, preferences) " +
				"as a markdown file. Use one file per subject, e.g. '/people/sam.md', '/projects/brain2.md', '/preferences.md'. " +
				"This replaces the whole file: read the file first and write back the updated full content rather than " +
				"overwriting it blindly. For small changes prefer edit_memory (replace one passage) or append_memory (add to the end). " +
				'Pass if_version (the version you read) when updating, or "new" when creating, ' +
				"so a change made from another AI in the meantime isn't lost.",
			inputSchema: z.object({
				path: pathSchema,
				content: z.string().describe("The full markdown content of the file."),
				change_note: changeNoteSchema,
				if_version: z
					.union([z.number().int().positive(), z.literal("new")])
					.optional()
					.describe(
						'Version you read the file at, or "new" if the file must not exist yet. On mismatch the write is rejected and the current content is returned.',
					),
			}),
		},
		guarded(login, async ({ path, content, if_version, change_note }) => {
			const error = validatePath(path) ?? validateContent(content);
			if (error) return fail(error);
			const note = parseNote(change_note);
			if ("error" in note) return fail(note.error);
			const result = await writeMemory(
				db,
				path,
				content,
				if_version,
				undefined,
				note.notes,
			);
			if (!result.ok) {
				if (result.kind === "conflict")
					return fail(conflictMessage(result.current));
				return fail(
					`Not found: ${path} does not exist, so version ${if_version} cannot match. Use if_version "new" to create it.`,
				);
			}
			onChange(path);
			const action = result.created ? "Created" : "Updated";
			return ok(`${action} ${path} (now version ${result.version}).`);
		}),
	);

	server.registerTool(
		"edit_memory",
		{
			description:
				"Change part of a memory file by replacing one exact passage (old_str) with new text (new_str). " +
				"Cheaper and safer than rewriting the whole file with write_memory. old_str must occur exactly once: " +
				"copy it from read_memory, including whitespace, and add surrounding text if it is not unique. " +
				"Use an empty new_str to remove the passage.",
			inputSchema: z.object({
				path: pathSchema,
				old_str: z
					.string()
					.min(1)
					.describe(
						"The exact text to replace. Must occur exactly once in the file.",
					),
				new_str: z.string().describe("The replacement text."),
				if_version: versionSchema,
				change_note: changeNoteSchema,
			}),
		},
		guarded(
			login,
			async ({ path, old_str, new_str, if_version, change_note }) => {
				const error = validatePath(path);
				if (error) return fail(error);
				const note = parseNote(change_note);
				if ("error" in note) return fail(note.error);
				const result = await editMemory(
					db,
					path,
					old_str,
					new_str,
					if_version,
					note.notes,
				);
				if (result.ok) onChange(path);
				return editOutcome(path, result);
			},
		),
	);

	server.registerTool(
		"append_memory",
		{
			description:
				"Add text to the end of a memory file, on a new line: for example a new fact, a dated log entry or a list item. " +
				'Pass the version you last read as if_version, or "new" to create the file with this text.',
			inputSchema: z.object({
				path: pathSchema,
				content: z
					.string()
					.min(1)
					.describe("The markdown to add at the end of the file."),
				if_version: z
					.union([z.number().int().positive(), z.literal("new")])
					.describe(
						'The version you last read (from read_memory), or "new" to create the file.',
					),
				change_note: changeNoteSchema,
			}),
		},
		guarded(login, async ({ path, content, if_version, change_note }) => {
			const error = validatePath(path) ?? validateContent(content);
			if (error) return fail(error);
			const note = parseNote(change_note);
			if ("error" in note) return fail(note.error);
			const result = await appendMemory(
				db,
				path,
				content,
				if_version,
				note.notes,
			);
			if (result.ok) onChange(path);
			return editOutcome(path, result);
		}),
	);

	server.registerTool(
		"search_memories",
		{
			description:
				"Search the user's memory files by keywords (matched against file paths and content, including word " +
				"prefixes). Use it when you need something about the user and list_memories doesn't show an obvious file. " +
				"Returns paths with a short snippet; read_memory the results to get full content.",
			inputSchema: z.object({
				query: z
					.string()
					.min(1)
					.describe("Keywords, e.g. 'sam birthday' or 'coffee preference'."),
				prefix: z
					.string()
					.default("/")
					.describe("Only search paths starting with this, e.g. '/people/'."),
				limit: z
					.number()
					.int()
					.min(1)
					.max(MAX_SEARCH_RESULTS)
					.default(10)
					.describe("Maximum results (default 10)."),
			}),
			annotations: { readOnlyHint: true },
		},
		guarded(login, async ({ query, prefix, limit }) => {
			const error = validatePrefix(prefix);
			if (error) return fail(error);
			const strict = toFtsQuery(query, "all");
			if (!strict)
				return fail(
					"The query has no searchable words. Use letters or digits.",
				);
			// Prefer files with every keyword; fall back to any keyword.
			let hits = await searchMemories(db, strict, prefix, limit);
			let note = "";
			const loose = toFtsQuery(query, "any");
			if (hits.length === 0 && loose) {
				hits = await searchMemories(db, loose, prefix, limit);
				note =
					" (no file matched every keyword; showing files that match some)";
			}
			if (hits.length === 0)
				return ok(`No memory files match '${query}' under '${prefix}'.`);
			const lines = hits.map(
				(h) =>
					`${h.path}  (updated ${h.updated_at})\n  ${h.snippet.replace(/\s+/g, " ").trim()}`,
			);
			return ok(
				`${hits.length} result(s) for '${query}'${note}:\n${lines.join("\n")}`,
			);
		}),
	);

	server.registerTool(
		"delete_memory",
		{
			description:
				"Delete one of the user's memory files. Only do this when the user asks, or when a file is obsolete " +
				"(e.g. its content was merged into another file). Requires the version you last read.",
			inputSchema: z.object({
				path: pathSchema,
				if_version: versionSchema,
				change_note: changeNoteSchema.describe(
					"Why the file is being deleted, for the backup history: e.g. 'merge into people/sam.md'.",
				),
			}),
			annotations: { destructiveHint: true },
		},
		guarded(login, async ({ path, if_version, change_note }) => {
			const error = validatePath(path);
			if (error) return fail(error);
			const note = parseNote(change_note);
			if ("error" in note) return fail(note.error);
			const result = await deleteMemory(db, path, if_version, note.notes);
			if (!result.ok) {
				if (result.kind === "conflict")
					return fail(conflictMessage(result.current));
				return fail(`Not found: no memory file at ${path}.`);
			}
			onChange(path);
			return ok(`Deleted ${path}.`);
		}),
	);

	server.registerTool(
		"sync_backup",
		{
			description:
				"Back up pending memory changes to the user's private GitHub repo now, and report the backup status. " +
				"Changes are already backed up automatically, so use this only when the user asks to sync or to check the backup. " +
				"Set status_only to just report what is not backed up yet.",
			inputSchema: z.object({
				status_only: z
					.boolean()
					.default(false)
					.describe("Only report the status; don't sync."),
			}),
		},
		guarded(login, async ({ status_only }) => {
			if (!backup) {
				const status = await backupStatus(db);
				return ok(
					`The GitHub backup is not configured on this server, so nothing was synced.\n${statusReport(null, status)}`,
				);
			}
			const summary = status_only ? null : await syncAll(db, backup);
			return ok(statusReport(summary, await backupStatus(db)));
		}),
	);
}
