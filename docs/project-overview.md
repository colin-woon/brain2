# Brain2 — Project Overview

A personal, cross-AI memory server. It is a remote MCP server on Cloudflare Workers that Claude, ChatGPT and Gemini can all connect to, so context carries across every AI tool I use. Think of it as a "second brain" made of organized markdown notes.

This document is the brief for building it. Read the whole thing before writing code, then inspect the existing repo. For setup and architecture diagrams, see the [README](../README.md).

---

## 1. Current state

Phases 1–4 are live at `https://brain2.colin-wyj.workers.dev/mcp` (section 7).

- Built on Cloudflare's remote MCP server template with GitHub OAuth (`workers-oauth-provider`, stateless `McpServer`). The template's demo tools are gone.
- Eight memory tools (section 4) over D1, with `if_version` optimistic concurrency, FTS5 search, required `change_note` bullets, and on-demand `sync_backup`.
- Only the GitHub login `colin-woon` may use them.
- Every change is mirrored to the private repo `colin-woon/brain2-memory`: an immediate sync per change, plus a cron retry pass every 15 minutes. Per-path locks in D1 keep syncs of one file from overlapping.
- Workers Builds runs the tests, applies D1 migrations and deploys on every merge to `main`.

---

## 2. Architecture decision: file-based memory

Memory is a set of **markdown files addressed by path**, for example:

```
/profile.md
/preferences.md
/people/sam.md
/projects/brain2.md
/topics/food.md
```

- The **calling AI decides** what to save, where to put it, and how to word it. The server is deliberately dumb storage plus search. Don't build auto-categorization, LLM fact extraction, smart merging or embeddings.
- **Cloudflare D1 is the source of truth.** Agents read and write only through the Worker.
- **GitHub is backup and version history only.** Every change is mirrored as a commit to a private repo with the same file layout. Agents never read from GitHub.
- The mirror is **one-way** (D1 → GitHub). Edits made directly in the backup repo are not synced back and will be overwritten by D1. See section 6 for the design and section 10 for the repo split.

### Why D1 (not KV or R2)

- KV is eventually consistent (about 60s propagation). A note saved from Claude could be stale when ChatGPT reads it seconds later. KV is also limited to 1 write per second per key.
- R2 has no querying or search, so it's a poor fit for small notes.
- D1 gives strong consistency, prefix listing, and full-text search (SQLite FTS5).

---

## 3. Data model (D1)

Starting point; adjust if needed:

```sql
CREATE TABLE memories (
  path        TEXT PRIMARY KEY,      -- e.g. '/people/sam.md'
  content     TEXT NOT NULL,         -- full markdown
  created_at  TEXT NOT NULL,         -- ISO 8601
  updated_at  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,  -- for optimistic concurrency
  synced_sha  TEXT,                  -- GitHub blob sha after last successful commit
  sync_status TEXT NOT NULL DEFAULT 'pending'  -- 'pending' | 'synced' | 'failed'
);

-- Full-text search over path + content
CREATE VIRTUAL TABLE memories_fts USING fts5(path, content, content='memories', content_rowid='rowid');
-- plus triggers to keep memories_fts in sync on insert/update/delete
```

- Use Wrangler D1 migrations (`migrations/` folder).
- First confirm that D1 supports FTS5 and external-content tables as written. If not, fall back to a plain FTS5 table kept in sync manually, or to `LIKE` search for v1.
- Deletes: hard-delete the row, and record a pending deletion so the GitHub sync removes the file. A small `pending_deletes(path, sha)` table is fine.

### Path rules (validate on every call)

- Must start with `/` and end with `.md`.
- Lowercase letters, digits, `-`, `_` and `/` only. No `..`, no empty segments, no leading or trailing whitespace.
- Max length is about 200 chars. Content max is about 100 KB (reject larger).

---

## 4. MCP tools to build

Tool descriptions matter a lot, because they are how each AI decides when to call a tool. Write them clearly, as instructions to the AI.

