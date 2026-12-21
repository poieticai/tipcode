<p align="center">
  <img src="assets/icon.png" alt="Tipcode" width="96" height="96">
</p>

# @tipcode/cli

Tipcode in your terminal: an open-source coding agent that costs cents.

**Anyone can start for free.** Create an account at [tipcode.dev](https://tipcode.dev), no card needed, and
the free models work right away. Paid plans add a monthly allowance for the stronger models.

```bash
npm install -g https://tipcode.dev/releases/cli/tipcode-cli-latest.tgz
tipcode login      # approve the code in your browser
tipcode            # start in the current folder
tipcode -p "explain this repository"   # one answer, no interface
```

Needs Node.js 22.19 or newer.

Tipcode updates itself: when a new version is out it is installed the next time you start `tipcode` in a terminal
(only releases signed by Tipcode are accepted). `tipcode update` installs it now, `tipcode update --check` only looks.
`TIPCODE_NO_UPDATE=1` turns updates off; `"autoUpdate": false` in `~/.tipcode/agent/tipcode.json` only tells you.

## Commands

| Command | What it does |
|---|---|
| `/login`, `/logout` | Sign in with the browser, or sign out on this device |
| `/model` | Choose the model |
| `/usage` | Allowance left, spend this month, plan |
| `/permissions [ask\|accept-edits\|auto]` | How much the agent may do without asking |
| `/plan` | Read-only exploration first; approve before it implements |
| `/new`, `/resume`, `/compact` | Sessions |
| `/memory` | What Tipcode remembers between sessions (`status`, `list`, `add`, `forget`, `clear`, `on`, `off`, `learn on\|off`) |
| `/language` | Interface language (en, tr, de, es, fr, pt-BR) |

The language comes from `TIPCODE_LANG`, then your locale (`LC_ALL`, `LANG`), and defaults to English.
`/language` saves a choice in `~/.tipcode/agent/tipcode.json`. Tipcode's own messages and prompts are
translated; the underlying terminal interface (key hints, built-in dialogs) is English.

## Memory

Tipcode keeps short notes between sessions: how you like to work (global) and what it learns about each
project (per workspace, the git root of the folder you start it in). They are read at the start of every run
and saved by the agent while it works; after a larger task it reviews what was worth keeping (one short extra
request). The notes are plain JSON in `~/.tipcode/agent/memory/`, shared with the desktop app, and secrets are
never saved. Notes are sent to the model together with your messages, like the rest of the conversation.

```bash
tipcode memory                 # status and where the files are
tipcode memory list            # the notes, with ids
tipcode memory add "Tests run with make check"        # a note for this workspace
tipcode memory forget m1a2b3c  # forget one
tipcode memory learn off       # keep memory read-only; also: on, global off, workspace off
tipcode memory off             # read, save and learn nothing (TIPCODE_MEMORY=0 does the same)
```

## Permissions

By default the agent asks before it edits a file or runs a command. Plainly read-only commands
(`ls`, `git status`, ...) run without asking. Sensitive files (`.env`, `.git`, `~/.ssh`, this app's own
key file) and risky commands (`rm -rf`, `sudo`, `git push --force`, ...) are always confirmed.
Non-interactive runs (`-p`, pipes) cannot ask, so those actions are refused unless you start with
`--permission-mode accept-edits` (edits inside the project) or `--permission-mode auto`.

This is a safety net against mistakes, not a sandbox. Run the agent in a container or VM if you need
isolation.

## Where things live

- `~/.tipcode/agent/auth.json`: the device key (revoke it any time in the dashboard under Devices)
- `~/.tipcode/agent/tipcode.json`: language, default permission mode
- `~/.tipcode/agent/sessions/`: conversation history
- `TIPCODE_API_URL`: point the app at another Tipcode server (default `https://api.tipcode.dev`)

## Network

The app talks to the Tipcode API only. It sends no telemetry and contacts no other service; the
upload commands of the underlying agent engine are pointed at an address that refuses the connection.
(With your own provider keys, `tipcode byok on`, requests go straight to that provider.) On first start it downloads
the `fd` and `rg` search helpers from their GitHub releases into `~/.tipcode/agent/bin`.

## Build and test

```bash
npm install
npm run build   # compiles to dist/ and stages brand/ (the name and config folder the agent engine reads)
npm test        # unit tests and end-to-end runs against a mock API
```

MIT licensed. Open-source credits: `THIRD_PARTY_NOTICES.md`.
