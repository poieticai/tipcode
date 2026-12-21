import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { t, type Key } from "../i18n/index.ts";
import { decide, type Verdict } from "../policy.ts";
import { PERMISSION_MODES, readSettings, writeSettings, type PermissionMode } from "../settings.ts";

const MODE_LABEL: Record<PermissionMode, Key> = {
  ask: "permissions.modeAsk",
  "accept-edits": "permissions.modeEdits",
  auto: "permissions.modeAuto",
};

const WHY_TITLE: Record<Extract<Verdict, { kind: "ask" }>["why"], Key> = {
  edit: "permissions.askEdit",
  command: "permissions.askCommand",
  dangerous: "permissions.askDangerous",
  protected: "permissions.askProtected",
  outside: "permissions.askOutside",
  tool: "permissions.askTool",
};

function describeCall(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "bash" || toolName === "powershell") return String(input.command ?? "");
  // Only for the file tools does the path say it all; any other tool (an MCP server's, say) shows every argument.
  if (FILE_TOOLS.has(toolName) && typeof input.path === "string") return `${toolName} ${input.path}`;
  return `${toolName} ${JSON.stringify(input)}`;
}

const FILE_TOOLS = new Set(["read", "image", "grep", "find", "ls", "edit", "write"]);
/** The terminal's question has no scrolling, so a long call is cut there, visibly. The desktop window gets all of it. */
const TITLE_CHARS = 600;

function forTitle(toolName: string, call: string): string {
  if (toolName === "bash" || toolName === "powershell" || call.length <= TITLE_CHARS) return call;
  return `${call.slice(0, TITLE_CHARS)}… (+${call.length - TITLE_CHARS})`;
}

/** What the desktop window needs to draw a question inside the step of its tool call (see `tipcode-permission`). */
export interface PermissionQuestion {
  toolCallId: string;
  tool: string;
  why: string;
  call: string;
  /** Set when another tool (codemode) made the call; the window draws the question inside that tool's step. */
  parentToolCallId?: string;
  choices: { once: string; session?: string; deny: string };
}

function parseMode(v: unknown): PermissionMode | undefined {
  return PERMISSION_MODES.includes(v as PermissionMode) ? (v as PermissionMode) : undefined;
}

/** The mode in force right now, for extensions that start work on the agent's behalf (subagents). */
let activeMode: PermissionMode = "ask";
export function currentPermissionMode(): PermissionMode {
  return activeMode;
}

export default function permissions(ext: ExtensionAPI): void {
  ext.registerFlag("permission-mode", {
    description: "ask | accept-edits | auto: how much the agent may do without asking",
    type: "string",
  });

  let mode: PermissionMode = readSettings().permissionMode ?? "ask";
  activeMode = mode;
  const sessionAllowed = new Set<string>();

  function show(ctx: ExtensionContext): void {
    ctx.ui.setStatus("tipcode-permissions", t(MODE_LABEL[mode]));
  }

  function setMode(next: PermissionMode, ctx: ExtensionContext, persist: boolean): void {
    mode = next;
    activeMode = next;
    if (persist) writeSettings({ permissionMode: next });
    show(ctx);
  }

  ext.on("session_start", (_event, ctx) => {
    const fromFlag = parseMode(ext.getFlag("permission-mode"));
    if (fromFlag) mode = fromFlag;
    activeMode = mode;
    show(ctx);
  });

  ext.registerCommand("permissions", {
    description: t("permissions.commandDescription"),
    getArgumentCompletions: (prefix: string) => {
      const items = PERMISSION_MODES.filter((m) => m.startsWith(prefix)).map((m) => ({ value: m, label: m }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      let next = parseMode(args.trim());
      if (!next) {
        const options = PERMISSION_MODES.map((m) => `${m}: ${t(MODE_LABEL[m])}`);
        const choice = await ctx.ui.select(t("permissions.chooseTitle", { mode: t(MODE_LABEL[mode]) }), options);
        next = parseMode(choice?.split(":")[0]);
      }
      if (!next) return;
      setMode(next, ctx, true);
      ctx.ui.notify(t("permissions.changed", { mode: t(MODE_LABEL[next]) }), "info");
    },
  });

  ext.on("tool_call", async (event, ctx) => {
    const input = event.input as Record<string, unknown>;
    const verdict = decide(event.toolName, input, { mode, cwd: ctx.cwd });
    if (verdict.kind === "allow") return undefined;

    const call = describeCall(event.toolName, input);
    if (sessionAllowed.has(`${event.toolName}:${call}`) && verdict.why !== "dangerous" && verdict.why !== "protected") return undefined;

    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `Not allowed: "${event.toolName}" needs the user's confirmation and this run is not interactive. Do not retry it. The user can allow it by starting Tipcode with --permission-mode accept-edits or --permission-mode auto.`,
      };
    }

    const allowOnce = t("permissions.allowOnce");
    const allowSession = t("permissions.allowSession");
    const deny = t("permissions.deny");
    const canRemember = verdict.why !== "dangerous" && verdict.why !== "protected";
    const title = `${t(WHY_TITLE[verdict.why])}\n\n  ${forTitle(event.toolName, call)}`;
    const options = canRemember ? [allowOnce, allowSession, deny] : [allowOnce, deny];
    // The engine's RPC question carries only a title and the options. In RPC mode the window also gets the tool call it belongs to,
    // as a status sent right before the question (and cleared after it), so the two records cannot mix with another question.
    const rpc = ctx.mode === "rpc";
    if (rpc) {
      const meta: PermissionQuestion = {
        toolCallId: event.toolCallId,
        tool: event.toolName,
        why: verdict.why,
        call,
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
        choices: { once: allowOnce, ...(canRemember ? { session: allowSession } : {}), deny },
      };
      ctx.ui.setStatus("tipcode-permission", JSON.stringify(meta));
    }
    let choice: string | undefined;
    try {
      // Stopping the run also withdraws the question; without the signal the run would wait for an answer forever.
      choice = await ctx.ui.select(title, options, { signal: ctx.signal });
    } finally {
      if (rpc) ctx.ui.setStatus("tipcode-permission", undefined);
    }

    if (choice === allowOnce) return undefined;
    if (choice === allowSession) {
      if (event.toolName === "edit" || event.toolName === "write") {
        if (mode === "ask" && verdict.why === "edit") setMode("accept-edits", ctx, false);
        else sessionAllowed.add(`${event.toolName}:${call}`);
      } else {
        sessionAllowed.add(`${event.toolName}:${call}`);
      }
      return undefined;
    }
    return { block: true, reason: "The user declined this action. Do not retry it; ask the user how they want to proceed, or take a different approach." };
  });
}
