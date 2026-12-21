import { createLocalPowerShellOperations, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ApiError, fetchUsage, type UsageInfo } from "../api.ts";
import { storedKey } from "../auth.ts";
import { LANGUAGES, LANGUAGE_NAMES, matchLanguage, type Language } from "../lang.ts";
import { currentLanguage, setLanguage, t } from "../i18n/index.ts";
import { byokCommand } from "../byok.ts";
import { readSettings, writeSettings } from "../settings.ts";
import { bashAvailable } from "./background.ts";

/** One line that tells the model where it runs and which tool to run commands with; it otherwise guesses. */
export function osLine(platform: NodeJS.Platform, hasBash: boolean, active: readonly string[]): string {
  if (platform === "win32") {
    const shell = active.includes("powershell") ? "Run commands with the powershell tool and write PowerShell syntax (use Get-ChildItem, not ls -la; separate statements with a semicolon)." : active.includes("bash") ? "Run commands with the bash tool." : "";
    return `Operating system: Windows. ${shell}${hasBash && active.includes("powershell") ? " A bash tool is also available if a command needs it." : ""}`.trim();
  }
  const name = platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : platform;
  return `Operating system: ${name}.${active.includes("bash") ? " Run commands with the bash tool." : ""}`;
}

/** 1 USD = 1,000,000 micros. */
export function formatMicros(micros: number, lang: Language = currentLanguage()): string {
  const usd = micros / 1_000_000;
  const digits = Math.abs(usd) >= 1 ? 2 : 4;
  return new Intl.NumberFormat(lang, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: digits }).format(usd);
}

export function usageText(u: UsageInfo, lang: Language = currentLanguage()): string {
  // The plan is shown as limits, never as an amount of money left.
  const lines: string[] = [];
  if (u.plan?.label) {
    const date = u.plan.period_end ? new Intl.DateTimeFormat(lang, { dateStyle: "medium" }).format(new Date(u.plan.period_end)) : "";
    lines.push(t(u.plan.cancels_at_period_end ? "usage.planEnds" : "usage.planRenews", { plan: u.plan.label, date }, lang));
    if (u.plan.status === "past_due") lines.push(t("usage.pastDue", {}, lang));
  }
  for (const [key, w] of [["usage.window5h", u.limits?.five_hour], ["usage.windowWeekly", u.limits?.weekly]] as const) {
    if (w && w.limit_micros > 0) lines.push(t(key, { percent: String(Math.min(100, Math.round((w.used_micros / w.limit_micros) * 100))) }, lang));
  }
  if (u.account_status !== "active") lines.push(t("usage.suspended", {}, lang));
  return lines.join("\n");
}

export default function commands(ext: ExtensionAPI): void {
  ext.registerCommand("byok", {
    description: t("byok.commandDescription"),
    handler: async (args, ctx) => {
      const out = byokCommand(args.trim() || undefined);
      ctx.ui.notify(out.message, out.ok ? "info" : "warning");
    },
  });

  ext.registerCommand("usage", {
    description: t("usage.commandDescription"),
    handler: async (_args, ctx) => {
      const key = storedKey();
      if (!key) {
        ctx.ui.notify(t("usage.notSignedIn"), "warning");
        return;
      }
      try {
        ctx.ui.notify(usageText(await fetchUsage(key)), "info");
      } catch (e) {
        ctx.ui.notify(e instanceof ApiError && e.status === 401 ? t("usage.notSignedIn") : t("usage.unavailable"), "warning");
      }
    },
  });

  ext.registerCommand("language", {
    description: t("language.commandDescription"),
    getArgumentCompletions: (prefix: string) => {
      const items = LANGUAGES.filter((l) => l.toLowerCase().startsWith(prefix.toLowerCase())).map((l) => ({ value: l, label: `${l} ${LANGUAGE_NAMES[l]}` }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      let next = matchLanguage(args.trim());
      if (!next) {
        const options = LANGUAGES.map((l) => `${l}: ${LANGUAGE_NAMES[l]}`);
        const choice = await ctx.ui.select(t("language.choose"), options);
        next = matchLanguage(choice?.split(":")[0]);
      }
      if (!next) return;
      writeSettings({ language: next });
      setLanguage(next);
      ctx.ui.notify(t("language.changed", { language: LANGUAGE_NAMES[next] }), "info");
    },
  });

  ext.registerCommand("help", {
    description: t("help.commandDescription"),
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        [
          t("help.title"),
          "/login, /logout  – " + t("help.login"),
          "/model  – " + t("help.model"),
          "/usage  – " + t("help.usage"),
          "/permissions  – " + t("help.permissions"),
          "/plan  – " + t("help.plan"),
          "/subagent  – " + t("help.subagent"),
          "/memory  – " + t("help.memory"),
          "/branch  – " + t("help.branch"),
          "/new, /resume, /compact  – " + t("help.session"),
          "/language  – " + t("help.language"),
        ].join("\n"),
        "info",
      );
    },
  });

  // What the model should know about its surroundings, and which language to answer in.
  ext.on("before_agent_start", async (event) => {
    const lang = currentLanguage();
    const os = osLine(process.platform, process.platform === "win32" ? bashAvailable() : true, ext.getActiveTools());
    return {
      systemPrompt: `${event.systemPrompt}\n\n${os}\n\nThis agent is called Tipcode. If asked what you are, say you are Tipcode, a coding agent. The user's interface language is ${LANGUAGE_NAMES[lang]}; write replies in that language unless the user writes in another one. Keep code, commands and file paths exactly as they are.`,
    };
  });

  // `!command` in a window or terminal: on Windows without bash, run it in PowerShell instead of failing.
  ext.on("user_bash", () => {
    if (process.platform === "win32" && !bashAvailable()) return { operations: createLocalPowerShellOperations() };
    return undefined;
  });

  // Free models run on shared capacity with providers that may log requests; say so once.
  ext.on("model_select", async (event, ctx) => {
    const model = event.model as { cost?: { input?: number; output?: number } } | undefined;
    if (!ctx.hasUI || !model?.cost || model.cost.input !== 0 || model.cost.output !== 0) return;
    const s = readSettings();
    if (s.freeNoticeSeen) return;
    writeSettings({ freeNoticeSeen: true });
    ctx.ui.notify(t("notice.free"), "warning");
  });
}
