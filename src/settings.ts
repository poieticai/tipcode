import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDir } from "./config.ts";

export type PermissionMode = "ask" | "accept-edits" | "auto";
export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "accept-edits", "auto"];

/** Tipcode's own small settings file; the engine keeps its settings elsewhere in the same folder. */
export interface TipcodeSettings {
  language?: string;
  permissionMode?: PermissionMode;
  /** Set once the person has seen the note that free models may log requests. */
  freeNoticeSeen?: boolean;
  /** Offer the engine's own providers (your own API keys and subscriptions) next to the Tipcode account. Off by default. */
  byok?: boolean;
  /** Persistent memory switches (see memory.ts). Each one that is missing means "on". */
  memory?: Partial<MemorySettings>;
  /** false: a new version is only announced at start-up, not installed (see update.ts). Missing means on. */
  autoUpdate?: boolean;
}

/** What the person decided about persistent memory. All on by default; the Memory settings page and `tipcode memory` change them. */
export interface MemorySettings {
  /** Master switch: off means nothing is read, saved or learned. */
  enabled: boolean;
  /** Use the memory shared by all workspaces (the person's habits and a list of known workspaces). */
  global: boolean;
  /** Use the memory of the workspace the agent runs in. */
  workspace: boolean;
  /** Let the agent save what it learns by itself, and review the work once it ends. Off keeps memory read-only. */
  learn: boolean;
}

export const MEMORY_SETTING_KEYS = ["enabled", "global", "workspace", "learn"] as const satisfies readonly (keyof MemorySettings)[];

export function settingsPath(dir = agentDir()): string {
  return join(dir, "tipcode.json");
}

export function readSettings(dir = agentDir()): TipcodeSettings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dir), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return {};
    const s = raw as Record<string, unknown>;
    return {
      language: typeof s.language === "string" ? s.language : undefined,
      permissionMode: PERMISSION_MODES.includes(s.permissionMode as PermissionMode) ? (s.permissionMode as PermissionMode) : undefined,
      freeNoticeSeen: s.freeNoticeSeen === true ? true : undefined,
      byok: s.byok === true ? true : undefined,
      memory: readMemoryPatch(s.memory),
      autoUpdate: s.autoUpdate === false ? false : undefined,
    };
  } catch {
    return {};
  }
}

function readMemoryPatch(raw: unknown): Partial<MemorySettings> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Partial<MemorySettings> = {};
  for (const key of MEMORY_SETTING_KEYS) {
    const v = (raw as Record<string, unknown>)[key];
    if (typeof v === "boolean") out[key] = v;
  }
  return out;
}

export function writeSettings(patch: Partial<TipcodeSettings>, dir = agentDir()): TipcodeSettings {
  const next = { ...readSettings(dir), ...patch };
  const file = settingsPath(dir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  return next;
}

/** BYOK mode: `TIPCODE_BYOK` (1/true or 0/false) wins over the saved setting. */
export function byokEnabled(env: NodeJS.ProcessEnv = process.env, dir = agentDir()): boolean {
  const v = env.TIPCODE_BYOK?.trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return readSettings(dir).byok === true;
}
