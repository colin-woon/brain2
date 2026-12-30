import { env, waitUntil } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { GitHubHandler } from "./github-handler";
import { backupFromEnv, syncAll, syncFileSafely } from "./memory/sync";
import { registerMemoryTools } from "./memory/tools";
import type { Props } from "./utils";

/** Sent to clients on connect, so every AI uses the memory the same way. */
const INSTRUCTIONS = [
	"brain2 is the user's personal memory, shared by every AI they use (Claude, ChatGPT, Gemini and others).",
	"It holds markdown files addressed by path, one file per subject, e.g. /profile.md or /people/sam.md.",
	"Call list_memories at the start of a conversation, read /profile.md for baseline context, formatting conventions and the file index, then read other relevant files before answering about the user.",
	"Save durable facts as they come up. Read a file before changing it and pass its version as if_version.",
	"Keep notes easy for a human to scan: follow any formatting or emoji conventions in /profile.md (e.g. one relevant emoji on headings and key status/callout items, always paired with text so search still matches, and never in file paths or YAML frontmatter).",
	"Every change needs a change_note: a few words on what changed (e.g. 'change age to 31'). It becomes a bullet in the backup history.",
	"Changes are backed up to a private GitHub repo automatically; call sync_backup only when the user asks to sync or check the backup.",
].join("\n");

function createServer() {
	const server = new McpServer(
		{ name: "brain2", version: "1.0.0" },
		{ instructions: INSTRUCTIONS },
	);
	// Context from the auth process, encrypted and stored in the auth token.
	const props = getMcpAuthContext()?.props as Props | undefined;
	const backup = backupFromEnv(env);
	registerMemoryTools(server, env.DB, props?.login, backup, (path) => {
		// Mirror the change to GitHub after the response; the cron pass retries failures.
		if (backup) waitUntil(syncFileSafely(env.DB, backup, path));
	});
	return server;
}

const mcpHandler = createMcpHandler(createServer);
const apiHandler = {
	fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
		return mcpHandler(request, bindings, ctx);
	},
} satisfies ExportedHandler<Env>;

const oauthProvider = new OAuthProvider<Env>({
	apiHandler,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: {
		fetch: (request, bindings, ctx) =>
			GitHubHandler.fetch(request, bindings, ctx),
	},
	tokenEndpoint: "/token",
	// The URL MCP clients connect to. Every token is bound to it.
	resourceMetadata: { resource: env.MCP_RESOURCE },
});

export default {
	fetch: (request, bindings, ctx) =>
		oauthProvider.fetch(request, bindings, ctx),
	// Cron Trigger: retry failed or pending GitHub backup syncs.
	scheduled(_controller, bindings, ctx) {
		const backup = backupFromEnv(bindings);
		if (backup) ctx.waitUntil(syncAll(bindings.DB, backup));
	},
} satisfies ExportedHandler<Env>;
