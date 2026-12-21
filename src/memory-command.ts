import { agentDir } from "./config.ts";
import { currentLanguage, t, type Key } from "./i18n/index.ts";
import type { Language } from "./lang.ts";
import { MAX_ENTRIES, MAX_TEXT, addEntry, clearAll, clearScope, memoryDir, memorySettings, memoryState, removeEntry, setMemorySettings, workspaceRoot, type MemoryEntry, type MemoryError, type MemoryScope } from "./memory.ts";
import { readSettings, type MemorySettings } from "./settings.ts";

type Result = { ok: boolean; message: string };

const SWITCHES: Record<string, { key: keyof MemorySettings; name: Key }> = {
  on: { key: "enabled", name: "memory.nameMemory" },
  global: { key: "global", name: "memory.nameGlobal" },
  workspace: { key: "workspace", name: "memory.nameWorkspace" },
  learn: { key: "learn", name: "memory.nameLearn" },
};

function state(on: boolean, lang: Language): string {
  return t(on ? "memory.stateOn" : "memory.stateOff", {}, lang);
}

function errorMessage(error: MemoryError, lang: Language): string {
  switch (error) {
    case "empty":
      return t("memory.errEmpty", {}, lang);
    case "too_long":
      return t("memory.errTooLong", { max: MAX_TEXT }, lang);
    case "secret":
      return t("memory.errSecret", {}, lang);
    case "full":
      return t("memory.errFull", { max: MAX_ENTRIES }, lang);
    case "not_found":
      return t("memory.notFound", {}, lang);
    default:
      return t("memory.errUnreadable", {}, lang);
  }
}

function listEntries(entries: readonly MemoryEntry[]): string[] {
  return [...entries].sort((a, b) => b.updatedAt - a.updatedAt).map((e) => `  (${e.id}) [${e.kind}] ${e.text}`);
}

/**
 * `tipcode memory …` and `/memory …`: look at and change what Tipcode remembers. Nothing here leaves the machine;
 * the desktop app's Memory page edits the same files.
 */
export function memoryCommand(arg: string, options: { cwd: string; env?: NodeJS.ProcessEnv; lang?: Language; dir?: string }): Result {
  const env = options.env ?? process.env;
  const lang = options.lang ?? currentLanguage();
  const dir = options.dir ?? agentDir();
  const words = arg.trim().split(/\s+/).filter(Boolean);
  const verb = (words.shift() ?? "status").toLowerCase();
  const settings = memorySettings(env, dir);
  const root = workspaceRoot(options.cwd);

  if (verb === "status") {
    const s = memoryState(options.cwd, env, dir);
    const lines = [
      t("memory.status", { enabled: state(settings.enabled, lang) }, lang),
      t("memory.statusGlobal", { state: state(settings.global, lang), count: s.global.entries.length }, lang),
      t("memory.statusWorkspace", { state: state(settings.workspace, lang), count: s.workspace?.entries.length ?? 0, name: s.workspace?.name ?? "" }, lang),
      t("memory.statusLearn", { state: state(settings.learn, lang) }, lang),
      t("memory.statusFiles", { path: memoryDir(dir) }, lang),
    ];
    // Switched off by the environment, not by the saved setting.
    if (!settings.enabled && readSettings(dir).memory?.enabled !== false) lines.push(t("memory.envOff", {}, lang));
    return { ok: true, message: lines.join("\n") };
  }

  if (verb in SWITCHES) {
    const sw = SWITCHES[verb]!;
    // `on` / `off` alone is the master switch; `learn on`, `global off` and so on name the part.
    const value = verb === "on" ? "on" : words[0]?.toLowerCase();
    if (value !== "on" && value !== "off") return { ok: false, message: t("memory.usage", {}, lang) };
    const next = setMemorySettings({ [sw.key]: value === "on" }, dir);
    const lines = [t("memory.changed", { what: t(sw.name, {}, lang), state: state(next[sw.key], lang) }, lang)];
    if (sw.key === "enabled" && value === "on" && env.TIPCODE_MEMORY && !memorySettings(env, dir).enabled) lines.push(t("memory.envOff", {}, lang));
    return { ok: true, message: lines.join("\n") };
  }
  if (verb === "off") {
    const next = setMemorySettings({ enabled: false }, dir);
    return { ok: true, message: t("memory.changed", { what: t("memory.nameMemory", {}, lang), state: state(next.enabled, lang) }, lang) };
  }

  if (verb === "list") {
    const which = words[0]?.toLowerCase();
    const s = memoryState(options.cwd, env, dir);
    const lines: string[] = [];
    if (which !== "workspace") lines.push(t("memory.listGlobal", {}, lang), ...(s.global.entries.length ? listEntries(s.global.entries) : [`  ${t("memory.listEmpty", {}, lang)}`]));
    if (which !== "global" && s.workspace) lines.push(t("memory.listWorkspace", { name: s.workspace.name }, lang), ...(s.workspace.entries.length ? listEntries(s.workspace.entries) : [`  ${t("memory.listEmpty", {}, lang)}`]));
    return { ok: true, message: lines.join("\n") };
  }

  if (verb === "add") {
    const scope: MemoryScope = words[0]?.toLowerCase() === "global" ? "global" : "workspace";
    if (words[0]?.toLowerCase() === "global" || words[0]?.toLowerCase() === "workspace") words.shift();
    const r = addEntry({ scope, root, dir }, { text: words.join(" "), source: "user" });
    if (!r.ok) return { ok: false, message: errorMessage(r.error, lang) };
    if (r.status === "duplicate") return { ok: true, message: t("memory.duplicate", {}, lang) };
    return { ok: true, message: t("memory.added", { scope: t(scope === "global" ? "memory.scopeGlobal" : "memory.scopeWorkspace", {}, lang), id: r.entry?.id ?? "" }, lang) };
  }

  if (verb === "forget") {
    const id = words[0];
    if (!id) return { ok: false, message: t("memory.usage", {}, lang) };
    for (const scope of ["workspace", "global"] as const) {
      if (removeEntry({ scope, root, dir }, id).ok) return { ok: true, message: t("memory.forgot", { id }, lang) };
    }
    return { ok: false, message: t("memory.notFound", {}, lang) };
  }

  if (verb === "clear") {
    const which = words[0]?.toLowerCase();
    if (which !== "global" && which !== "workspace" && which !== "all") return { ok: false, message: t("memory.usage", {}, lang) };
    if (words[1]?.toLowerCase() !== "yes") return { ok: false, message: t("memory.confirmClear", { command: `memory clear ${which} yes` }, lang) };
    if (which === "all") clearAll(dir);
    else clearScope({ scope: which, root, dir });
    const label = which === "all" ? t("memory.scopeAll", {}, lang) : t(which === "global" ? "memory.scopeGlobal" : "memory.scopeWorkspace", {}, lang);
    return { ok: true, message: t("memory.cleared", { scope: label }, lang) };
  }

  return { ok: false, message: t("memory.usage", {}, lang) };
}
