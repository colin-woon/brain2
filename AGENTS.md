# Agent guidelines

Rules for any AI agent (Claude Code, Codex, Copilot, Cursor and others) working in this repository. Read `docs/project-overview.md` for what the project is.

## Commit messages (mandatory)

This convention is non-negotiable. Every commit must follow it.

1. The subject line is a [Conventional Commit](https://www.conventionalcommits.org/): `type: summary`, where `type` is one of `feat`, `fix`, `docs`, `test`, `chore`, `refactor`, `perf`, `ci` or `build`. Use the imperative mood, lowercase, no trailing period, at most 72 characters.
2. Leave one blank line after the subject.
3. The body is a bullet list, never a paragraph. Write one `* ` bullet per change. Wrap long bullets at 72 characters and indent continuation lines by two spaces.
4. A one-line change may omit the body. If there is a body, it is bullets.
5. Trailers (such as `Co-Authored-By:`) go after the bullets, separated by a blank line.

Example:

```
feat: add D1-backed memory tools

* Add list_memories, read_memory, write_memory and delete_memory with
  path validation, if_version conflict checks and a login allowlist.
* Remove the template's demo tools.
```

Split unrelated changes into separate commits, each following the rules above.

## Branches and pull requests

- `main` is protected. Never commit or push to it directly.
- Before starting work, switch to `main` and pull, then create a branch from it: `feat/...`, `fix/...`, `docs/...` or `chore/...`.
- Push the branch and open a pull request into `main`. The repository owner reviews and merges every PR. Agents never merge.
- After a PR is merged, switch to `main`, pull, and delete the local branch.

## Public repository

This repository is public. Never commit secrets (`.dev.vars*`, tokens, keys), real memory content, or personal data, including in tests and fixtures. Secrets belong in `wrangler secret`.

## Deploying

Cloudflare Workers Builds deploys automatically: every merge to `main` runs the tests, applies remote D1 migrations, then deploys the Worker. Merging a PR is deploying it.

- Never run `wrangler deploy` or `wrangler d1 migrations apply --remote` by hand. Ship changes by opening a PR.
- A schema change goes in a new file under `migrations/` in the same PR as the code that needs it. Migrations run before the deploy, so the code already live keeps running on the migrated database until the new version is up, or for good if the deploy fails. Write migrations that the live code still works with: add tables and columns rather than renaming or dropping ones it uses.
- Never edit a migration that has been merged; add a new one.
