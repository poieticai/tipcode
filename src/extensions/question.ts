import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { t } from "../i18n/index.ts";

/**
 * The `question` tool: the agent asks the person one or more questions with concrete options, one
 * dialog at a time. On the terminal each question is a select (a checkbox loop when `multiple`); in
 * RPC mode the desktop window gets the structured question as a `tipcode-question` status right before
 * The engine's select, and answers with a JSON string so labels, multi-select and typed answers all come back.
 */

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionSpec {
  header: string;
  question: string;
  options: QuestionOption[];
  multiple: boolean;
  custom: boolean;
}

/** What the desktop window needs to draw a rich question card (`tipcode-question`). */
export interface QuestionMeta {
  toolCallId: string;
  /** 1-based position in this tool call. */
  index: number;
  total: number;
  header: string;
  question: string;
  options: QuestionOption[];
  multiple: boolean;
  custom: boolean;
}

export interface QuestionAnswer {
  selected: string[];
  custom?: string;
}

export const QUESTION_STATUS_KEY = "tipcode-question";
export const MAX_QUESTIONS = 8;
export const MAX_OPTIONS = 12;
const HEADER_CHARS = 120;
const QUESTION_CHARS = 2000;
const LABEL_CHARS = 200;
const DESCRIPTION_CHARS = 500;

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/** Checks the model's arguments and fills defaults; throws a message the model can act on. */
export function normalizeQuestions(input: unknown): QuestionSpec[] {
  const list = (input as { questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(list) || list.length === 0) throw new Error("Provide at least one question.");
  if (list.length > MAX_QUESTIONS) throw new Error(`Ask at most ${MAX_QUESTIONS} questions in one call.`);
  return list.map((raw, i) => {
    const q = (raw ?? {}) as Record<string, unknown>;
    const question = clean(q.question, QUESTION_CHARS);
    if (!question) throw new Error(`Question ${i + 1} has no text.`);
    const header = clean(q.header, HEADER_CHARS) || question.slice(0, 40);
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    if (rawOptions.length === 0) throw new Error(`Question ${i + 1} needs at least one option.`);
    if (rawOptions.length > MAX_OPTIONS) throw new Error(`Question ${i + 1} has more than ${MAX_OPTIONS} options.`);
    const seen = new Set<string>();
    const options: QuestionOption[] = rawOptions.map((ro, j) => {
      const o = (ro ?? {}) as Record<string, unknown>;
      const label = clean(o.label, LABEL_CHARS);
      if (!label) throw new Error(`Option ${j + 1} of question ${i + 1} has no label.`);
      if (seen.has(label)) throw new Error(`Question ${i + 1} lists "${label}" twice.`);
      seen.add(label);
      const description = clean(o.description, DESCRIPTION_CHARS);
      return { label, ...(description ? { description } : {}) };
    });
    return { header, question, options, multiple: q.multiple === true, custom: q.custom !== false };
  });
}

/** Reads the select's value back into labels and an optional typed answer. */
export function parseQuestionAnswer(value: string | undefined, spec: QuestionSpec): QuestionAnswer | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const labels = new Set(spec.options.map((o) => o.label));
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const p = parsed as Record<string, unknown>;
    const picked = Array.isArray(p.selected) ? p.selected.filter((s): s is string => typeof s === "string" && labels.has(s)) : [];
    const selected = [...new Set(spec.multiple ? picked : picked.slice(0, 1))];
    const custom = spec.custom && typeof p.custom === "string" ? p.custom.trim() : "";
    if (selected.length === 0 && !custom) return undefined;
    return { selected, ...(custom ? { custom } : {}) };
  }
  // A plain option label (a client that does not know the metadata) or a typed answer.
  if (labels.has(trimmed)) return { selected: [trimmed] };
  if (spec.custom) return { selected: [], custom: trimmed };
  return undefined;
}

export function answerText(a: QuestionAnswer): string {
  return [...a.selected, ...(a.custom ? [a.custom] : [])].join(", ");
}

export function formatAnswers(specs: readonly QuestionSpec[], answers: readonly QuestionAnswer[]): string {
  const lines = [specs.length === 1 ? "The user answered your question:" : "The user answered your questions:"];
  specs.forEach((spec, i) => {
    lines.push(`${i + 1}. ${spec.header}: ${spec.question}`);
    lines.push(`   Answer: ${answers[i] ? answerText(answers[i]!) : "(no answer)"}`);
  });
  return lines.join("\n");
}

function dialogTitle(spec: QuestionSpec, index: number, total: number): string {
  const head = total > 1 ? `${spec.header} (${index}/${total})` : spec.header;
  return `${head}\n\n${spec.question}`;
}

function describeOption(o: QuestionOption): string {
  return o.description ? `${o.label} — ${o.description}` : o.label;
}

const OTHER = "__custom__";
const DONE = "__done__";

async function askRpc(ctx: ExtensionContext, toolCallId: string, spec: QuestionSpec, index: number, total: number): Promise<QuestionAnswer | undefined> {
  const meta: QuestionMeta = {
    toolCallId,
    index,
    total,
    header: spec.header,
    question: spec.question,
    options: spec.options,
    multiple: spec.multiple,
    custom: spec.custom,
  };
  const options = spec.options.map((o) => o.label);
  // Synchronously before the select: the window attaches the metadata to this dialog only.
  ctx.ui.setStatus(QUESTION_STATUS_KEY, JSON.stringify(meta));
  let choice: string | undefined;
  try {
    choice = await ctx.ui.select(dialogTitle(spec, index, total), options, { signal: ctx.signal });
  } finally {
    ctx.ui.setStatus(QUESTION_STATUS_KEY, undefined);
  }
  return parseQuestionAnswer(choice, spec);
}

