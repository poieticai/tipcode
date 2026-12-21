import { spawn } from "node:child_process";

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { t } from "../i18n/index.ts";
import { currentPermissionMode } from "./permissions.ts";

/**
 * The `subagent` tool: the model hands a self-contained task to a fresh Tipcode process with its own
 * context window and gets back only the final answer. The child is this same program in JSON mode, so it
 * signs in with the same key, bills the same account and obeys the same permission rules.
 *
 * - `explore` can only read (read, grep, find, ls), so it is safe in every permission mode.
 * - `general` has the normal tools, but runs with the parent's permission mode and cannot ask questions, so
 *   in "ask" mode every edit or command that would need a confirmation is refused.
 * - A subagent cannot start subagents: the child gets `TIPCODE_SUBAGENT=1` and does not register the tool.
 */

export type SubagentKind = "explore" | "general";
export const SUBAGENT_KINDS: readonly SubagentKind[] = ["explore", "general"];

/** The child must not look like the desktop app: it has no window to open pages in. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, [SUBAGENT_ENV]: "1" };
  delete env.TIPCODE_DESKTOP;
  return env;
}

/** Set in the child's environment; the tool is not registered there. */
export const SUBAGENT_ENV = "TIPCODE_SUBAGENT";
export const MAX_CONCURRENT = 4;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const PROGRESS_LINES = 12;
const TASK_CHARS = 20_000;

const READ_ONLY_TOOLS = "read,grep,find,ls";

const PROMPTS: Record<SubagentKind, string> = {
  explore:
    "You are a subagent doing research for another agent. You can only read the project (read, grep, find, ls). Investigate the task, then reply with a compact, factual report: what you found, with file paths and line numbers, and nothing else. The reader has not seen the files you looked at and cannot ask you follow-up questions.",
  general:
    "You are a subagent working on one task handed over by another agent. Do the task completely, then reply with a short report of what you did and what you found, naming the files you changed. The reader has not seen your work and cannot ask you follow-up questions.",
};

export function parseKind(value: unknown): SubagentKind | undefined {
  return SUBAGENT_KINDS.includes(value as SubagentKind) ? (value as SubagentKind) : undefined;
}

/** `/subagent [explore|general] <task>`: the first word picks the kind when it is one. */
export function parseSubagentArgs(args: string): { kind: SubagentKind; task: string } {
  const trimmed = args.trim();
  const [first = "", ...rest] = trimmed.split(/\s+/);
  const kind = parseKind(first.toLowerCase());
  return kind ? { kind, task: rest.join(" ").trim() } : { kind: "explore", task: trimmed };
}

export interface SubagentLaunch {
  kind: SubagentKind;
  task: string;
  permissionMode: string;
  /** `provider/id` of the parent's model, so the child answers with the model the person picked. */
  model?: string;
}

export function subagentArgs(l: SubagentLaunch): string[] {
  const args = ["--mode", "json", "-p", "--no-session", "--permission-mode", l.kind === "explore" ? "ask" : l.permissionMode];
  if (l.model) args.push("--model", l.model);
  if (l.kind === "explore") args.push("--tools", READ_ONLY_TOOLS);
  args.push("--append-system-prompt", PROMPTS[l.kind]);
  args.push(`Task: ${l.task.slice(0, TASK_CHARS)}`);
  return args;
}

interface Block {
  type?: string;
  text?: string;
}

interface Message {
  role?: string;
  content?: Block[] | string;
  stopReason?: string;
  errorMessage?: string;
}

/** What the child has done so far, built from its JSON event lines. */
export interface RunState {
  steps: string[];
  finalText: string;
  stopReason?: string;
  errorMessage?: string;
  turns: number;
}

export function newRunState(): RunState {
  return { steps: [], finalText: "", turns: 0 };
}

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function describeStep(name: string, args: Record<string, unknown>): string {
  const target = typeof args.command === "string" ? args.command : typeof args.pattern === "string" ? args.pattern : typeof args.path === "string" ? args.path : "";
  return oneLine(target ? `${name} ${target}` : name, 120);
}

/** Folds one JSON line from the child into `state`. Lines that are not events are ignored. */
export function applyLine(state: RunState, line: string): boolean {
  if (!line.trim()) return false;
  let event: { type?: string; toolName?: string; args?: Record<string, unknown>; message?: Message };
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }
  if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
    state.steps.push(describeStep(event.toolName, event.args ?? {}));
    return true;
  }
  if (event.type === "message_end" && event.message?.role === "assistant") {
    state.turns += 1;
    state.stopReason = event.message.stopReason;
    state.errorMessage = event.message.errorMessage;
    const text = textOf(event.message.content);
    // The last assistant message with text is the answer; a later tool-only turn does not erase it.
    if (text) state.finalText = text;
    return true;
  }
  return false;
}

export function progressText(state: RunState): string {
  const shown = state.steps.slice(-PROGRESS_LINES);
  const omitted = state.steps.length - shown.length;
  return [...(omitted > 0 ? [`… ${omitted} earlier steps`] : []), ...shown].join("\n");
}

export interface SubagentDetails {
  kind: SubagentKind;
  description: string;
  status: "running" | "done" | "failed" | "aborted";
  steps: number;
  turns: number;
}

