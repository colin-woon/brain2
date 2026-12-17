import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { validateContent, validatePath, validatePrefix } from "./paths";
import {
	deleteMemory,
	listMemories,
	type MemoryFile,
	readMemories,
	writeMemory,
} from "./store";

/** The only GitHub login allowed to use the memory tools. */
const ALLOWED_LOGIN = "colin-woon";
const MAX_READ_PATHS = 20;

type ToolResult = {
	content: { type: "text"; text: string }[];
	isError?: boolean;
};

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Runs a handler only for the allowed user, and turns unexpected errors into a readable message. */
function guarded<A>(login: string | undefined, handler: (args: A) => Promise<ToolResult>) {
	return async (args: A): Promise<ToolResult> => {
		if (login !== ALLOWED_LOGIN) {
			return fail("Not authorized: this memory server only serves its owner's GitHub account.");
		}
		try {
			return await handler(args);
		} catch (error) {
			// Log the error type only: never memory content or secrets.
			console.error("memory tool failed:", error instanceof Error ? error.name : "unknown");
			return fail("The memory server hit an internal error. Try again in a moment.");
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

const pathSchema = z
	.string()
	.describe("Memory file path, e.g. '/people/sam.md'. Lowercase letters, digits, '-', '_' and '/', ending in '.md'.");

export function registerMemoryTools(server: McpServer, db: D1Database, login: string | undefined) {
	server.registerTool(
		"list_memories",
		{
			description:
				"List the user's saved memory files (paths, sizes, last update). Call this at the start of a conversation, " +
				"and before saying you don't know something about the user, to see what is saved. " +
				"Then use read_memory on the files that look relevant.",
			inputSchema: z.object({
				prefix: z
					.string()
					.default("/")
					.describe("Only list paths starting with this, e.g. '/people/'. Defaults to '/' (everything)."),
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
			const lines = files.map((f) => `${f.path}  (${f.size} bytes, updated ${f.updated_at})`);
			return ok(`${files.length} memory file(s) under '${prefix}':\n${lines.join("\n")}`);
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
				paths: z.array(pathSchema).max(MAX_READ_PATHS).optional().describe("Several paths to read at once."),
			}),
			annotations: { readOnlyHint: true },
		},
		guarded(login, async ({ path, paths }) => {
			const wanted = [...new Set([...(path ? [path] : []), ...(paths ?? [])])];
			if (wanted.length === 0) return fail("Give a path or a list of paths to read.");
			if (wanted.length > MAX_READ_PATHS) {
				return fail(`Too many paths: read at most ${MAX_READ_PATHS} at a time.`);
			}
			for (const p of wanted) {
				const error = validatePath(p);
				if (error) return fail(error);
			}
			const found = await readMemories(db, wanted);
			const sections = wanted.map((p) => {
				const file = found.get(p);
				if (!file) return `=== ${p} ===\nNot found: no memory file at this path.`;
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
				"overwriting it blindly. Pass if_version (the version you read) when updating, or \"new\" when creating, " +
				"so a change made from another AI in the meantime isn't lost.",
			inputSchema: z.object({
				path: pathSchema,
				content: z.string().describe("The full markdown content of the file."),
				if_version: z
					.union([z.number().int().positive(), z.literal("new")])
					.optional()
					.describe(
						'Version you read the file at, or "new" if the file must not exist yet. On mismatch the write is rejected and the current content is returned.',
					),
			}),
		},
		guarded(login, async ({ path, content, if_version }) => {
			const error = validatePath(path) ?? validateContent(content);
			if (error) return fail(error);
			const result = await writeMemory(db, path, content, if_version);
			if (!result.ok) {
				if (result.kind === "conflict") return fail(conflictMessage(result.current));
				return fail(
					`Not found: ${path} does not exist, so version ${if_version} cannot match. Use if_version "new" to create it.`,
				);
			}
			const action = result.created ? "Created" : "Updated";
			return ok(`${action} ${path} (now version ${result.version}).`);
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
				if_version: z.number().int().positive().describe("The version you last read (from read_memory)."),
			}),
			annotations: { destructiveHint: true },
		},
		guarded(login, async ({ path, if_version }) => {
			const error = validatePath(path);
			if (error) return fail(error);
			const result = await deleteMemory(db, path, if_version);
			if (!result.ok) {
				if (result.kind === "conflict") return fail(conflictMessage(result.current));
				return fail(`Not found: no memory file at ${path}.`);
			}
			return ok(`Deleted ${path}.`);
		}),
	);
}
