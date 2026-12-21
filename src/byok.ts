import { AuthFileError, BYOK_PROVIDERS, cleanKey, findProvider, readSecret, removeProviderKey, saveProviderKey, savedProviders } from "./byok-keys.ts";
import { PRODUCT } from "./config.ts";
import { currentLanguage, t } from "./i18n/index.ts";
import type { Language } from "./lang.ts";
import { byokEnabled, readSettings, writeSettings } from "./settings.ts";

type Result = { ok: boolean; message: string };

/**
 * `tipcode byok [on|off|status|key <provider>|remove <provider>]` and `/byok`: use your own key from OpenRouter or
 * OpenCode next to the Tipcode account. The key stays in the person's own the engine auth file and requests go straight to
 * that provider, never through Tipcode. The mode is read when the program starts, so a change applies after a restart.
 */
export function byokCommand(arg: string | undefined, env: NodeJS.ProcessEnv = process.env, lang: Language = currentLanguage(), dir?: string): Result {
  const [what = "status", name] = (arg ?? "").trim().split(/\s+/).filter(Boolean).map((w, i) => (i === 0 ? w.toLowerCase() : w));
  const providers = BYOK_PROVIDERS.map((p) => p.id).join(", ");
  if (what === "on" || what === "off") {
    writeSettings({ byok: what === "on" }, dir);
    const lines = [t(what === "on" ? "byok.nowOn" : "byok.nowOff", { product: PRODUCT }, lang)];
    if (env.TIPCODE_BYOK) lines.push(t("byok.envOverride", {}, lang));
    return { ok: true, message: lines.join("\n") };
  }
  if (what === "status") {
    const on = byokEnabled(env, dir);
    const lines = [t(on ? "byok.statusOn" : "byok.statusOff", { product: PRODUCT }, lang)];
    const saved = savedProviders(dir);
    lines.push(saved.length ? t("byok.savedKeys", { providers: saved.map((p) => p.name).join(", ") }, lang) : t("byok.noKeys", {}, lang));
    if (env.TIPCODE_BYOK && on !== (readSettings(dir).byok === true)) lines.push(t("byok.envOverride", {}, lang));
    return { ok: true, message: lines.join("\n") };
  }
  if (what === "key" || what === "remove") {
    const provider = findProvider(name);
    if (!provider) return { ok: false, message: t("byok.unknownProvider", { providers }, lang) };
    // A key typed into a slash command would stay in the input history: it is entered in the terminal command instead.
    if (what === "key") return { ok: false, message: t("byok.keyInSession", { id: provider.id }, lang) };
    try {
      return { ok: true, message: t(removeProviderKey(provider, dir) ? "byok.keyRemoved" : "byok.keyNone", { provider: provider.name }, lang) };
    } catch (e) {
      if (e instanceof AuthFileError) return { ok: false, message: t("byok.authFile", {}, lang) };
      throw e;
    }
  }
  return { ok: false, message: t("byok.usage", {}, lang) };
}

/**
 * `tipcode byok key <provider>`: reads the key from a hidden prompt (or from stdin when piped), saves it and turns
 * BYOK on, so the provider's models are there the next time Tipcode starts. The key is never an argument, which
 * would show in the process list and the shell history.
 */
export async function byokKeyCommand(
  name: string | undefined,
  options: { env?: NodeJS.ProcessEnv; lang?: Language; dir?: string; read?: (prompt: string) => Promise<string> } = {},
): Promise<Result> {
  const lang = options.lang ?? currentLanguage();
  const provider = findProvider(name);
  if (!provider) return { ok: false, message: t("byok.unknownProvider", { providers: BYOK_PROVIDERS.map((p) => p.id).join(", ") }, lang) };
  const lines: string[] = [];
  if (process.stdin.isTTY && !options.read) lines.push(t("byok.keyHint", { provider: provider.name, url: provider.keysUrl }, lang));
  let input: string;
  try {
    input = await (options.read ?? readSecret)(t("byok.keyPrompt", { provider: provider.name }, lang));
  } catch {
    return { ok: false, message: t("byok.cancelled", {}, lang) };
  }
  const key = cleanKey(input);
  if (!key) return { ok: false, message: t(input.trim() ? "byok.keyInvalid" : "byok.keyEmpty", {}, lang) };
  try {
    saveProviderKey(provider, key, options.dir);
  } catch (e) {
    if (e instanceof AuthFileError) return { ok: false, message: t("byok.authFile", {}, lang) };
    throw e;
  }
  // Adding a key means the person wants to use it, so the mode is switched on with it.
  writeSettings({ byok: true }, options.dir);
  lines.push(t("byok.keySaved", { provider: provider.name, product: PRODUCT }, lang));
  if ((options.env ?? process.env).TIPCODE_BYOK && !byokEnabled(options.env, options.dir)) lines.push(t("byok.envOverride", {}, lang));
  return { ok: true, message: lines.join("\n") };
}
