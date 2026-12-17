import { env, waitUntil } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { GitHubHandler } from "./github-handler";
import { backupFromEnv, syncAll, syncFileSafely } from "./memory/sync";
import { registerMemoryTools } from "./memory/tools";
import type { Props } from "./utils";

function createServer() {
	const server = new McpServer({
		name: "brain2",
		version: "1.0.0",
	});
	// Context from the auth process, encrypted and stored in the auth token.
	const props = getMcpAuthContext()?.props as Props | undefined;
	registerMemoryTools(server, env.DB, props?.login, (path) => {
		// Mirror the change to GitHub after the response; the cron pass retries failures.
		const backup = backupFromEnv(env);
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
	defaultHandler: GitHubHandler as any,
	tokenEndpoint: "/token",
	// The URL MCP clients connect to. Every token is bound to it.
	resourceMetadata: { resource: env.MCP_RESOURCE },
});

export default {
	fetch: (request, bindings, ctx) => oauthProvider.fetch(request, bindings, ctx),
	// Cron Trigger: retry failed or pending GitHub backup syncs.
	scheduled(_controller, bindings, ctx) {
		const backup = backupFromEnv(bindings);
		if (backup) ctx.waitUntil(syncAll(bindings.DB, backup));
	},
} satisfies ExportedHandler<Env>;
