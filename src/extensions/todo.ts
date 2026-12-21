import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { t } from "../i18n/index.ts";

/**
 * `todowrite` / `todoread`: the agent keeps a task list for multi-step work. The list is held in memory,
 * saved to the session as a `tipcode-todos` custom entry (so reopened sessions show the last list) and
 * published to the interface: a widget above the editor in the terminal, a `tipcode-todos` status in
 * RPC mode for the desktop window's checklist.
 */

export const TODO_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];
export const TODO_PRIORITIES = ["high", "medium", "low"] as const;
export type TodoPriority = (typeof TODO_PRIORITIES)[number];

export interface TodoItem {
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
}

export const TODO_STATUS_KEY = "tipcode-todos";
export const TODO_ENTRY_TYPE = "tipcode-todos";
export const MAX_TODOS = 100;
const CONTENT_CHARS = 500;
const WIDGET_ROWS = 12;

const MARK: Record<TodoStatus, string> = {
  completed: "[x]",
  in_progress: "[~]",
  pending: "[ ]",
  cancelled: "[-]",
};

function isStatus(v: unknown): v is TodoStatus {
  return TODO_STATUSES.includes(v as TodoStatus);
}

function isPriority(v: unknown): v is TodoPriority {
  return TODO_PRIORITIES.includes(v as TodoPriority);
}

/** Validates the model's list; throws a message it can act on. */
export function normalizeTodos(input: unknown): TodoItem[] {
  if (!Array.isArray(input)) throw new Error("todos must be a list.");
  if (input.length > MAX_TODOS) throw new Error(`Keep at most ${MAX_TODOS} todos in the list.`);
  return input.map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const content = typeof r.content === "string" ? r.content.replace(/\s+/g, " ").trim() : "";
    if (!content) throw new Error(`Todo ${i + 1} has no content.`);
    if (!isStatus(r.status)) throw new Error(`Todo ${i + 1} has an unknown status; use pending, in_progress, completed or cancelled.`);
    if (!isPriority(r.priority)) throw new Error(`Todo ${i + 1} has an unknown priority; use high, medium or low.`);
    return { content: content.slice(0, CONTENT_CHARS), status: r.status, priority: r.priority };
  });
}

/** Reads a list back from saved session data or a status; anything malformed is dropped. */
export function parseTodos(input: unknown): TodoItem[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: TodoItem[] = [];
  for (const raw of input.slice(0, MAX_TODOS)) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const content = typeof r.content === "string" ? r.content.replace(/\s+/g, " ").trim().slice(0, CONTENT_CHARS) : "";
    if (!content) continue;
    out.push({ content, status: isStatus(r.status) ? r.status : "pending", priority: isPriority(r.priority) ? r.priority : "medium" });
  }
  return out;
}

export function formatTodos(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return "The todo list is empty.";
  const done = todos.filter((x) => x.status === "completed").length;
  const lines = [`Todos (${done}/${todos.length} done):`];
  for (const x of todos) lines.push(`- ${MARK[x.status]} (${x.priority}) ${x.content}`);
  return lines.join("\n");
}

export function widgetLines(todos: readonly TodoItem[], title: string): string[] | undefined {
  if (todos.length === 0) return undefined;
  const shown = todos.slice(0, WIDGET_ROWS).map((x) => `${MARK[x.status]} ${x.content}`);
  if (todos.length > WIDGET_ROWS) shown.push(`… +${todos.length - WIDGET_ROWS} more`);
  return [title, ...shown];
}

/** The last list saved in the session, if any (older ones are replaced by the next todo write). */
export function todosFromEntries(entries: readonly unknown[]): TodoItem[] {
  let last: TodoItem[] = [];
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    const entry = e as { type?: unknown; customType?: unknown; data?: unknown };
    if (entry.type !== "custom" || entry.customType !== TODO_ENTRY_TYPE) continue;
    const parsed = parseTodos((entry.data as { todos?: unknown } | undefined)?.todos);
    if (parsed) last = parsed;
  }
  return last;
}

const statusSchema = Type.Union(
  [Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed"), Type.Literal("cancelled")],
  { description: "pending: not started; in_progress: being worked on right now; completed: finished; cancelled: no longer needed" },
);
const prioritySchema = Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")], {
  description: "high: must be done first; medium: normal; low: nice to have",
});

const writeSchema = Type.Object({
  todos: Type.Array(
    Type.Object({
      content: Type.String({ description: "What needs to be done, short and specific" }),
      status: statusSchema,
      priority: prioritySchema,
    }),
    { maxItems: MAX_TODOS, description: "The complete task list, in order; it replaces the previous list" },
  ),
});

export default function todo(ext: ExtensionAPI): void {
  let todos: TodoItem[] = [];

  function publish(ctx: ExtensionContext): void {
    if (ctx.mode === "rpc") {
      ctx.ui.setStatus(TODO_STATUS_KEY, todos.length > 0 ? JSON.stringify({ todos }) : undefined);
    } else if (ctx.mode === "tui") {
      const done = todos.filter((x) => x.status === "completed").length;
      ctx.ui.setWidget(TODO_STATUS_KEY, widgetLines(todos, t("todo.widgetTitle", { done, total: todos.length })));
    }
  }

  ext.on("session_start", (_event, ctx) => {
    todos = todosFromEntries(ctx.sessionManager.getEntries());
    publish(ctx);
  });

  const write: ToolDefinition<typeof writeSchema, { todos: TodoItem[] }> = {
    name: "todowrite",
    label: "Todo list",
    description:
      "Replace the task list shown to the user. Use it to plan and track multi-step work: what you will do, in what order, and how far along you are. " +
      "Send the complete list every time; each item has content, status (pending, in_progress, completed, cancelled) and priority (high, medium, low). " +
      "Mark a task in_progress while working on it and completed as soon as it is done.",
    promptSnippet: "Write or update the task list for multi-step work",
    promptGuidelines: [
      "Use todowrite for multi-step tasks: start by writing a short task list, keep it updated as you work, and mark each task completed as soon as it is done.",
      "Keep at most one task in_progress at a time and send the complete list on every todowrite call.",
      "Do not use todowrite for single-step tasks or trivial questions.",
    ],
    parameters: writeSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      todos = normalizeTodos(params.todos);
      try {
        ext.appendEntry(TODO_ENTRY_TYPE, { todos });
      } catch {
        // No session file to save to (for example a one-shot run): the list still works for this run.
      }
      publish(ctx);
      return { content: [{ type: "text", text: formatTodos(todos) }], details: { todos } };
    },
  };

  const readSchema = Type.Object({});
  const read: ToolDefinition<typeof readSchema, { todos: TodoItem[] }> = {
    name: "todoread",
    label: "Read todo list",
    description: "Read the current task list (content, status and priority of every item).",
    parameters: readSchema,
    async execute() {
      return { content: [{ type: "text", text: formatTodos(todos) }], details: { todos } };
    },
  };

  ext.registerTool(write);
  ext.registerTool(read);
}
