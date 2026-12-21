import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { isDangerousCommand, isReadOnlyCommand } from "./safe-bash.ts";
import { isDangerousPowerShell, isReadOnlyPowerShell } from "./safe-powershell.ts";
import type { PermissionMode } from "./settings.ts";

export type Verdict = { kind: "allow" } | { kind: "ask"; why: "edit" | "command" | "dangerous" | "protected" | "outside" | "tool" };

// `subagent` only starts another Tipcode process that follows these same rules itself: it has no terminal to
// ask on, so whatever would need a confirmation is refused there. Starting one is therefore safe in every mode.
// `memory` only edits Tipcode's own notes (it refuses secrets and is switched off in the Memory settings), so it never asks.
// `question` only asks the person; `todowrite`/`todoread` only keep the agent's own task list, so neither needs approval.
// The browser tools that only look at the page in the desktop window (and scroll it): reading its outline, a picture, the console, the
// network list and one element. Everything that clicks, types, runs script, loads an address or calls DevTools is in BROWSER_ACTING_TOOLS.
export const BROWSER_READ_TOOLS = new Set(["browser_snapshot", "browser_screenshot", "browser_console", "browser_network", "browser_inspect", "browser_scroll"]);
export const BROWSER_ACTING_TOOLS = new Set(["browser_click", "browser_type", "browser_eval", "browser_nav", "browser_cdp"]);
const READ_TOOLS = new Set(["read", "image", "grep", "find", "ls", "background_wait", "subagent", "memory", "question", "todowrite", "todoread", ...BROWSER_READ_TOOLS]);
const WRITE_TOOLS = new Set(["edit", "write"]);

export interface PolicyContext {
  mode: PermissionMode;
  cwd: string;
  home?: string;
}

/** Folders and files an edit should never touch without being asked, in any mode. */
function protectedPath(abs: string, home: string): boolean {
  const rel = relative(home, abs);
  const inHome = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const parts = abs.split(sep);
  const base = parts[parts.length - 1] ?? "";
  if (parts.includes(".git") && !abs.endsWith(`${sep}.git`)) return true;
  if (/^\.env(\..*)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) return true;
  if (abs === "/etc" || abs.startsWith("/etc/") || abs.startsWith("/boot/") || abs.startsWith("/usr/")) return true;
  if (inHome) {
    const first = rel.split(sep)[0] ?? "";
    if ([".ssh", ".aws", ".gnupg", ".tipcode", ".kube", ".docker", ".config"].includes(first)) return true;
    if ([".bashrc", ".zshrc", ".profile", ".bash_profile", ".npmrc", ".gitconfig", ".netrc"].includes(first)) return true;
  }
  return false;
}

export function resolvePath(p: unknown, cwd: string, home = homedir()): string | undefined {
  if (typeof p !== "string" || !p) return undefined;
  const expanded = p === "~" ? home : p.startsWith("~/") ? resolve(home, p.slice(2)) : p;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

function insideCwd(abs: string, cwd: string): boolean {
  const rel = relative(cwd, abs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Pure decision: does this tool call run, or must the person confirm it first? */
export function decide(toolName: string, input: Record<string, unknown>, ctx: PolicyContext): Verdict {
  const home = ctx.home ?? homedir();

  if (READ_TOOLS.has(toolName)) {
    // Keeps the device key out of prompts, which are sent to the model provider.
    const abs = resolvePath(input.path, ctx.cwd, home);
    if (abs && /[\\/]\.tipcode[\\/]agent[\\/]auth\.json$/.test(abs)) return { kind: "ask", why: "protected" };
    return { kind: "allow" };
  }

  if (WRITE_TOOLS.has(toolName)) {
    const abs = resolvePath(input.path, ctx.cwd, home);
    if (!abs) return { kind: "ask", why: "edit" };
    if (protectedPath(abs, home)) return { kind: "ask", why: "protected" };
    if (ctx.mode === "auto") return { kind: "allow" };
    if (!insideCwd(abs, ctx.cwd)) return { kind: "ask", why: "outside" };
    return ctx.mode === "accept-edits" ? { kind: "allow" } : { kind: "ask", why: "edit" };
  }

  if (toolName === "bash") {
    const command = typeof input.command === "string" ? input.command : "";
    if (isDangerousCommand(command)) return { kind: "ask", why: "dangerous" };
    if (isReadOnlyCommand(command)) return { kind: "allow" };
    return ctx.mode === "auto" ? { kind: "allow" } : { kind: "ask", why: "command" };
  }

  if (toolName === "powershell") {
    const command = typeof input.command === "string" ? input.command : "";
    if (isDangerousPowerShell(command)) return { kind: "ask", why: "dangerous" };
    if (isReadOnlyPowerShell(command)) return { kind: "allow" };
    return ctx.mode === "auto" ? { kind: "allow" } : { kind: "ask", why: "command" };
  }

  // An opened page runs scripts and can read the project through the preview server, so only auto mode skips the question.
  // Acting on a page (a click can submit a form, a script can do anything the page can) asks the same way.
  if (toolName === "browser_open" || BROWSER_ACTING_TOOLS.has(toolName)) return ctx.mode === "auto" ? { kind: "allow" } : { kind: "ask", why: "tool" };

  // Tools added by extensions, MCP servers and so on.
  return ctx.mode === "ask" ? { kind: "ask", why: "tool" } : { kind: "allow" };
}
