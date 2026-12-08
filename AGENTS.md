# Agent Rules — ReceiptPrinterClub

Rules for AI coding agents in this repository. OpenCode (and most other agents)
read this file directly; Claude Code reads it through `CLAUDE.md`. Keep rules
here so every agent gets the same ones. People: the same process, with more
explanation, is in [CONTRIBUTING.md](CONTRIBUTING.md).

## Never work in the production checkout

The production server is deployed from a checkout that must always be on a
clean `main`. To tell whether you're in it, run `docker compose ls`: if the
`receiptprinterclub` project's config file is in this folder, it is the
production checkout.

- Don't switch branches, edit tracked files, commit, or build there. Reading
  is fine.
- The only changes made there are: merging a finished branch into `main`
  (`git merge --no-ff`, see below), `git pull --ff-only`, running
  `scripts\deploy.ps1`, and editing that host's own untracked config
  (`.env`, `client\.env`, `client\docker-compose.yml`,
  `client\docker-compose.override.yml`).
- Do all other work in a worktree (next section), even when your editor or
  terminal was opened in the production checkout.

## How a change goes out

1. **Branch in a worktree**, next to the checkout:
   `git worktree add ../rpc-<name> -b <prefix>/<name> main`.
   Prefixes: `feat/` · `fix/` · `refactor/` · `chore/`. Edit, build and test
   only inside the worktree.
2. **Set the version when the branch is ready to merge, not when it starts.**
   Bring the branch up to date with `main` first (merge `main` into it, in the
   worktree), then, as its last commit, take the next version after the one on
   `main` (patch for fixes, minor for features) and update all of these
   together:
   - `CHANGELOG.md`: new entry `## [X.Y.Z] - YYYY-MM-DD — \`branch-name\``,
     Keep a Changelog sections `### Added`, `### Fixed`, `### Changed`.
   - `frontend/src/version.ts`: change only the `APP_VERSION` string.
   - `client/package.json` `version`, and the two root `version` fields in
     `client/package-lock.json` (`npm version X.Y.Z --no-git-tag-version` in
     `client/` does both). The client reports this version to the server.
   Changes that aren't significant or user-facing (docs, agent rules, tooling)
   get no CHANGELOG entry and no version; they ship with the next release.
3. **Merge with `--no-ff`**, so each branch stays one unit in `main`'s history:
   from the production checkout (which is on `main`),
   `git merge --no-ff <branch>`, then `git push origin main`. Resolve
   conflicts on the branch in step 2, so this merge is always clean.
4. **Deploy** on the Windows host: `scripts\deploy.ps1` (see
   [README.md → Updating](README.md#updating)). `scripts\deploy.ps1 -Rollback`
   undoes it.
5. **Promote** once it has run well (about a day): `scripts\promote.ps1` tags
   `vX.Y.Z` and moves the `stable` branch, which members' print clients track.
6. **Clean up**: `git worktree remove ../rpc-<name>`, then
   `git branch -d <branch>`.

Only push, deploy (step 4) or promote (step 5) when the owner asks.

## Rules

- **Never push to `stable` by hand.** Releases reach it only through
  `scripts/promote.ps1`.
- **Older clients must keep working.** Members update their print clients on
  their own schedule, so server changes must stay compatible with clients
  already in use.
- **One print client per printer.** Never run a native client (`node client.js`)
  and a Docker client for the same printer at once: both print every message.
- **Leave production data alone** unless the owner asks. For example, setting
  old messages stuck in `printing` back to `pending` would reprint them.
- **README.md**: update it when routes, environment variables, file structure,
  or major features change.
- **docs/**: update the relevant guide when deployment steps, server setup or
  infrastructure defaults change. When this workflow changes, update this file
  and CONTRIBUTING.md together.
- **Type checking**: run `npx tsc` in `frontend/` before finishing any
  TypeScript change.
- **Secrets**: never commit `.env` files. Add new environment variables to the
  matching `.env.example` with a placeholder.
- **PowerShell scripts** (`scripts/*.ps1`, `client/*.ps1`) must run on Windows
  PowerShell 5.1: keep them ASCII-only and check `$LASTEXITCODE` after every
  native command.
- **Off-limits**: do not modify `.claude/settings.json`.

## Running things

- Dev stacks: `docker compose -f docker-compose.dev.yml up -d` (frontend at
  http://localhost:8008, proxied to the API in `.env`), or
  `docker compose -f docker-compose.local.yml up -d` (with a local server).
  The `Makefile` wraps these, but `make` isn't installed on the Windows host.
  Both stacks use their own container names and never touch production.
- A new worktree has no `.env` (untracked files aren't shared): create it from
  `.env.example`. Don't copy the production `.env`, which holds its secrets.
- Don't print to a real printer (for example `node client.js --test-page`)
  unless the owner asks.
