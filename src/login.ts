import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname, platform } from "node:os";
import { dirname, join } from "node:path";

import { ApiError, deviceStart, devicePoll } from "./api.ts";
import { agentDir, PROVIDER_ID } from "./config.ts";

/** A key from the device flow does not expire by itself; the dashboard can revoke it. The engine wants a number, so say "far away". */
export const CREDENTIAL_LIFETIME_MS = 10 * 365 * 24 * 60 * 60 * 1000;

export type LoginFailure = "denied" | "expired" | "too_many_devices" | "unavailable" | "cancelled";

export class LoginError extends Error {
  readonly reason: LoginFailure;

  constructor(reason: LoginFailure) {
    super(reason);
    this.name = "LoginError";
    this.reason = reason;
  }
}

export function deviceName(): string {
  const host = hostname().replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 40).trim() || "computer";
  return `${host} (${platform()})`;
}

export interface CodeInfo {
  userCode: string;
  /** Address that already carries the code, so the page can fill it in. */
  url: string;
  expiresInSeconds: number;
}

export interface LoginHooks {
  onCode(info: CodeInfo): void;
  signal?: AbortSignal;
  /** Replaceable in tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LoginError("cancelled"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LoginError("cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Device sign-in (RFC 8628 style): ask for a code, show it, poll until the person approves it in the
 * browser. Resolves with the device key. Network hiccups while polling are retried until the code expires.
 */
export async function deviceLogin(hooks: LoginHooks): Promise<string> {
  const sleep = hooks.sleep ?? defaultSleep;
  const now = hooks.now ?? Date.now;
  let start;
  try {
    start = await deviceStart(deviceName(), hooks.signal);
  } catch (e) {
    if (hooks.signal?.aborted) throw new LoginError("cancelled");
    throw toLoginError(e);
  }
  hooks.onCode({ userCode: start.user_code, url: start.verification_uri_complete, expiresInSeconds: start.expires_in });

  let interval = Math.max(start.interval, 1) * 1000;
  const deadline = now() + start.expires_in * 1000;
  while (now() < deadline) {
    await sleep(interval, hooks.signal);
    try {
      const out = await devicePoll(start.device_code, hooks.signal);
      return out.access_token;
    } catch (e) {
      if (hooks.signal?.aborted) throw new LoginError("cancelled");
      if (e instanceof ApiError) {
        if (e.code === "authorization_pending") continue;
        if (e.code === "slow_down") {
          interval += 5000;
          continue;
        }
        if (e.code === "unavailable" || e.status >= 500 || e.status === 429) continue;
        throw toLoginError(e);
      }
      throw e;
    }
  }
  throw new LoginError("expired");
}

function toLoginError(e: unknown): LoginError {
  if (e instanceof LoginError) return e;
  if (e instanceof ApiError) {
    switch (e.code) {
      case "access_denied":
        return new LoginError("denied");
      case "expired_token":
      case "invalid_grant":
        return new LoginError("expired");
      case "too_many_devices":
        return new LoginError("too_many_devices");
      default:
        return new LoginError("unavailable");
    }
  }
  return new LoginError("unavailable");
}

// ------------------------------------------------------------------ credentials file

function readAuthFile(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeAuthFile(file: string, content: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Not supported on every file system (Windows); the folder is already the user's own.
  }
}

/** Stores the key where the engine looks for it, so `tipcode login` works before the engine has ever started. */
export function saveCredential(key: string, dir = agentDir(), now = Date.now()): void {
  const file = join(dir, "auth.json");
  const all = readAuthFile(file);
  all[PROVIDER_ID] = { type: "oauth", access: key, refresh: key, expires: now + CREDENTIAL_LIFETIME_MS };
  writeAuthFile(file, all);
}

/** Returns true when a key was stored and has been removed. */
export function removeCredential(dir = agentDir()): boolean {
  const file = join(dir, "auth.json");
  const all = readAuthFile(file);
  if (!(PROVIDER_ID in all)) return false;
  delete all[PROVIDER_ID];
  writeAuthFile(file, all);
  return true;
}
