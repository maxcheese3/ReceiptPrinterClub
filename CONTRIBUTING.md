# Contributing

## Prerequisites

- [Docker](https://www.docker.com/) (with Compose v2)
- Node.js 24 (only needed if running Vite or the client outside Docker; the images use `node:24-alpine`)

AI coding agents follow [AGENTS.md](AGENTS.md), the same process in short form.

---

## Workflow

1. **Make a worktree** for your branch, next to the repository, and work there:
   ```bash
   git worktree add ../rpc-<name> -b fix/<name> main
   ```
2. **Test** with a dev stack (see [Quick Start](#quick-start)).
3. **Get it ready**: merge `main` into the branch, and bump the version if the
   change is user-facing (see [Versioning](#versioning)).
4. **Merge** on the server host, then push:
   ```bash
   git merge --no-ff fix/<name>
   git push origin main
   ```
5. **Release**: deploy, then promote (see [Releasing](#releasing)).
6. **Clean up**: `git worktree remove ../rpc-<name>`

On the server host, the repository folder the server runs from stays on a
clean `main`: it's only for merging and deploying, never for editing.

---

## Quick Start

Two modes are available depending on what you need to test against.

### Frontend against production

Runs the Vite dev server and proxies API calls to the production server defined in `.env`.

```bash
cp .env.example .env   # set VITE_API_TARGET=https://your-prod-server
make start
```

### Frontend against a local server

Runs the full stack locally. `VITE_API_TARGET` is hardcoded to the local server — `.env` is ignored for that variable.

```bash
make start-local
```

The admin password defaults to `localpassword`. Override it by setting `LOCAL_ADMIN_PASSWORD` in `.env`.

The frontend is available at **http://localhost:8008** with hot-reload enabled.
The local server API is directly accessible at **http://localhost:3000**.

No `make` (e.g. on Windows)? Each target is a `docker compose` command:
`make start` is `docker compose -f docker-compose.dev.yml up -d`,
`make start-local` is `docker compose -f docker-compose.local.yml up -d`, and
the rest are in the [Makefile](Makefile).

---

## Common Commands

### Dev stack (frontend → production API)

| Command | What it does |
|---------|-------------|
| `make start` | Start the full dev stack |
| `make stop` | Stop and remove containers |
| `make restart` | Stop then start |
| `make build-frontend` | Rebuild the frontend container image |
| `make deploy-frontend` | Rebuild and force-recreate the frontend container |
| `make build-server` | Rebuild the server container image |
| `make deploy-server` | Rebuild and force-recreate the server container |
| `make logs` | Tail all container logs |
| `make logs-frontend` | Tail frontend container logs |
| `make logs-server` | Tail server container logs |

### Local stack (frontend → local server)

| Command | What it does |
|---------|-------------|
| `make start-local` | Start the local full stack |
| `make stop-local` | Stop and remove local containers |
| `make restart-local` | Stop then start local stack |
| `make build-local-server` | Rebuild the local server image |
| `make deploy-local-server` | Rebuild and force-recreate the local server |
| `make logs-local` | Tail all local container logs |
| `make logs-local-frontend` | Tail local frontend logs |
| `make logs-local-server` | Tail local server logs |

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

Bump the version when the branch is ready to merge, not when you start it, so
two branches never claim the same number. Use the next version after the one
on `main`, in one commit:

1. Add a new entry to `CHANGELOG.md`:
   `## [X.Y.Z] - YYYY-MM-DD — \`branch-name\``
2. Update `frontend/src/version.ts` to match:
   ```ts
   export const APP_VERSION = 'X.Y.Z';
   ```
   These two must always be in sync. The version shown in the app UI is read from this file.
3. Set `client/package.json` to the same version (`npm version X.Y.Z --no-git-tag-version`
   in `client/`, which also updates `package-lock.json`). The client reports it to the
   server, and `scripts/deploy.ps1` labels the images with it.

Changes that aren't user-facing (docs, tooling) get no version; they go out
with the next release.

---

## Releasing

- **Deploy = the server host.** `scripts\deploy.ps1` updates the server and
  the host's own print client from `main` (see the README's
  [Updating](README.md#updating) section). `scripts\deploy.ps1 -Rollback`
  undoes it.
- **Promote = members.** Once it has run well (a day or so),
  `scripts\promote.ps1` tags the release and moves the `stable` branch to it
  (it asks before pushing; `-WhatIf` shows what it would do). Members' print
  clients follow `stable` and update with `git pull`.

Never push to `stable` by hand.

---

## Before Merging

- [ ] `main` is merged into the branch
- [ ] `npx tsc` passes with no errors (run from `frontend/`)
- [ ] `CHANGELOG.md` updated if the change is user-facing or significant
- [ ] `frontend/src/version.ts` and `client/package.json` match it
- [ ] `README.md` updated if routes, env vars, or file structure changed

---

## Secrets and Environment

Never commit `.env` files. When introducing a new environment variable, add it to `.env.example` (root or `client/`) with a placeholder value so fresh installs know it exists.

---

## Documentation

Operational guides live in `docs/`. Update the relevant guide if you change deployment steps, server setup, or infrastructure defaults. New guides go in `docs/` — not the root directory.
