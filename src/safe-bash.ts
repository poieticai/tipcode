/**
 * Decides whether a shell command is plainly read-only, and whether it is dangerous enough that it
 * must always be confirmed. This is a convenience layer for fewer prompts, not a sandbox: anything
 * it does not recognise is simply asked about.
 */

const READ_ONLY = new Set([
  "ls", "cat", "pwd", "echo", "head", "tail", "wc", "grep", "rg", "find", "tree", "stat", "file", "du", "df",
  "which", "whoami", "date", "uname", "sort", "diff", "basename", "dirname", "realpath", "readlink", "true",
]);

const GIT_READ_ONLY = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "ls-tree", "cat-file", "grep"]);

/** Never allowed in an unattended command, whatever the tool: they can write, run code or change the system. */
const FORBIDDEN_SYNTAX = /[;&><`\n\r]|\$\(|\$\{/;

const FIND_UNSAFE = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);

function words(segment: string): string[] {
  return segment.trim().split(/\s+/).filter(Boolean);
}

/** `git <args>` is read-only when the subcommand only looks. Shared with the PowerShell check. */
export function gitArgsAreReadOnly(args: string[]): boolean {
  const sub = args[0];
  if (!sub || sub.startsWith("-")) return false;
  if (args.some((a) => a.startsWith("--output") || a === "-o" || a === "--ext-diff" || a === "--textconv")) return false;
  if (GIT_READ_ONLY.has(sub)) return true;
  if (sub === "branch") return args.slice(1).every((a) => ["-a", "-r", "-v", "-vv", "--list", "--show-current", "--all", "--remotes"].includes(a));
  if (sub === "remote") return args.slice(1).every((a) => a === "-v");
  if (sub === "tag") return args.slice(1).every((a) => a === "-l" || a === "--list");
  return false;
}

function segmentIsReadOnly(segment: string): boolean {
  const w = words(segment);
  const cmd = w[0];
  if (!cmd) return false;
  const args = w.slice(1);
  if (cmd === "git") return gitArgsAreReadOnly(args);
  if (["node", "npm", "python", "python3", "pnpm", "yarn", "cargo", "rustc", "go", "java", "docker"].includes(cmd)) {
    return args.length === 1 && ["--version", "-v", "-V", "version"].includes(args[0] ?? "");
  }
  if (!READ_ONLY.has(cmd)) return false;
  if (cmd === "find") return !args.some((a) => FIND_UNSAFE.has(a));
  if (cmd === "rg") return !args.some((a) => a === "--pre" || a.startsWith("--pre="));
  if (cmd === "sort") return !args.some((a) => a === "-o" || a.startsWith("--output"));
  if (cmd === "tree") return !args.some((a) => a === "-o");
  if (cmd === "date") return !args.some((a) => a === "-s" || a === "--set");
  if (cmd === "tail" || cmd === "head") return !args.some((a) => a === "-f" || a === "-F" || a === "--follow");
  return true;
}

/** True when every part of the command (split on pipes) is a known read-only command. */
export function isReadOnlyCommand(command: string): boolean {
  const c = command.trim();
  if (!c || FORBIDDEN_SYNTAX.test(c)) return false;
  return c.split("|").every(segmentIsReadOnly);
}

const DANGEROUS: RegExp[] = [
  /(^|[;&|(])\s*(sudo|doas)\b/,
  /(^|[;&|(])\s*su(\s|$)/,
  /\brm\s+(-[a-z]*[rf][a-z]*|--recursive|--force)\b/i,
  /\b(chmod|chown)\b[^|;&]*(-R\b|-r\b|--recursive|777)/,
  /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/,
  /\bdd\s+[^|;&]*\bof=/,
  /\bmkfs(\.|\s)/,
  />\s*\/dev\/(sd|nvme|hd|disk)/,
  /\bgit\s+push\b[^|;&]*(--force\b|-f\b|--force-with-lease)/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\b[^|;&]*-[a-z]*f/,
  /\bgit\s+checkout\s+(--\s+)?\./,
  /:\(\)\s*\{/,
  /\b(shutdown|reboot|halt|poweroff)\b/,
  /\.tipcode[\\/]agent[\\/]auth\.json/i,
];

export function isDangerousCommand(command: string): boolean {
  return DANGEROUS.some((re) => re.test(command));
}
