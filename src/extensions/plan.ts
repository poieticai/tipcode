import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { t } from "../i18n/index.ts";
import { BROWSER_ACTING_TOOLS } from "../policy.ts";
import { isReadOnlyCommand } from "../safe-bash.ts";
import { isReadOnlyPowerShell } from "../safe-powershell.ts";

const WRITE_TOOLS = new Set(["edit", "write"]);

/** Read-only exploration first, then the person decides whether to implement. */
export default function plan(ext: ExtensionAPI): void {
  let enabled = false;
  let toolsBefore: string[] | undefined;
  /** True once the agent has answered while plan mode was on, so there is something to approve. */
  let hasPlan = false;

  ext.registerFlag("plan", { description: "Start in plan mode (read-only)", type: "boolean", default: false });

  function show(ctx: ExtensionContext): void {
    ctx.ui.setStatus("tipcode-plan", enabled ? t("plan.status") : undefined);
  }

  function turnOn(ctx: ExtensionContext): void {
    enabled = true;
    hasPlan = false;
    toolsBefore = ext.getActiveTools();
    ext.setActiveTools(toolsBefore.filter((n) => !WRITE_TOOLS.has(n)));
    show(ctx);
  }

  function turnOff(ctx: ExtensionContext): void {
    enabled = false;
    hasPlan = false;
    if (toolsBefore) ext.setActiveTools(toolsBefore);
    toolsBefore = undefined;
    show(ctx);
  }

  ext.registerCommand("plan", {
    description: t("plan.commandDescription"),
    handler: async (_args, ctx) => {
      if (enabled) {
        turnOff(ctx);
        ctx.ui.notify(t("plan.off"), "info");
      } else {
        turnOn(ctx);
        ctx.ui.notify(t("plan.on"), "info");
      }
    },
  });

  ext.on("session_start", (_event, ctx) => {
    if (ext.getFlag("plan") === true) turnOn(ctx);
  });

  ext.on("before_agent_start", async (event) => {
    if (!enabled) return undefined;
    return {
      systemPrompt: `${event.systemPrompt}\n\nPLAN MODE IS ON. You may only read, search and run read-only commands. Do not modify files or run commands that change anything. Explore the code, then reply with a short numbered plan: what you will change, in which files, and how you will check it. Do not start implementing until the user approves.`,
    };
  });

  ext.on("tool_call", async (event) => {
    if (!enabled) return undefined;
    if (WRITE_TOOLS.has(event.toolName)) return { block: true, reason: "Plan mode is on: editing is disabled until the user approves the plan." };
    if (event.toolName === "browser_open" || BROWSER_ACTING_TOOLS.has(event.toolName)) return { block: true, reason: "Plan mode is on: acting on pages is disabled until the user approves the plan. Reading the open page (browser_snapshot, browser_screenshot, browser_console) is allowed." };
    if (event.toolName === "bash") {
      const command = String((event.input as { command?: unknown }).command ?? "");
      if (!isReadOnlyCommand(command)) return { block: true, reason: "Plan mode is on: only read-only commands are allowed until the user approves the plan." };
    }
    if (event.toolName === "powershell") {
      const command = String((event.input as { command?: unknown }).command ?? "");
      if (!isReadOnlyPowerShell(command)) return { block: true, reason: "Plan mode is on: only read-only commands are allowed until the user approves the plan." };
    }
    return undefined;
  });

  ext.on("agent_end", () => {
    if (enabled) hasPlan = true;
  });

  ext.on("agent_settled", async (_event, ctx) => {
    if (!enabled || !hasPlan || !ctx.hasUI) return;
    hasPlan = false;
    const implement = t("plan.implement");
    const keep = t("plan.keep");
    const choice = await ctx.ui.select(t("plan.question"), [implement, keep]);
    if (choice === implement) {
      turnOff(ctx);
      ext.sendUserMessage("The plan is approved. Implement it now.");
    }
  });
}