| Tool              | Input                                      | Behavior                                                                                                                                                                                                                          |
| ----------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_memories`   | `prefix?` (default `/`)                    | Returns paths, sizes and `updated_at` under the prefix. The AI should call this first to see what exists.                                                                                                                         |
| `read_memory`     | `path` or `paths[]` (max ~20)              | Returns content and `version` for each. Missing path → clear "not found" message, not a thrown error.                                                                                                                             |
| `write_memory`    | `path`, `content`, `if_version?`           | Creates or fully replaces a file. If `if_version` is given and doesn't match the current version, reject and return the current content plus version so the AI can merge and retry. Bumps `version` and triggers the GitHub sync. |
| `edit_memory`     | `path`, `old_str`, `new_str`, `if_version` | Replaces exactly one occurrence. Reject on zero or multiple matches. This is cheaper than rewriting whole files.                                                                                                                  |
| `append_memory`   | `path`, `content`, `if_version`            | Appends on a new line. Creates the file if `if_version` is `"new"`.                                                                                                                                                               |
| `delete_memory`   | `path`, `if_version`                       | Deletes the file and syncs the deletion to GitHub.                                                                                                                                                                                |
| `search_memories` | `query`, `prefix?`, `limit?` (default 10)  | FTS5 search. Returns path, a short snippet and `updated_at`.                                                                                                                                                                      |
| `sync_backup`     | `status_only?`                             | Runs one backup pass now (up to 15 files) and reports what is pending, failed or waiting to be deleted. Only for when the user asks. (Phase 4)                                                                                    |

The four tools that change a file (`write_memory`, `edit_memory`, `append_memory`, `delete_memory`) also take a required `change_note`: a few words on what changed, one line per change. It becomes the bullets of the backup commit (section 6).

Suggested descriptions, to refine:

- `list_memories`: "List the user's saved memory files. Call this at the start of a conversation, or before saying you don't know something about the user."
- `write_memory`: "Save durable facts about the user (who they are, people in their life, ongoing projects, preferences) as markdown. One file per subject. Read the file first and update it rather than overwriting it blindly."

Also:

- Remove the `add` tool. Keep `userInfoOctokit` only if useful for debugging, or remove it too.
- Consider an MCP **resource** or prompt that returns `/profile.md`, so clients can auto-load it. This is optional and not part of v1.

---

## 5. Auth and access

- Keep the existing GitHub OAuth flow.
- **Allowlist:** only the GitHub login `colin-woon` may call any memory tool. Check this in every tool handler (or once in a shared guard) using the login from the OAuth props. Everyone else gets a clear "not authorized" error.
- The OAuth login scope can stay `read:user`. Don't use the user's OAuth token for backup commits (see below).

---

## 6. GitHub backup

- Commits go to a dedicated **private** backup repo, e.g. `colin-woon/brain2-memory`. File path in the repo = memory path minus the leading `/`.
- Authenticate with a **fine-grained personal access token** scoped to that one repo with Contents: read & write. Store it as a Worker secret (`GITHUB_BACKUP_TOKEN`), never in code. Store the repo name in an env var.
- After each successful D1 write, delete, edit or append:
  - Run the commit in `ctx.waitUntil(...)` so the tool call returns immediately.
  - Use the GitHub Contents API (`PUT /repos/{owner}/{repo}/contents/{path}`, with `sha` for updates; `DELETE` for removals). Commit messages follow section "Commit messages" below.
  - On success: set `sync_status='synced'` and store the new sha. On failure: set `sync_status='failed'`.
- Add a **Cron Trigger** (e.g. every 15 minutes) that retries rows with `sync_status != 'synced'` and processes `pending_deletes`.
- If the server sees a sha conflict, D1 wins. Re-fetch the sha and overwrite.

### Sync design (one-way mirror)

- The sync step lives in `src/memory/sync.ts`. It selects rows where `sync_status != 'synced'`, plus everything in `pending_deletes`, and pushes them to GitHub one file per commit.
- It always reads the **current** D1 content when it runs, so rapid edits to one file collapse into a single commit.
- After a successful commit, store the new blob sha and set `synced` only `WHERE version = <the version that was pushed>`. If the file changed during the push, the row stays pending and the next pass picks it up.
- Deletes: send `DELETE` with the stored `synced_sha`, then remove the `pending_deletes` row. If the file was never synced (sha is null), just drop the row.
- On a stale-sha response (409 or 422), fetch the current sha for that path and retry once.
- Two triggers: an immediate sync through `ctx.waitUntil` after each write or delete, and the Cron Trigger as the retry and reconcile pass.
- Use a separate fine-grained token for this. Don't reuse the GitHub OAuth app, which is for login only.
- Tests: Vitest with a mocked `fetch`, covering create, update, delete, stale-sha retry, the edit-during-push race, and failure leaving the row pending.
- One commit per file is fine at personal scale. The git data API could make atomic multi-file commits, but it isn't needed.

### Commit messages (Phase 4)

The backup history should read like this repo's: any AI that shares the memory can scan it.

```
docs: update profile.md

