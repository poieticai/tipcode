# Changelog

All notable changes to this project are recorded here. Newest first. Entries are in English.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Add every change to `## Unreleased` as it lands, under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` or `Security`. When a release is cut, rename `Unreleased` to the version and date.

## Unreleased

### Added

- Repository setup: issue templates, pull request template, `CODEOWNERS`, `CONTRIBUTING.md`, `AGENTS.md`, `SECURITY.md`, CI (typecheck, test, build) and release workflows.

## 0.1.0 - 2026-12-21

### Added

- Initial open-source release of the Tipcode CLI (`@tipcode/cli`): terminal coding agent that signs in through the browser device flow and talks to the Tipcode API only. Commands `/login`, `/logout`, `/model`, `/usage`, `/permissions`, `/plan`, `/new`, `/resume`, `/compact`, `/memory`, `/language` (en, tr, de, es, fr, pt-BR). Memory notes between sessions, subagents, plan mode, background jobs, image attachments, BYOK keys, signed self-update, and a permission system that asks before edits and risky commands.