const schema = Type.Object({
  task: Type.String({ description: "A complete, self-contained description of the task. The subagent sees nothing of this conversation, so include file paths, constraints and the form the answer should take." }),
  description: Type.Optional(Type.String({ description: "Three to six words naming the task, shown to the user" })),
  type: Type.Optional(Type.Union([Type.Literal("explore"), Type.Literal("general")], { description: "explore (default): read-only research. general: can also edit files and run commands, within the current permission mode." })),
});

export default function subagent(ext: ExtensionAPI): void {
  // A subagent does not start subagents.
  if (process.env[SUBAGENT_ENV]) return;

  let running = 0;
  let uiCtx: ExtensionContext | undefined;

  function refreshStatus(ctx?: ExtensionContext): void {
    if (ctx) uiCtx = ctx;
    uiCtx?.ui.setStatus("tipcode-subagent", running > 0 ? t("subagent.running", { count: running }) : undefined);
  }

  function run(launch: SubagentLaunch, cwd: string, signal: AbortSignal | undefined, onState: (s: RunState) => void): Promise<{ state: RunState; code: number | null; stderr: string; aborted: boolean }> {
    const state = newRunState();
    return new Promise((resolve) => {
      let stderr = "";
      let buffer = "";
      let aborted = false;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const child = spawn(process.execPath, [process.argv[1] ?? "", ...subagentArgs(launch)], {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv(),
      });

      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener("abort", stop);
        if (buffer.trim() && applyLine(state, buffer)) onState(state);
        resolve({ state, code, stderr, aborted });
      };
      const stop = (): void => {
        if (settled || child.exitCode !== null) return;
        aborted = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      };
      const limit = setTimeout(stop, DEFAULT_TIMEOUT_MS);

      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });

      child.stdout.on("data", (data: Buffer) => {
        const lines = data.toString("utf8").split("\n");
        lines[0] = buffer + lines[0];
        buffer = lines.pop() ?? "";
        let changed = false;
        for (const line of lines) changed = applyLine(state, line) || changed;
        if (changed) onState(state);
      });
      child.stderr.on("data", (data: Buffer) => {
        stderr = (stderr + data.toString("utf8")).slice(-4000);
      });
      child.on("error", (e) => {
        stderr += e.message;
        finish(null);
      });
      child.on("close", (code) => finish(code));
    });
  }

  const tool: ToolDefinition<typeof schema, SubagentDetails> = {
    name: "subagent",
    label: "Subagent",
    description:
      "Hand a self-contained task to a subagent: a separate Tipcode run with its own empty context that returns only its final report. " +
      "Use it for research that would read many files (type explore, read-only) or for an independent piece of work (type general). " +
      "Several subagents can be started in one turn and run at the same time. The subagent cannot see this conversation, so the task must say everything it needs.",
    promptSnippet: "Delegate a self-contained task to a subagent with its own context",
    promptGuidelines: [
      "Use subagent for broad searches or investigations that would fill your context with file contents; you only need its report.",
      "Write the subagent task as if briefing a colleague who has not seen this conversation.",
    ],
    parameters: schema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const task = params.task.trim();
      if (!task) throw new Error("The task cannot be empty");
      if (running >= MAX_CONCURRENT) throw new Error(`Too many subagents are running (${MAX_CONCURRENT}). Wait for one to finish and try again.`);
      const kind = parseKind(params.type) ?? "explore";
      const description = oneLine(params.description?.trim() || task, 60);
      const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const launch: SubagentLaunch = { kind, task, permissionMode: currentPermissionMode(), ...(model ? { model } : {}) };

      const details = (status: SubagentDetails["status"], s: RunState): SubagentDetails => ({ kind, description, status, steps: s.steps.length, turns: s.turns });
      const send = (s: RunState): void => {
        onUpdate?.({ content: [{ type: "text", text: progressText(s) || "…" }], details: details("running", s) });
      };

      running += 1;
      refreshStatus(ctx);
      try {
        const out = await run(launch, ctx.cwd, signal, send);
        const { state } = out;
        if (out.aborted) throw new Error("The subagent was stopped");
        if (state.stopReason === "error" || (out.code !== 0 && !state.finalText)) {
          throw new Error(state.errorMessage || out.stderr.trim() || `The subagent exited with code ${out.code ?? "?"}`);
        }
        const answer = state.finalText || "(the subagent finished without a written report)";
        const cut = truncateHead(answer, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
        return {
          content: [{ type: "text", text: cut.truncated ? `${cut.content}\n\n[Report truncated]` : cut.content }],
          details: details("done", state),
        };
      } finally {
        running -= 1;
        refreshStatus();
      }
    },
  };
  ext.registerTool(tool);

  ext.on("session_start", (_event, ctx) => {
    uiCtx = ctx;
    refreshStatus();
  });

  ext.registerCommand("subagent", {
    description: t("subagent.commandDescription"),
    getArgumentCompletions: (prefix: string) => {
      const items = SUBAGENT_KINDS.filter((k) => k.startsWith(prefix.toLowerCase())).map((k) => ({ value: k, label: k }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const { kind, task } = parseSubagentArgs(args);
      if (!task) {
        ctx.ui.notify(t("subagent.usage"), "warning");
        return;
      }
      await ext.sendUserMessage(`Use the subagent tool (type "${kind}") for the following task, then summarize its report for me:\n\n${task}`);
    },
  });
}
