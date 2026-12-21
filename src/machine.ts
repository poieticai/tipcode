import { ApiError, fetchUsage } from "./api.ts";
import { byokCommand, byokKeyCommand } from "./byok.ts";
import { BYOK_PROVIDERS, readSecret, savedProviders } from "./byok-keys.ts";
import { storedKey } from "./auth.ts";
import { LoginError, deviceLogin, saveCredential } from "./login.ts";
import { loginMessage } from "./login-message.ts";
import { memoryApi } from "./memory.ts";
import { byokEnabled } from "./settings.ts";

/**
 * Machine-readable entry points for the desktop app, so it reuses this code instead of re-implementing the
 * sign-in flow. Output is one JSON object per line on stdout.
 */

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** `tipcode login --json`: {"event":"code",...} then {"event":"done"} or {"event":"error",...}. Returns the exit code. */
export async function loginJson(): Promise<number> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  // The desktop app closes our stdin to ask for a cancel; a hard kill also works but cannot say goodbye.
  process.stdin.once("end", cancel);
  process.stdin.resume();
  try {
    const key = await deviceLogin({
      signal: controller.signal,
      onCode: (info) => emit({ event: "code", user_code: info.userCode, url: info.url, expires_in: info.expiresInSeconds }),
    });
    saveCredential(key);
    emit({ event: "done" });
    return 0;
  } catch (e) {
    emit({ event: "error", reason: e instanceof LoginError ? e.reason : "unavailable", message: loginMessage(e) });
    return e instanceof LoginError && e.reason === "cancelled" ? 130 : 1;
  } finally {
    process.stdin.pause();
  }
}

/** `tipcode usage --json`: the plan and how full its windows are, as the API reports it (no amounts), or {"error":{"code":...}}. */
export async function usageJson(): Promise<number> {
  const key = storedKey();
  if (!key) {
    emit({ error: { code: "not_signed_in" } });
    return 1;
  }
  try {
    emit(await fetchUsage(key));
    return 0;
  } catch (e) {
    if (e instanceof ApiError) emit({ error: { code: e.status === 401 ? "not_signed_in" : e.code, status: e.status } });
    else emit({ error: { code: "unavailable" } });
    return 1;
  }
}

/**
 * `tipcode memory <verb> --json [--payload <json>]`: the desktop app's Memory page. The answer is one JSON object,
 * `{"ok":true,"state":{...}}` or `{"ok":false,"error":"..."}`; see `memoryApi` for the verbs.
 */
export function memoryJson(args: string[]): number {
  const verb = args.find((a) => !a.startsWith("--")) ?? "list";
  const at = args.indexOf("--payload");
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = at >= 0 && args[at + 1] ? JSON.parse(args[at + 1]!) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch {
    emit({ ok: false, error: "bad_input" });
    return 1;
  }
  const answer = memoryApi(verb, payload);
  emit(answer);
  return answer.ok ? 0 : 1;
}

/**
 * `tipcode byok status|key <provider>|remove <provider> --json`: the desktop app's provider settings. One JSON
 * object: `{"ok":true,...}` or `{"ok":false,"error":"<message in the person's language>"}`. `key` reads one stdin
 * line, `{"key":"..."}`, so a key is never an argument (those show in the process list).
 */
export async function byokJson(args: string[]): Promise<number> {
  const [verb = "status", name] = args.filter((a) => !a.startsWith("--"));
  const answer = (r: { ok: boolean; message: string }) => {
    emit(r.ok ? { ok: true } : { ok: false, error: r.message });
    return r.ok ? 0 : 1;
  };
  if (verb === "status") {
    const saved = new Set(savedProviders().map((p) => p.id));
    emit({ ok: true, byok: byokEnabled(), providers: BYOK_PROVIDERS.map((p) => ({ id: p.id, name: p.name, keys_url: p.keysUrl, saved: saved.has(p.id) })) });
    return 0;
  }
  if (verb === "remove") return answer(byokCommand(`remove ${name ?? ""}`));
  if (verb === "key") {
    let key: string | undefined;
    try {
      const line = await readSecret("");
      const parsed = JSON.parse(line) as { key?: unknown };
      key = typeof parsed.key === "string" ? parsed.key : undefined;
    } catch {
      // handled below
    }
    return answer(await byokKeyCommand(name, { read: async () => key ?? "" }));
  }
  emit({ ok: false, error: "bad_input" });
  return 1;
}
