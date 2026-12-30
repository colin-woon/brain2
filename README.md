# brain2

My second brain for every AI I use. brain2 is a remote [MCP](https://modelcontextprotocol.io/) server on Cloudflare Workers that Claude, ChatGPT, Gemini and any other MCP client can connect to. They all read and write the same set of markdown notes about me, so what I tell one AI, the others know too.

- **Plain markdown files**, addressed by path: `/profile.md`, `/people/sam.md`, `/projects/brain2.md`.
- **The AI decides** what to save and where. The server is simple storage plus search: no embeddings, no auto-categorizing.
- **Cloudflare D1** is the source of truth: strongly consistent, with full-text search (SQLite FTS5).
- **Every change is backed up** as a readable commit in a private GitHub repo.
- **Single user.** Sign-in is through GitHub OAuth, and only one GitHub login may use the tools.

The design brief and build phases are in [docs/project-overview.md](docs/project-overview.md).

## Architecture

```mermaid
flowchart LR
    subgraph Clients["AI clients"]
        C1[Claude]
        C2[ChatGPT]
        C3[Gemini / others]
    end

    subgraph Worker["Cloudflare Worker: brain2"]
        OAuth["OAuthProvider<br/>/authorize /token /register"]
        MCP["McpServer at /mcp<br/>memory tools + login allowlist"]
        Sync["Backup sync<br/>src/memory/sync.ts"]
        Cron(["Cron, every 15 min"])
    end

    GH["GitHub OAuth<br/>(sign-in only)"]
    KV[("KV: OAUTH_KV<br/>tokens, client approvals")]
    D1[("D1: brain2<br/>memories, FTS index,<br/>change notes, sync state")]
    Repo[("Private repo<br/>brain2-memory")]

    Clients -- "MCP over HTTP + OAuth token" --> OAuth
    OAuth --> MCP
    OAuth <--> GH
    OAuth <--> KV
    MCP <--> D1
    MCP -- "waitUntil after each change<br/>or sync_backup" --> Sync
    Cron --> Sync
    Sync <--> D1
    Sync -- "Contents API commits<br/>(fine-grained token)" --> Repo
```

The backup is a **one-way mirror** (D1 → GitHub). AIs never read from GitHub, and edits made directly in the backup repo are overwritten by D1.

### How a change flows

```mermaid
sequenceDiagram
    autonumber
    participant AI as AI client
    participant T as Memory tool
    participant D1 as D1
    participant S as Sync
    participant GH as brain2-memory repo

    AI->>T: edit_memory(path, old_str, new_str, if_version, change_note)
    T->>T: check login allowlist, path, change_note
    T->>D1: one batch: update the file if the version matches,<br/>save the change notes
    alt version changed since the AI read it
        D1-->>T: no row updated
        T-->>AI: conflict, with the current content and version
    else saved
        T-->>AI: Updated (now version N)
        T-)S: waitUntil: sync this path (after the response)
        S->>D1: take the path's sync lock
        S->>D1: read notes, then current content
        S->>GH: PUT contents: "docs: update <path>" + note bullets
        GH-->>S: new blob sha
        S->>D1: store sha, mark synced, clear those notes, release lock
    end
    Note over S,GH: If GitHub fails, the file is marked failed.<br/>The cron pass or sync_backup retries it.
```

Several quick edits to one file before a sync land in one commit, with one bullet per change.

### Sign-in

```mermaid
sequenceDiagram
    participant AI as AI client
    participant W as brain2 Worker
    participant GH as GitHub

    AI->>W: connect to /mcp (no token)
    W-->>AI: 401 + OAuth metadata
    AI->>W: /register, then /authorize
    W->>AI: approval page
    AI->>GH: sign in with GitHub (scope read:user)
    GH->>W: /callback with code
    W->>GH: exchange code, read the user's login
    W-->>AI: auth code, then /token gives an access token<br/>bound to MCP_RESOURCE, login stored in its props
    AI->>W: MCP calls with the token
```

Any GitHub user can finish sign-in, but every memory tool checks the login against `ALLOWED_LOGIN` in [src/memory/tools.ts](src/memory/tools.ts) and refuses everyone else.

## Tools

| Tool              | What it does                                                                   |
| ----------------- | ------------------------------------------------------------------------------ |
| `list_memories`   | Lists saved files (path, size, last update) under a prefix. AIs call it first. |
| `read_memory`     | Reads one file or up to 20, with each file's `version`.                        |
| `write_memory`    | Creates or replaces a whole file.                                              |
| `edit_memory`     | Replaces one exact passage in a file.                                          |
| `append_memory`   | Adds text to the end of a file.                                                |
| `delete_memory`   | Deletes a file.                                                                |
| `search_memories` | Full-text search over paths and content, with snippets.                        |
| `sync_backup`     | Backs up pending changes now and reports the backup status.                    |

- Changes take `if_version` (the version the AI last read). If another AI changed the file since, the change is rejected and the current content comes back so the AI can merge and retry.
- Changes take a required `change_note`, such as `change age to 31`. It becomes a bullet in the backup commit.
- Errors come back as readable messages the AI can act on, not stack traces.
- On connect, the server sends instructions telling every client how to use the memory.

## Data model

```mermaid
erDiagram
    memories {
        TEXT path PK "e.g. /people/sam.md"
        TEXT content "markdown, up to ~100 KB"
        TEXT created_at
        TEXT updated_at
        INTEGER version "optimistic concurrency"
        TEXT synced_sha "GitHub blob sha"
        TEXT sync_status "pending, synced or failed"
        TEXT sync_attempted_at
    }
    memories_fts {
        TEXT path
        TEXT content "FTS5, kept in step by triggers"
    }
    change_notes {
        INTEGER id PK
        TEXT path
        TEXT note "one commit bullet"
        TEXT created_at
    }
    pending_deletes {
        TEXT path PK
        TEXT sha
        TEXT deleted_at
        TEXT attempted_at
    }
    sync_locks {
        TEXT path PK
        TEXT token
        INTEGER expires_at
    }
    memories ||--|| memories_fts : "indexed as"
    memories ||--o{ change_notes : "not yet committed"
    memories ||--o| sync_locks : "while syncing"
```

`pending_deletes` holds files deleted in D1 whose removal still has to reach GitHub. The schema lives in [migrations/](migrations/).

## The backup repo

Each change becomes one commit in the private `brain2-memory` repo. The repo has the same file layout as the memory, minus the leading `/`. Commits read like this one:

```
docs: update people/sam.md

* add Sam's birthday
* change role to team lead
```

The subject is `docs: add`, `docs: update` or `docs: remove` plus the path. Clone the repo to browse the history; local edits there are not synced back.

## How I structure my memory

brain2 enforces path rules but no folder layout or schema. Leaving everything unstructured tends to produce either one bloated note or scattered files that AIs miss, so I use a few lightweight conventions (the paths below are illustrative):

```
/profile.md                        Entry point, AI rules, and an index of all files
/people/sam.md                     One small file per subject under shallow folders
/projects/brain2.md                Standalone project note
/projects/trip/handoff-2026-06.md  Subfolder for an ongoing, multi-session effort
/topics/cooking-overview.md        Short synthesis pointing to deeper notes
/topics/cooking-recipes.md         Heavier reference note, loaded only when needed
```

- **One root entry point (`/profile.md`) with a file index.** It holds baseline context, communication preferences, and a one-line summary of every other file. After `list_memories`, reading `/profile.md` lets any AI pick the exact files it needs instead of guessing from filenames or loading everything into context.
- **Shallow domain folders and small single-subject files.** Grouping notes one level deep (and nesting only when an ongoing project needs multiple files) keeps `read_memory` light on tokens, `edit_memory` targeted, and prefix listing or search (`list_memories`, `search_memories`) scoped.
- **Short YAML frontmatter (`name` and `description`).** Gives FTS5 high-signal keywords to match and tells an AI what a file covers before it reads the body.
- **Overview + detail splits for dense topics.** A compact overview file holds the takeaways and points to heavier reference files, keeping large notes out of context unless a conversation actually needs them.
- **Dated snapshots and handoffs.** Time-sensitive notes and multi-session project handoffs carry explicit dates, paired with a rule in `/profile.md` not to treat historical snapshots as current without checking. That stops stale figures or plans from silently carrying across clients.
- **Stable facts separated from evolving goals.** Splitting durable background from active preferences (and labeling uncommitted ideas as such) keeps edits localized and stops AIs from treating passing brainstorms as firm decisions.
- **Visual anchor emojis for human scanning.** Placing one relevant emoji on major headings and key status/callout items (always paired with text, never in file paths or YAML frontmatter) makes notes faster to scan without hurting FTS5 search or path validation.

## Run your own

You need a Cloudflare account and a GitHub account.

1. **GitHub OAuth app** ([create one](https://github.com/settings/developers)) for sign-in:
   - Homepage URL: `https://<worker-name>.<your-subdomain>.workers.dev`
   - Callback URL: `https://<worker-name>.<your-subdomain>.workers.dev/callback`
2. **Cloudflare resources**, then put their ids in [wrangler.jsonc](wrangler.jsonc):

   ```bash
   npx wrangler kv namespace create OAUTH_KV
   ```

   ```bash
   npx wrangler d1 create brain2
   ```
3. **Config** in `wrangler.jsonc`:
   - `MCP_RESOURCE`: the URL clients connect to, `https://<worker>.<subdomain>.workers.dev/mcp`. Every token is bound to it.
   - `GITHUB_BACKUP_REPO`: `owner/name` of an empty private repo for the backup.
4. **Allowlist**: set `ALLOWED_LOGIN` in [src/memory/tools.ts](src/memory/tools.ts) to your GitHub login.
5. **Secrets**:

   ```bash
   npx wrangler secret put GITHUB_CLIENT_ID
   ```

   ```bash
   npx wrangler secret put GITHUB_CLIENT_SECRET
   ```

   ```bash
   npx wrangler secret put COOKIE_ENCRYPTION_KEY
   ```

   ```bash
   npx wrangler secret put GITHUB_BACKUP_TOKEN
   ```

   `COOKIE_ENCRYPTION_KEY` is any random string (`openssl rand -hex 32`). `GITHUB_BACKUP_TOKEN` is a [fine-grained token](https://github.com/settings/personal-access-tokens) for the backup repo only, with **Contents: read and write**. Without it, the backup is skipped.
6. **Deploy**: connect the repo to [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) and have its build run the tests, apply the remote D1 migrations (`npx wrangler d1 migrations apply brain2 --remote`), then `npx wrangler deploy`. Every merge to `main` then deploys.

## Connect a client

The server URL is your `MCP_RESOURCE`, e.g. `https://brain2.<subdomain>.workers.dev/mcp`.

- **Claude** (web, desktop, mobile): Settings → Connectors → Add custom connector, paste the URL, then sign in with GitHub.
- **ChatGPT, Gemini and others**: add it as a remote MCP server or connector the same way, wherever the client supports one.
- **Clients without remote MCP or OAuth**: use [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) as a local adapter:

  ```json
  {
    "mcpServers": {
      "brain2": { "command": "npx", "args": ["mcp-remote", "https://brain2.<subdomain>.workers.dev/mcp"] }
    }
  }
  ```

Then ask the AI something like "what do you know about me?" and it should call `list_memories`.

## Local development

1. Create a second GitHub OAuth app with Homepage `http://localhost:8788` and callback `http://localhost:8788/callback`.
2. Copy [.dev.vars.example](.dev.vars.example) to `.dev.vars` and fill it in (it is gitignored).
3. Set up the local database and start the server on port 8788:

   ```bash
   npx wrangler d1 migrations apply brain2 --local
   ```

   ```bash
   npm run dev
   ```
4. Connect the [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector) to `http://localhost:8788/mcp`:

   ```bash
   npx @modelcontextprotocol/inspector@latest
   ```

Tests run against a throwaway local D1 with the real migrations, and a fake GitHub API:

```bash
npm test
```

```bash
npm run type-check
```

## Project layout

```
src/
  index.ts               Worker entry: OAuth provider, MCP server, cron handler
  github-handler.ts      GitHub sign-in (/authorize, /callback)
  workers-oauth-utils.ts OAuth state, CSRF and approval dialog helpers
  memory/
    tools.ts             MCP tool definitions and the login allowlist
    store.ts             D1 reads and writes, version checks, change notes
    sync.ts              D1 → GitHub backup, locks, status
    commits.ts           Backup commit messages
    paths.ts             Path and content validation
    text.ts              Edit, append and search-query helpers
migrations/              D1 schema, applied in order
docs/project-overview.md Design brief and build phases
```

## Contributing

This is a personal project. `main` is protected; changes go through pull requests, and merging one deploys it. See [AGENTS.md](AGENTS.md) for the commit and branch rules.

## Credits

Started from Cloudflare's [remote MCP server with GitHub OAuth](https://github.com/cloudflare/ai/tree/main/demos/remote-mcp-github-oauth) template, using [`workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) and the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).
