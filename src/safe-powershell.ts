/**
 * The PowerShell counterpart of safe-bash.ts: which commands are plainly read-only and which must always be
 * confirmed. Same promise: fewer prompts, not a sandbox. Whatever is not recognised is asked about.
 */
import { gitArgsAreReadOnly, isDangerousCommand } from "./safe-bash.ts";

/** Cmdlets and their common aliases that only look. Lower case. */
const READ_ONLY = new Set([
  "get-childitem", "gci", "ls", "dir",
  "get-content", "gc", "cat", "type",
  "get-location", "pwd", "gl",
  "get-item", "gi", "test-path",
  "select-string", "sls",
  "measure-object", "measure",
  "get-date", "select-object", "select", "sort-object", "sort",
  "format-table", "ft", "format-list", "fl",
]);

/** A script block, a variable, a sub-expression, a call, a redirection, a splat, a second statement, an escape. */
const FORBIDDEN_SYNTAX = /[;&><`$(){}@\n\r]/;

function words(segment: string): string[] {
  return segment.trim().split(/\s+/).filter(Boolean);
}

function segmentIsReadOnly(segment: string): boolean {
  const w = words(segment.toLowerCase());
  const cmd = w[0];
  if (!cmd) return false;
  const args = w.slice(1);
  if (cmd === "git") return gitArgsAreReadOnly(words(segment).slice(1));
  if (!READ_ONLY.has(cmd)) return false;
  // `-Wait` and `-Tail`-style follows never end; the pager-like cmdlets have nothing else that writes.
  if ((cmd === "get-content" || cmd === "gc" || cmd === "cat" || cmd === "type") && args.some((a) => a === "-wait" || /^-wa/.test(a))) return false;
  return true;
}

/** True when every part of the command (split on pipes) is a known read-only command. */
export function isReadOnlyPowerShell(command: string): boolean {
  const c = command.trim();
  if (!c || FORBIDDEN_SYNTAX.test(c)) return false;
  // Even looking at a network path (\\server\share) signs in to that server with the person's Windows account.
  if (/[\\/]{2}/.test(c)) return false;
  return c.split("|").every(segmentIsReadOnly);
}

/** Backticks escape plain letters and quotes hide the command name; both are removed before looking. */
function normalise(command: string): string {
  return command.toLowerCase().replace(/[`'"]/g, "");
}

const REMOVE_COMMANDS = new Set(["remove-item", "rm", "ri", "del", "erase", "rd", "rmdir"]);

/** PowerShell accepts any unambiguous prefix of a parameter name, so `-r`, `-rec` and `-fo` all count. */
function isPrefixOf(full: string, name: string): boolean {
  return name.length > 0 && full.startsWith(name);
}

function removesRecursivelyOrForced(statement: string): boolean {
  const tokens = statement.split(/\s+/).filter(Boolean);
  const at = tokens.findIndex((t) => REMOVE_COMMANDS.has(t));
  if (at < 0) return false;
  return tokens.slice(at + 1).some((t) => {
    if (t === "/s" || t === "/q" || t === "/f") return true;
    if (!t.startsWith("-")) return false;
    const name = t.slice(1).split(":")[0] ?? "";
    // `-rf` and `-fr` are the bash habit and are just as harmful here.
    return isPrefixOf("recurse", name) || isPrefixOf("force", name) || /^[rf]{2}$/.test(name);
  });
}

const DANGEROUS: RegExp[] = [
  /\b(invoke-expression|iex)\b/,
  /\b(format-volume|clear-disk|initialize-disk|remove-partition|diskpart)\b/,
  /\bformat(\.com)?\s+[a-z]:/,
  /\b(sudo|gsudo|runas)\b/,
  /-v(e(r(b)?)?)?[:\s]+runas\b/,
  /\bset-executionpolicy\b/,
  /\b(stop-computer|restart-computer)\b/,
  /\breg(\.exe)?\s+delete\b/,
];

/** `powershell -enc ...` hides what will run. */
function hasEncodedCommand(c: string): boolean {
  if (!/\b(powershell|pwsh)(\.exe)?\b/.test(c) && !/\s-enc/.test(c)) return false;
  return c
    .split(/\s+/)
    .some((t) => {
      if (!t.startsWith("-") || t.length < 2) return false;
      const name = t.slice(1).split(":")[0] ?? "";
      return name === "ec" || isPrefixOf("encodedcommand", name);
    });
}

export function isDangerousPowerShell(command: string): boolean {
  const c = normalise(command);
  if (isDangerousCommand(c)) return true;
  if (DANGEROUS.some((re) => re.test(c))) return true;
  if (hasEncodedCommand(c)) return true;
  const statements = c.split(/[;&\n\r(){}]+/);
  for (const s of statements) {
    if (removesRecursivelyOrForced(s)) return true;
    if (/\bremove-itemproperty\b/.test(s) && /\b(hklm|hkey_local_machine)\b/.test(s)) return true;
  }
  return false;
}