async function askTui(ctx: ExtensionContext, spec: QuestionSpec, index: number, total: number): Promise<QuestionAnswer | undefined> {
  const title = dialogTitle(spec, index, total);
  if (!spec.multiple) {
    const displays = spec.options.map(describeOption);
    const options = spec.custom ? [...displays, t("question.other")] : displays;
    const choice = await ctx.ui.select(title, options, { signal: ctx.signal });
    if (choice === undefined) return undefined;
    if (spec.custom && choice === t("question.other")) {
      const typed = await ctx.ui.input(`${spec.header}: ${t("question.customPrompt")}`, t("question.customPlaceholder"), { signal: ctx.signal });
      const text = typed?.trim();
      return text ? { selected: [], custom: text } : undefined;
    }
    const at = options.indexOf(choice);
    const option = spec.options[at];
    return option ? { selected: [option.label] } : undefined;
  }
  const picked = new Set<string>();
  const order = spec.options.map((o) => o.label);
  while (true) {
    const displays = spec.options.map((o) => `${picked.has(o.label) ? "[x]" : "[ ]"} ${describeOption(o)}`);
    const map = new Map<string, string>();
    const options: string[] = [];
    spec.options.forEach((o, i) => {
      map.set(displays[i]!, o.label);
      options.push(displays[i]!);
    });
    if (spec.custom) {
      map.set(t("question.other"), OTHER);
      options.push(t("question.other"));
    }
    if (picked.size > 0) {
      map.set(t("question.done"), DONE);
      options.push(t("question.done"));
    }
    const choice = await ctx.ui.select(`${title}\n\n${t("question.multiHint")}`, options, { signal: ctx.signal });
    if (choice === undefined) return undefined;
    const target = map.get(choice);
    if (target === DONE) return { selected: order.filter((l) => picked.has(l)) };
    if (target === OTHER) {
      const typed = await ctx.ui.input(`${spec.header}: ${t("question.customPrompt")}`, t("question.customPlaceholder"), { signal: ctx.signal });
      const text = typed?.trim();
      if (!text) continue;
      return { selected: order.filter((l) => picked.has(l)), custom: text };
    }
    if (target) {
      if (picked.has(target)) picked.delete(target);
      else picked.add(target);
    }
  }
}

const schema = Type.Object({
  questions: Type.Array(
    Type.Object({
      header: Type.String({ description: "Short heading for the question, 2-5 words" }),
      question: Type.String({ description: "The full question, clear and specific" }),
      options: Type.Array(
        Type.Object({
          label: Type.String({ description: "Short answer text shown on the option" }),
          description: Type.Optional(Type.String({ description: "One line explaining what this option means" })),
        }),
        { minItems: 1, maxItems: MAX_OPTIONS, description: "Concrete choices; put the recommended one first" },
      ),
      multiple: Type.Optional(Type.Boolean({ description: "True when the user may pick more than one option (default false)" })),
      custom: Type.Optional(Type.Boolean({ description: "Allow a typed answer not in the list (default true)" })),
    }),
    { minItems: 1, maxItems: MAX_QUESTIONS, description: "Questions to ask in order, one dialog at a time" },
  ),
});

export default function question(ext: ExtensionAPI): void {
  // Only one dialog is on screen at a time; parallel tool calls wait their turn.
  let lock: Promise<unknown> = Promise.resolve();

  const tool: ToolDefinition<typeof schema, unknown> = {
    name: "question",
    label: "Question",
    description:
      "Ask the user one or more questions with concrete options and wait for their answers. Questions are shown one at a time, in order. " +
      "Each question has a short header, the question text and a list of options with one-line descriptions. " +
      "The user picks one option, or several when `multiple` is true, or types their own answer when `custom` is true (the default). " +
      "Use this to get a decision, preference or missing detail you cannot find in the project; do not use it to ask permission to run a tool.",
    promptSnippet: "Ask the user questions with concrete options and wait for the answers",
    promptGuidelines: [
      "Use question when you need the user's decision, preference or a missing detail before continuing; do not guess.",
      "Ask every question you need in one question call; they are shown one at a time, in order.",
      "Give each question 2 to 5 short options with a one-line description, most likely first; set multiple true only when several options can apply together.",
      "Keep custom true (the default) when the user might want an answer that is not in the list.",
    ],
    parameters: schema,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        throw new Error("The question tool needs someone at the keyboard, and this run is not interactive. Ask your question in a normal reply instead.");
      }
      const specs = normalizeQuestions(params);
      const run = async (): Promise<{ content: { type: "text"; text: string }[]; details: { answers: Record<string, unknown>[] } }> => {
        const answers: QuestionAnswer[] = [];
        for (const [i, spec] of specs.entries()) {
          const answer = ctx.mode === "rpc" ? await askRpc(ctx, toolCallId, spec, i + 1, specs.length) : await askTui(ctx, spec, i + 1, specs.length);
          if (!answer) throw new Error("The user dismissed the question without answering. Do not ask it again unless it is essential.");
          answers.push(answer);
        }
        return {
          content: [{ type: "text", text: formatAnswers(specs, answers) }],
          details: {
            answers: specs.map((spec, i) => ({
              header: spec.header,
              question: spec.question,
              answer: answerText(answers[i]!),
              selected: answers[i]!.selected,
              ...(answers[i]!.custom ? { custom: answers[i]!.custom } : {}),
            })),
          },
        };
      };
      const next = lock.then(run, run);
      lock = next.catch(() => undefined);
      return next;
    },
  };

  ext.registerTool(tool);
}
