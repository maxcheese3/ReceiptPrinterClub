# Contributing

## Prerequisites

- [Docker](https://www.docker.com/) (with Compose v2)
- Node.js 24 (only needed if running Vite or the client outside Docker; the images use `node:24-alpine`)
- `make` is optional: every target in the `Makefile` is a `docker compose`
  command, listed below for machines without it (such as the Windows server host)

AI coding agents follow [AGENTS.md](AGENTS.md), which has the same workflow
as this guide in rule form. OpenCode reads it directly, and Claude Code reads
it through `CLAUDE.md`. When you change the workflow, update both files.

---

## Workflow

Every change goes through its own branch, worked on in its own folder:

1. **Create a worktree** next to your checkout:
   ```bash
   git worktree add ../rpc-<name> -b fix/<name> main
   ```
   Open `../rpc-<name>` in your editor (a new VS Code window) and do all
   editing, building and testing there. A worktree has no `.env` (untracked
   files aren't shared): copy `.env.example` to `.env` there.
2. **Develop and test** with a dev stack (see [Quick Start](#quick-start)).
3. **Get it ready to merge**: merge `main` into the branch, resolve any
   conflicts there, then set the version as the branch's last commit (see
   [Versioning](#versioning)).
4. **Merge** into `main` with a merge commit, and push:
   ```bash
   git merge --no-ff fix/<name>
   git push origin main
   ```
   (or merge a pull request on GitHub).
5. **Release** it: deploy, then promote (see [Releasing](#releasing)).
6. **Remove the worktree**: `git worktree remove ../rpc-<name>`, then
   `git branch -d fix/<name>`.

### On the server host

The production server is deployed from a checkout that must stay on a clean
`main`: `scripts/deploy.ps1` refuses to deploy otherwise. Since 4.2.0 the
server no longer reads anything from that folder while it runs, but switching
branches or leaving edits there blocks the next deploy, and it moves the
files out from under anyone else working there. So on that machine:

- The checkout the `receiptprinterclub` stack runs from (`docker compose ls`
  shows its path) stays on `main`. It's where you merge (step 4) and deploy.
- Everything else happens in a worktree beside it, even if VS Code is open on
  the production checkout. The dev stacks use their own container names and
  ports, so they can run there next to production.

---

## Quick Start

Two modes are available depending on what you need to test against.

### Frontend against production

Runs the Vite dev server and proxies API calls to the production server defined in `.env`.

```bash
cp .env.example .env   # set VITE_API_TARGET=https://your-prod-server
make start             # or: docker compose -f docker-compose.dev.yml up -d
```

### Frontend against a local server

Runs the full stack locally. `VITE_API_TARGET` is hardcoded to the local server — `.env` is ignored for that variable.

```bash
make start-local       # or: docker compose -f docker-compose.local.yml up -d
```

The admin password defaults to `localpassword`. Override it by setting `LOCAL_ADMIN_PASSWORD` in `.env`.

The frontend is available at **http://localhost:8008** with hot-reload enabled.
The local server API is directly accessible at **http://localhost:3000**.

Only one dev stack can run on a machine at a time, from whichever worktree:
both stacks use port 8008 and fixed container names. Each worktree gets its
own data volumes, so a new worktree starts with an empty local database.

---

## Common Commands

Without `make`, run the `docker compose` command in the second column.

### Dev stack (frontend → production API)

`D` = `docker compose -f docker-compose.dev.yml`

| Command | Without make | What it does |
|---------|--------------|-------------|
| `make start` | `D up -d` | Start the full dev stack |
| `make stop` | `D down` | Stop and remove containers |
| `make restart` | `D down`, then `D up -d` | Stop then start |
| `make build-frontend` | `D build frontend` | Rebuild the frontend container image |
| `make deploy-frontend` | `D up --build --force-recreate -d frontend` | Rebuild and force-recreate the frontend container |
| `make build-server` | `D build server` | Rebuild the server container image |
| `make deploy-server` | `D up --build --force-recreate -d server` | Rebuild and force-recreate the server container |
| `make logs` | `D logs -f` | Tail all container logs |
| `make logs-frontend` | `D logs -f frontend` | Tail frontend container logs |
| `make logs-server` | `D logs -f server` | Tail server container logs |

The `deploy-*` targets act on the dev stack only. Production is deployed with
`scripts/deploy.ps1` (see [Releasing](#releasing)).

### Local stack (frontend → local server)

`L` = `docker compose -f docker-compose.local.yml`

| Command | Without make | What it does |
|---------|--------------|-------------|
| `make start-local` | `L up -d` | Start the local full stack |
| `make stop-local` | `L down` | Stop and remove local containers |
| `make restart-local` | `L down`, then `L up -d` | Stop then start local stack |
| `make build-local-server` | `L build server` | Rebuild the local server image |
| `make deploy-local-server` | `L up --build --force-recreate -d server` | Rebuild and force-recreate the local server |
| `make logs-local` | `L logs -f` | Tail all local container logs |
| `make logs-local-frontend` | `L logs -f frontend` | Tail local frontend logs |
| `make logs-local-server` | `L logs -f server` | Tail local server logs |

---

## Pointing the Dev Stack at a Different Remote Server

To change which remote server the dev stack proxies to, set `VITE_API_TARGET` in `.env`:

```env
VITE_API_TARGET=https://print.example.com
```

Then run `make deploy-frontend` to restart the frontend container with the new target.

---

## Frontend Source Structure

```
frontend/src/
├── pages/       # Route-level page components
├── components/  # Shared/reusable UI components
├── hooks/       # Custom React hooks
├── contexts/    # React context providers
└── types/       # TypeScript interfaces
```

---

## Branch Naming

| Prefix | Use for |
|--------|---------|
| `feat/` | New user-facing features |
| `refactor/` | Code restructuring without behavior change |
| `fix/` | Bug fixes |
| `chore/` | Tooling, config, and meta changes |

---

## Versioning

Set the version when a branch is ready to merge, not when it starts. Two
branches that each pick a number at the start both claim the same next
version and conflict when the second one merges.

Once the branch is up to date with `main`, take the next version after the
one on `main` (patch for fixes, minor for features), and in one commit:

1. Add a new entry to `CHANGELOG.md`:
   `## [X.Y.Z] - YYYY-MM-DD — \`branch-name\``
   with `### Added`, `### Fixed` and `### Changed` sections as needed.
2. Update `frontend/src/version.ts` to match (change only the string):
   ```ts
   export const APP_VERSION = 'X.Y.Z';
   ```
   The version shown in the app UI is read from this file.
3. Set `client/package.json` to the same version (`npm version X.Y.Z --no-git-tag-version`
   in `client/`, which also updates `package-lock.json`). The client reports it to the
   server, and `scripts/deploy.ps1` labels the images with it.

These three must always match (`scripts/promote.ps1` refuses to release
when `client/package.json` and the newest CHANGELOG entry differ). Changes
that aren't significant or user-facing (docs, tooling)
get no version and no CHANGELOG entry; they go out with the next release.

---

## Releasing

Releases go out in three steps, so members' printers only get versions that
have already run on the main server:

1. **Merge to `main`** with `--no-ff` and push (see [Workflow](#workflow)).
2. **Deploy on the server host** from the production checkout:
   `powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1 -HealthUrl https://your-server/health`
   (see the README's *Updating* section). It pulls `main`, keeps the running
   image as `:previous`, snapshots the database, switches over once the new
   version is healthy, and then updates the Docker print client in `client\`.
   `scripts\deploy.ps1 -Rollback` undoes it.
3. **Promote** once it has run well (a day or so):
   `powershell -ExecutionPolicy Bypass -File scripts\promote.ps1`. It tags the
   commit the running server was built from (`vX.Y.Z`) and fast-forwards the
   `stable` branch to it, which is what members' clients track. It asks before
   pushing; `-WhatIf` shows what it would do.

Never push to `stable` by hand.

Keep server changes compatible with older print clients: members update on
their own schedule, so several client versions are in use at once.

---

## Before Merging

- [ ] The branch is up to date with `main`, and conflicts are resolved on the branch
- [ ] `npx tsc` passes with no errors (run from `frontend/`)
- [ ] `CHANGELOG.md` has an entry if the change is user-facing or significant
- [ ] `frontend/src/version.ts`, `client/package.json` and `client/package-lock.json` match that entry
- [ ] `README.md` updated if routes, env vars, or file structure changed
- [ ] `docs/`, `CONTRIBUTING.md` and `AGENTS.md` updated if setup, deployment or this workflow changed

---

## Secrets and Environment

Never commit `.env` files. When introducing a new environment variable, add it to `.env.example` (root or `client/`) with a placeholder value so fresh installs know it exists.

---

## Documentation

Operational guides live in `docs/`. Update the relevant guide if you change deployment steps, server setup, or infrastructure defaults. New guides go in `docs/` — not the root directory.
