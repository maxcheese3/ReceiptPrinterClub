# Claude Code — Project Rules

## CHANGELOG.md
Update for every significant or user-facing change.
Follow Keep a Changelog format: sections are `### Added`, `### Fixed`, `### Changed`.
Header format: `## [VERSION] - YYYY-MM-DD — \`branch-name\``

## README.md
Update when any of the following change: routes, environment variables, file structure, or major features.

## Version sync
`frontend/src/version.ts` must match the version in the latest CHANGELOG.md entry.
Change only the `APP_VERSION` string — nothing else in that file.
`client/package.json` `version` (and the two root `version` fields in `client/package-lock.json`) must match too — the client reports it to the server.

## Branches
`feat/` · `fix/` · `refactor/` · `chore/`
Never push to `stable` by hand: members' clients track it. Releases reach it only through `scripts/promote.ps1`.

## Type checking
Run `npx tsc` from `frontend/` before finishing any TypeScript change.

## Off-limits
Do not modify `.claude/settings.json`.
