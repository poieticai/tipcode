import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agentDir, PROVIDER_ID } from "./config.ts";

/** The device key stored by `/login` (the engine keeps it in auth.json under the provider id), or undefined. */
export function storedKey(dir = agentDir()): string | undefined {
  try {
    const all = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as Record<string, { access?: unknown; key?: unknown } | undefined>;
    const cred = all[PROVIDER_ID];
    const key = typeof cred?.access === "string" ? cred.access : typeof cred?.key === "string" ? cred.key : undefined;
    return key || undefined;
  } catch {
    return undefined;
  }
}
