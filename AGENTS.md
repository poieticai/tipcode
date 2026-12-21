# AGENTS.md

Guidance for AI coding agents working in this repository.

## What this is

Tipcode (`@tipcode/cli`) is an open-source coding agent for the terminal. It is plain Node.js + TypeScript (ESM, `module: NodeNext`, `strict`), built on the `@earendil-works/pi-coding-agent` engine, with tests run by `node --test`. Needs Node.js 22.19 or newer.

- `src/`: CLI entry (`bin.ts`), auth/login, config/settings, `extensions/` (tools, permissions, plan, memory, subagents, providers, browser channel), `i18n/`, self-update (`update.ts`, `minisign.ts`), command safety (`safe-bash.ts`, `safe-powershell.ts`, `policy.ts`).
- `test/`: unit and end-to-end tests against a mock API (`test/helpers.ts`).
- `scripts/stage-brand.mjs`: stages `brand/` before build and test.

## Commands

- `npm install`
- `npm run typecheck`
- `npm test`
- `npm run build`
- `npm start` (runs `node dist/bin.js`)

## Branch Names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type prefixes such as `feat/` or `fix/`.

Examples: `memory-forget`, `fix-scroll-state`, `update-check`.

## Commits and PR Titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor` and `test`. Scopes are optional and must be a single `[a-z0-9-]+` area name (for example `cli`, `tui`, `auth`, `permissions`, `memory`, `providers`, `i18n`, `update`, `tests`). Do not use comma-separated or multi-area scopes such as `feat(tui,auth):` — pick the primary area or omit the scope.

Examples: `fix(tui): simplify thinking toggle styling`, `docs: update contributing guide`, `test(memory): cover forget command`.

## Branch Model

- The default branch is `dev`. Base branches and worktrees on `origin/dev`, target PRs at `dev`, and diff against `origin/dev` unless told otherwise.
- `production` is the release branch. Only maintainers push to it.
- Releases are tagged `v<major>.<minor>.<patch>` from `production`. Release tags are protected: never move or delete one.

## Pull Requests

- Always use `.github/pull_request_template.md` verbatim, keeping all required `###` headings (`### Issue for this PR`, `### Type of change`, `### What does this PR do?`, `### How did you verify your code works?`, `### Checklist`), checking at least one `Type of change` box and both `Checklist` boxes. Keep the write-up brief.
- `fix`, `chore` and `test` PRs must reference an existing issue (`Closes #<number>` or `Fixes #<number>`) under `### Issue for this PR`; `feat`, `docs` and `refactor` PRs are exempt.
- Keep each PR focused on one logical change. Split large or multi-feature diffs before opening.
- For UI changes, include before/after screenshots or a short recording when practical.

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable.
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused or has a clear independent name that improves the caller.
- Before adding complexity for a speculative or vanishingly unlikely edge case, explain the concrete failure mode and cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Avoid `try`/`catch` where possible.
- Avoid the `any` type; rely on type inference when possible and add explicit types for exports or clarity.
- Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.
- Avoid `else` statements. Prefer early returns.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.
- Keep helpers close to the code they support, below the main export when that improves readability.
- Use double quotes and semicolons, 2-space indentation, matching the existing files.

### Imports

- Relative imports use the `.ts` extension (`./login.ts`); the compiler rewrites them on build (`rewriteRelativeImportExtensions`). Type-only imports must use `import type` (`verbatimModuleSyntax`), and only erasable TypeScript syntax is allowed (`erasableSyntaxOnly`).
- Never alias imports. Do not use `import { foo as bar } from "..."`.
- Never use star imports (`import * as Foo from "..."`).
- Prefer dynamic imports for heavy modules only needed in selected code paths.

### Extensions and Tools

- A tool lives in `src/extensions/` and is registered from `src/extensions/index.ts`.
- Permission checks go through `src/policy.ts`: reading tools run in every mode; acting tools ask in `ask` and `accept-edits` modes, run in `auto` mode and are refused in `plan` mode. Never bypass the policy for a new tool.
- User-facing messages go through `src/i18n/` (`t("...")`) and must be added to all six locales (`en`, `tr`, `de`, `es`, `fr`, `pt-BR`).
- Secrets (tokens, device keys, BYOK keys) never appear in tool results, logs or error messages.

### Tests

- Add or update a test in `test/` for every behaviour change. Use `node --test`; end-to-end runs use the mock API in `test/helpers.ts`.
- Run `npm run typecheck`, `npm test` and `npm run build` before opening a PR.