* change age to 31
* add city
```

- Subject: `docs: add <path>` (not in GitHub yet), `docs: update <path>` or `docs: remove <path>`, with the path's leading `/` dropped.
- Body: one `* ` bullet per change note, wrapped at 72 characters with two-space continuation lines. A commit with no notes (changes from before Phase 4) has a subject only.
- The Worker writes these commits, not the AI, so the notes come in through the tools: the required `change_note` argument, split into lines and stored in a `change_notes(id, path, note, created_at)` table in the same D1 batch as the change. A rejected change stores no notes.
- Sync reads a file's notes before its content, puts them in the commit, and deletes notes up to the highest id it read. Several edits before one sync give one commit with several bullets; notes added during a push go in the next commit.
- The MCP server sends `instructions` on connect telling every client to give a `change_note` with each change.

### Manual sync (Phase 4)

- `sync_backup` runs the same pass as the cron (`syncAll`, at most 15 files, so it stays inside the Worker subrequest limit) inside the tool call and reports the result. If more remain, it says to call it again.
- `status_only: true` only reads D1 and reports counts of pending and failed files, deletions waiting, the oldest unsynced change and up to 10 failed paths.
- Backup status appears only in this tool's reply, never in the other tools' replies.
- The cron stays at every 15 minutes; it costs about 100 requests a day.

---

## 7. Build phases

**Phase 1 (core): done.**

1. D1 database, binding and migration.
2. Path validation helper.
3. `list_memories`, `read_memory`, `write_memory`, `delete_memory`.
4. Login allowlist guard.
5. Remove the `add` tool.
6. Deploy and test from Claude (connect the remote MCP URL as a connector).

**Phase 2 (editing and search): done.**

1. `edit_memory`, `append_memory`.
2. `if_version` optimistic concurrency on all writes.
3. FTS5 table, triggers and `search_memories`.

**Phase 3 (backup): done.**

1. Backup repo, fine-grained token and secrets.
2. Commit-on-write via `waitUntil`.
3. Cron retry for failed and pending syncs.

**Phase 4 (readable backup and manual sync): done.**

1. `change_notes` table and a required `change_note` on every write and delete tool.
2. Conventional Commit subjects and bullet bodies in the backup repo (section 6).
3. `sync_backup` tool for on-demand sync and status.
4. MCP server `instructions`.

**Later / only if needed (don't build now):**

- Semantic search with Cloudflare Vectorize.
- R2 for attachments.
- Restore-from-GitHub script.
- Per-client read-only access.

---

## 8. Testing

- Unit-test the path validation and the `if_version` conflict logic (Vitest with `@cloudflare/vitest-pool-workers` if the template has it).
- Test locally with `wrangler dev` and the MCP Inspector (`npx @modelcontextprotocol/inspector`).
- After deploying, check from a real client: write → list → read → edit → search → delete. Confirm each change shows up as a commit in the backup repo.

---

## 9. Constraints and style

- TypeScript and Zod schemas for tool inputs, following the template's existing patterns.
- Keep it small and readable. This is a personal project, not a platform.
- Tool errors must be **returned as readable messages** the AI can act on (e.g. "Version conflict: current version is 4. Current content follows."), not stack traces.
- Never log memory content or secrets.
- Ask before adding new Cloudflare products or paid features.

---

## 10. Repositories and publishing

There are two repos, and they don't reference each other. The Worker is the only link between them.

| Repo                       | Visibility  | Contents                                                                                   |
| -------------------------- | ----------- | ------------------------------------------------------------------------------------------ |
| `brain2` (this repo)       | Public      | Server code, migrations (schema only), docs. No memory content.                            |
| `colin-woon/brain2-memory` | **Private** | Memories as markdown files, one commit per change. Written only by the Worker's sync step. |

```
AI client ──> Worker (public code repo) ──> D1 (Cloudflare, live data)
                       │
                       └── GitHub API commit ──> private data repo (history)
```

- **D1 data never appears in the code repo.** D1 is hosted in the Cloudflare account. The code repo holds only the binding and the schema.
- The private repo starts empty. Nothing is pushed from a laptop. To get the files locally, `git clone` it. Local edits are not synced back.
- **Why public:** CodeRabbit's free plan gives full reviews on public repos only.

### Checklist before making the code repo public (done)

1. Scan the **full git history** (not just the current tree) for secrets, `.dev.vars` or `.env` files, and any seed or test data containing real memories. Rotate anything found or rewrite history.
2. Review `wrangler.jsonc`: the D1 `database_id`, KV `id`, worker URL (`MCP_RESOURCE`) and the hardcoded `ALLOWED_LOGIN`. They aren't credentials, but consider moving them to a gitignored file with a committed `wrangler.example.jsonc`.
3. Confirm the endpoint's auth relies on secrets (OAuth, `wrangler secret`), not on the code being private. Public code means anyone can read how auth works.
4. Skim tool descriptions and prompts for anything personal, since they become public.
5. Install CodeRabbit on the public repo only. The private data repo needs no review tooling.
