# Agent Rules

Rules for every AI coding agent in this repository (OpenCode reads this file;
Claude Code reads it through `CLAUDE.md`). The same process for people is in
[CONTRIBUTING.md](CONTRIBUTING.md).

## Where am I?

- **Server host** — `docker compose ls` shows the `receiptprinterclub` stack
  running from this folder. Keep it on a clean `main`; don't edit or switch
  branches here. `scripts\deploy.ps1` updates the server and this machine's
  print client together.
- **A member's machine** — the checkout is on `stable` and only a print client
  runs. Edit only `client/.env` and `client/docker-compose.yml`. Update with
  `git pull`, then rebuild or restart the client. Never run `scripts\*.ps1` or
  `docker compose` in the repository root (that's the server).
- **Making changes** — always in a worktree on its own branch:
  `git worktree add ../rpc-<name> -b fix/<name> main`

## Making a change

1. Work and test in the worktree (prefixes: `feat/` `fix/` `refactor/` `chore/`).
2. Ready to merge: merge `main` into the branch. If the change is user-facing,
   bump the version in one commit: `CHANGELOG.md`
   (`## [X.Y.Z] - YYYY-MM-DD — \`branch-name\``, sections Added / Fixed /
   Changed), `frontend/src/version.ts` (only the string) and
   `client/package.json` (`npm version X.Y.Z --no-git-tag-version` in `client/`).
3. On the server host: `git merge --no-ff <branch>`, then `git push origin main`.
4. `scripts\deploy.ps1` — the server and the host's own printer get it.
5. After about a day: `scripts\promote.ps1` — members get it on `stable`.
6. `git worktree remove ../rpc-<name>`

Only push, deploy or promote when the owner asks.

## Always

- Never push `stable` by hand.
- Keep the server working with older clients.
- One print client per printer.
- Run `npx tsc` in `frontend/` after TypeScript changes.
- Never commit `.env` files.
- Update `README.md` / `docs/` when setup, routes or environment variables change.
- PowerShell scripts: Windows PowerShell 5.1, ASCII only.
- Don't modify `.claude/settings.json`.
