import { homedir } from "node:os";
import { join } from "node:path";

export const PROVIDER_ID = "tipcode";
export const PRODUCT = "Tipcode";
/** Prefix on the name of a model the account may not use yet; the desktop app greys those out. */
export const LOCKED_MODEL_MARK = "\u{1F512} ";
/** Public address of the Tipcode API (the gateway for models and usage, the control API for sign-in). */
export const DEFAULT_API_URL = "https://api.tipcode.dev";

export function apiUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.TIPCODE_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
}

/** Same folder the Tipcode desktop app uses, so a sign-in on one works on the other. */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.TIPCODE_CODING_AGENT_DIR;
  if (fromEnv) return fromEnv.startsWith("~") ? join(homedir(), fromEnv.slice(1)) : fromEnv;
  return join(homedir(), ".tipcode", "agent");
}
