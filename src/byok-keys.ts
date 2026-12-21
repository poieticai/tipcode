import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDir } from "./config.ts";
import { BYOK_PROVIDER_IDS } from "./engine-patches.ts";

/** A provider the person can use with their own key. The ids are the engine's provider ids (see BYOK_PROVIDER_IDS). */
export interface ByokProvider {
  id: string;
  /** Shown to the person; brand names, not translated. */
  name: string;
  /** Where they create a key. */
  keysUrl: string;
  /** Other spellings accepted on the command line. */
  aliases?: string[];
}

export const BYOK_PROVIDERS: readonly ByokProvider[] = [
  { id: "openrouter", name: "OpenRouter", keysUrl: "https://openrouter.ai/keys" },
  { id: "opencode", name: "OpenCode Zen", keysUrl: "https://opencode.ai/auth", aliases: ["zen", "opencode-zen"] },
  { id: "opencode-go", name: "OpenCode Go", keysUrl: "https://opencode.ai/auth", aliases: ["go"] },
];

// The list shown to people and the list the the engine patch lets through must never drift apart.
for (const p of BYOK_PROVIDERS) if (!BYOK_PROVIDER_IDS.includes(p.id)) throw new Error(`Tipcode: ${p.id} is missing from BYOK_PROVIDER_IDS`);

export function findProvider(name: string | undefined): ByokProvider | undefined {
  const n = name?.trim().toLowerCase();
  if (!n) return undefined;
  return BYOK_PROVIDERS.find((p) => p.id === n || p.aliases?.includes(n));
}

export class AuthFileError extends Error {}

function authPath(dir: string): string {
  return join(dir, "auth.json");
}

/** Reads the engine's auth file. A missing file is empty; one that is not a JSON object is an error, never overwritten. */
function readAuth(dir: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(authPath(dir), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new AuthFileError("auth.json could not be read");
  }
  if (!text.trim()) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  } catch {
    // falls through
  }
  throw new AuthFileError("auth.json is not valid");
}

function writeAuth(dir: string, all: Record<string, unknown>): void {
  const file = authPath(dir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // The file holds secrets: owner-only from the first byte, and it stays that way after the rename.
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Not every file system has modes.
  }
}

/** A key is a single token. Rejects empty input and anything with whitespace or control characters. */
export function cleanKey(input: string | undefined): string | undefined {
  const key = input?.trim();
  if (!key || /[\s\u0000-\u001f\u007f]/.test(key)) return undefined;
  return key;
}

/** Saves an API key for `provider` in the engine's auth file, where the engine reads it, keeping every other entry. */
export function saveProviderKey(provider: ByokProvider, key: string, dir = agentDir()): void {
  const all = readAuth(dir);
  all[provider.id] = { type: "api_key", key };
  writeAuth(dir, all);
}

/** Removes the saved key; returns false if there was none. Only api-key entries of the supported providers. */
export function removeProviderKey(provider: ByokProvider, dir = agentDir()): boolean {
  const all = readAuth(dir);
  const entry = all[provider.id] as { type?: unknown } | undefined;
  if (!entry || typeof entry !== "object") return false;
  delete all[provider.id];
  writeAuth(dir, all);
  return true;
}

/** The supported providers that have something saved (a key or a sign-in). The secrets themselves are never returned. */
export function savedProviders(dir = agentDir()): ByokProvider[] {
  try {
    const all = readAuth(dir);
    return BYOK_PROVIDERS.filter((p) => all[p.id] && typeof all[p.id] === "object");
  } catch {
    return [];
  }
}

/** Reads a key without echoing it: from the terminal when there is one, otherwise the first line of stdin. */
export async function readSecret(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
  if (!input.isTTY) {
    let data = "";
    input.setEncoding("utf8");
    for await (const chunk of input) {
      data += chunk;
      if (data.includes("\n")) break;
    }
    return data.split(/\r?\n/)[0] ?? "";
  }
  return new Promise((resolve, reject) => {
    let value = "";
    output.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const done = (fn: () => void) => {
      input.setRawMode(false);
      input.pause();
      input.off("data", onData);
      output.write("\n");
      fn();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") return done(() => reject(new Error("cancelled")));
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return done(() => resolve(value));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.on("data", onData);
  });
}
