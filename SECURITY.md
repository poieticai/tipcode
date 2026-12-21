# Security

## IMPORTANT

We do not accept AI generated security reports. We receive a large number of
these and we do not have the resources to review them all. Reports that look
AI generated will be closed without a response.

## Threat Model

### Overview

Tipcode is an AI-powered coding agent that runs locally on your machine. It
gives the agent tools including shell execution, file operations, search and
network access, and connects to the Tipcode API (`api.tipcode.dev`) for models
and the account.

### No Sandbox

Tipcode does **not** sandbox the agent. The permission system (`/permissions`,
`src/policy.ts`) exists as a UX feature to help users stay aware of what actions
the agent is taking - it prompts for confirmation before editing files or running
commands, and refuses risky ones. However, it is not designed to provide
security isolation.

If you need true isolation, run Tipcode inside a Docker container or VM.

### Credentials and Local Files

The device key is stored in `~/.tipcode/agent/auth.json`, settings in
`~/.tipcode/agent/tipcode.json`, sessions in `~/.tipcode/agent/sessions/` and
memory notes in `~/.tipcode/agent/memory/`. Anyone with access to these files
on your machine has access to your account or data; local file access is not a
vulnerability.

### Updates

Tipcode self-updates only from releases signed by Tipcode; unsigned or
modified releases are refused (`src/minisign.ts`). A signature bypass would be
in scope.

### Network

Without BYOK keys the app talks to the Tipcode API only; it sends no telemetry
and contacts no other service. With `tipcode byok on`, requests go straight to
the configured provider. On first start it downloads the `fd` and `rg` search
helpers from their GitHub releases.

### Out of Scope

| Category                        | Rationale                                                                     |
| ------------------------------- | ----------------------------------------------------------------------------- |
| **Sandbox escapes**             | The permission system is not a sandbox (see above)                            |
| **Model behaviour / prompt injection** | The agent may do what a model tells it within the permissions the user granted |
| **LLM provider data handling**  | Data sent to your configured provider is governed by their policies           |
| **MCP server behaviour**        | External MCP servers you configure are outside our trust boundary             |
| **Malicious config files**      | Users control their own config; modifying it is not an attack vector          |
| **Local file access**           | Anyone who can read `~/.tipcode` on your machine already has your credentials |

---

# Reporting Security Issues

We appreciate your efforts to responsibly disclose your findings, and will make
every effort to acknowledge your contributions.

To report a security issue, please use the GitHub Security Advisory
["Report a Vulnerability"](https://github.com/poieticai/tipcode/security/advisories/new)
tab.

The team will send a response indicating the next steps in handling your
report. After the initial reply to your report, the team will keep you informed
of the progress towards a fix and full announcement, and may ask for additional
information or guidance.
