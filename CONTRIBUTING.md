# Contributing to Tipcode

Thanks for your interest in Tipcode. The changes most likely to be accepted are:

- Bug fixes
- Documentation improvements
- Environment-specific fixes (Windows, macOS, Linux, terminals)
- Missing standard behaviour
- LLM performance improvements

New features and UI changes need design review before implementation. Open a feature request describing the problem and your proposed approach, and wait for a maintainer to approve it before writing code. If you are unsure whether a change fits, choose an issue labeled [`help wanted`](https://github.com/poieticai/tipcode/issues?q=is%3Aissue%20state%3Aopen%20label%3A%22help%20wanted%22), [`good first issue`](https://github.com/poieticai/tipcode/issues?q=is%3Aissue%20state%3Aopen%20label%3A%22good%20first%20issue%22) or [`bug`](https://github.com/poieticai/tipcode/issues?q=is%3Aissue%20state%3Aopen%20label%3Abug).

Want to take on an issue? Leave a comment and a maintainer may assign it unless it is already being worked on.

> [!NOTE]
> PRs that ignore these guardrails will likely be closed.

## Development

Tipcode needs the Node.js version in the `engines` field of [`package.json`](./package.json) (22.19 or newer). From the repository root:

```bash
npm install
npm run build      # compiles to dist/ and stages brand/
npm test           # unit tests and end-to-end runs against a mock API
npm run typecheck  # tsc --noEmit
npm start          # runs the built CLI (node dist/bin.js)
```

There is no Bun requirement: plain Node.js and TypeScript, tests through `node --test`.

### Repository layout

- `src/`: the CLI. `bin.ts` is the entry point; the rest is grouped by concern: `auth.ts`, `login.ts`, `config.ts`, `settings.ts` (config and credentials), `extensions/` (tools, permissions, plan mode, memory, subagents, browser channel, providers), `i18n/` (six locales), `update.ts` / `minisign.ts` (self-update), `safe-bash.ts` / `safe-powershell.ts` (command checks), `policy.ts` (permission decisions).
- `test/`: unit and end-to-end tests (`node --test`), with `test/helpers.ts` providing a mock API.
- `scripts/stage-brand.mjs`: stages `brand/` before build and test.
- `assets/`: README assets.

### Verification

Run typecheck, tests and build before opening a PR. Add a test in `test/` for any behaviour you change or add. Follow the repository [style guide](./AGENTS.md).

## Pull Requests

### Link Issues When Required

Bug fixes, chores and tests must reference an existing issue. Documentation, refactor and feature PRs are exempt from the linked-issue check. When required, use `Fixes #123` or `Closes #123` in the PR description.

Before implementing new functionality, open a feature request describing the problem, why it belongs in Tipcode, and your proposed approach if you have one. Wait for design approval before opening the implementation PR.

Base branches on `dev` and complete the provided pull request template. The default branch is `dev`; `production` is the release branch and only maintainers open PRs against it.

### Keep It Focused

- Keep PRs small and focused on one logical change.
- Explain the problem and why the change fixes it.
- Check whether the functionality already exists.
- For UI changes, include before-and-after screenshots or video.
- For logic changes, explain what you tested and how a reviewer can verify it.

### Keep It Brief

Long, AI-generated PR descriptions and issues may be ignored. Write a short explanation in your own words. If the change cannot be explained briefly, the PR may be too large.

### Use Conventional Titles

Use `type(scope): summary`. Supported types are `feat`, `fix`, `docs`, `chore`, `refactor` and `test`. The scope is optional and names a single area such as `cli`, `tui`, `auth`, `permissions`, `memory`, `providers`, `i18n` or `update`.

Examples:

- `docs: update contributing guide`
- `fix(tui): restore scroll position`
- `feat(memory): add forget command`

## Issues

Bug reports and feature requests must use their issue templates. Blank issues are not allowed; ask support and how-to questions through the [documentation](https://tipcode.dev/docs) or [tipcode.dev](https://tipcode.dev).

Automated checks flag missing templates, placeholder text, AI-generated walls of text and missing meaningful content. Ask a maintainer if an issue was flagged incorrectly.
