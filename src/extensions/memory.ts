import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { agentDir } from "../config.ts";
import { t } from "../i18n/index.ts";
import { MAX_ENTRIES, MAX_TEXT, MEMORY_KINDS, addEntry, canLearn, countTurn, loadPromptInput, memoryPrompt, memorySettings, removeEntry, touchWorkspace, updateEntry, workspaceRoot, type MemoryError, type MemoryScope } from "../memory.ts";
import { memoryCommand } from "../memory-command.ts";
import { SUBAGENT_ENV } from "./subagent.ts";

/**
 * Persistent memory for the agent (storage and rules are in ../memory.ts).
 *
 * - Every run starts with the saved notes in the system prompt: the person's global notes, the notes of this
 *   workspace and a one-line overview of the workspaces used before.
 * - The `memory` tool is how the agent saves, corrects and forgets notes. It is only offered while "learn" is on.
 * - When a run that did real work ends without a note being saved, the agent gets one more short turn to review
 *   what it learned (`agent_before_settle`); that is the "learn at the end of a task" step.
 * - Subagents neither read nor write memory: they run with `TIPCODE_SUBAGENT=1`.
 */

export const REVIEW_CUSTOM_TYPE = "tipcode-memory-review";
/** A run needs at least this many tool calls before it is reviewed; small chats are not worth another request. */
export const REVIEW_MIN_TOOL_CALLS = 3;

const REVIEW_PROMPT =
  "Automatic end-of-task review (not a message from the user). You just finished some work. If you learned something that will still matter in a later session, " +
  "save it now with the memory tool: how this user likes to work (scope global), or a convention, command, decision or gotcha of this project (scope workspace). " +
  "A few short notes at most; update or forget an existing note instead of adding a copy; never save secrets or one-off details. " +
  "If there is nothing worth keeping, reply with exactly: Nothing to save.";

const schema = Type.Object({
  action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("forget")], { description: "add a note, update one by id, or forget one by id" }),
  scope: Type.Optional(Type.Union([Type.Literal("workspace"), Type.Literal("global")], { description: "workspace (default): this project. global: the user across all projects." })),
  text: Type.Optional(Type.String({ description: `The note, one short fact in plain words (at most ${MAX_TEXT} characters). Needed for add and update.` })),
  kind: Type.Optional(
    Type.Union(
      MEMORY_KINDS.filter((k) => k !== "note").map((k) => Type.Literal(k)),
      { description: "preference (how the user works), convention (project rule or style), workflow (commands, steps), lesson (a gotcha and its fix), fact, overview (one line about what this project is; workspace only)" },
    ),
  ),
  id: Type.Optional(Type.String({ description: "The note's id, shown in brackets in the notes. Needed for update and forget." })),
});

export interface MemoryDetails {
  action: "add" | "update" | "forget";
  scope: MemoryScope;
  id?: string;
}

const ERROR_TEXT: Record<MemoryError, string> = {
  disabled: "Memory is switched off for this scope.",
  empty: "The note is empty.",
  too_long: `The note is too long: keep it under ${MAX_TEXT} characters.`,
  secret: "That looks like a key, token or password. Notes must never hold secrets, so nothing was saved.",
  full: `This memory is full (${MAX_ENTRIES} notes). Forget or update a note first.`,
  not_found: "There is no note with that id in this scope.",
  bad_input: "The call is missing something.",
  unreadable: "The memory file could not be read.",
};

export default function memory(ext: ExtensionAPI): void {
  if (process.env[SUBAGENT_ENV]) return;

  // Per run: how much work was done and whether the agent already saved something by itself.
  let toolCalls = 0;
  let saved = false;
  let reviewed = false;

  const tool: ToolDefinition<typeof schema, MemoryDetails> = {
    name: "memory",
    label: "Memory",
    description:
      "Save, correct or forget a note that Tipcode keeps between sessions. Notes are short facts about the user's way of working (scope global) or about this project (scope workspace). " +
      "Existing notes are listed in the system prompt with their ids.",
    promptSnippet: "Save or forget a note that is kept between sessions",
    parameters: schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const settings = memorySettings();
      const scope: MemoryScope = params.scope === "global" ? "global" : "workspace";
      if (!canLearn(settings) || !settings[scope]) throw new Error(ERROR_TEXT.disabled);
      const at = { scope, root: workspaceRoot(ctx.cwd), dir: agentDir() };
      if (params.kind === "overview" && scope !== "workspace") throw new Error("An overview belongs to a workspace.");

      if (params.action === "forget") {
        if (!params.id) throw new Error(ERROR_TEXT.bad_input);
        const r = removeEntry(at, params.id);
        if (!r.ok) throw new Error(ERROR_TEXT[r.error]);
        return { content: [{ type: "text", text: `Forgot ${params.id}.` }], details: { action: "forget", scope, id: params.id } };
      }
      if (params.text === undefined) throw new Error(ERROR_TEXT.bad_input);
      const r = params.action === "update" ? updateEntry(at, params.id ?? "", { text: params.text, kind: params.kind, source: "agent" }) : addEntry(at, { text: params.text, kind: params.kind, source: "agent" });
      if (!r.ok) throw new Error(ERROR_TEXT[r.error]);
      const id = r.entry?.id;
      const verb = r.status === "duplicate" ? "That note already existed" : r.status === "updated" ? "Updated" : "Saved";
      return { content: [{ type: "text", text: `${verb} (${scope} memory, id ${id}).` }], details: { action: params.action, scope, ...(id ? { id } : {}) } };
    },
  };
  ext.registerTool(tool);

  ext.registerCommand("memory", {
    description: t("memory.commandDescription"),
    handler: async (args, ctx) => {
      const out = memoryCommand(args, { cwd: ctx.cwd });
      ctx.ui.notify(out.message, out.ok ? "info" : "warning");
    },
  });

  ext.on("session_start", (_event, ctx) => {
    const s = memorySettings();
    if (s.enabled && (s.global || s.workspace)) touchWorkspace(workspaceRoot(ctx.cwd));
  });

  ext.on("before_agent_start", (event, ctx) => {
    if (event.messageType === "user") {
      toolCalls = 0;
      saved = false;
      reviewed = false;
    }
    const input = loadPromptInput(ctx.cwd);
    // The tool is only offered while learning is on, and a switch flipped in the settings applies to the next run.
    const active = ext.getActiveTools();
    const wantTool = canLearn(input.settings);
    if (wantTool && !active.includes("memory")) ext.setActiveTools([...active, "memory"]);
    if (!wantTool && active.includes("memory")) ext.setActiveTools(active.filter((n) => n !== "memory"));
    const block = memoryPrompt(input);
    return block ? { systemPrompt: `${event.systemPrompt}\n\n${block}` } : undefined;
  });

  ext.on("tool_call", (event) => {
    if (event.toolName === "memory") saved = true;
    else toolCalls += 1;
  });

  // The end-of-task step: after real work and no note saved, one more short turn to decide what was worth keeping.
  ext.on("agent_before_settle", (event) => {
    if (reviewed || saved || event.outcome !== "completed" || toolCalls < REVIEW_MIN_TOOL_CALLS) return undefined;
    if (!canLearn(memorySettings())) return undefined;
    reviewed = true;
    return {
      entries: [...event.entries, { type: "custom_message", customType: REVIEW_CUSTOM_TYPE, content: REVIEW_PROMPT, display: false }],
      continue: true,
    };
  });

  ext.on("agent_settled", (event, ctx) => {
    const s = memorySettings();
    if (!event.aborted && s.enabled && (s.global || s.workspace)) countTurn(workspaceRoot(ctx.cwd));
  });
}
