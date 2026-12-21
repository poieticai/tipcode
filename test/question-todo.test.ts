import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";

import { formatAnswers, normalizeQuestions, parseQuestionAnswer, type QuestionSpec } from "../src/extensions/question.ts";
import { formatTodos, normalizeTodos, parseTodos, todosFromEntries, widgetLines } from "../src/extensions/todo.ts";
import { ensureBrand, FREE_MODEL, json, mockApi, RpcProc, sse, tempDir, textReply, toolReply, type Handler } from "./helpers.ts";

before(() => {
  ensureBrand();
});

function gateway(script: unknown[][]): Handler {
  let n = 0;
  return (req, res) => {
    if (req.url === "/v1/models") return json(res, 200, { object: "list", data: [FREE_MODEL] });
    if (req.url === "/v1/chat/completions") return sse(res, script[Math.min(n++, script.length - 1)] ?? textReply("(no script)"));
    json(res, 404, {});
  };
}

function project(): { dir: string; agentDir: string } {
  const dir = tempDir("question");
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  return { dir, agentDir: join(dir, "agent") };
}

const SPEC: QuestionSpec = {
  header: "Pick",
  question: "Which one?",
  options: [{ label: "A", description: "first" }, { label: "B" }],
  multiple: false,
  custom: true,
};

test("question: arguments are validated and defaults filled", () => {
  const specs = normalizeQuestions({ questions: [{ header: "Pick", question: "Which one?", options: [{ label: "A", description: "first" }, { label: "B" }] }] });
  assert.deepEqual(specs, [SPEC]);
  const noHeader = normalizeQuestions({ questions: [{ question: "A long question that becomes the header", options: [{ label: "A" }], custom: false }] });
  assert.equal(noHeader[0]?.header, "A long question that becomes the header");
  assert.equal(noHeader[0]?.custom, false);
  assert.throws(() => normalizeQuestions({ questions: [] }), /at least one question/);
  assert.throws(() => normalizeQuestions({ questions: [{ header: "x", question: "Q", options: [] }] }), /at least one option/);
  assert.throws(() => normalizeQuestions({ questions: [{ header: "x", question: "Q", options: [{ label: "A" }, { label: "A" }] }] }), /twice/);
  assert.throws(() => normalizeQuestions({ questions: [{ header: "x", question: " ", options: [{ label: "A" }] }] }), /no text/);
  assert.throws(() => normalizeQuestions({ questions: [{ header: "x", question: "Q", options: [{ label: "" }] }] }), /no label/);
});

test("question: answers come back as option labels and typed text", () => {
  assert.deepEqual(parseQuestionAnswer(JSON.stringify({ selected: ["B"] }), SPEC), { selected: ["B"] });
  assert.deepEqual(parseQuestionAnswer(JSON.stringify({ selected: ["A", "B"] }), SPEC), { selected: ["A"] });
  assert.deepEqual(parseQuestionAnswer(JSON.stringify({ selected: [], custom: "  neither " }), SPEC), { selected: [], custom: "neither" });
  assert.deepEqual(parseQuestionAnswer(JSON.stringify({ selected: ["A"], custom: "plus this" }), SPEC), { selected: ["A"], custom: "plus this" });
  assert.deepEqual(parseQuestionAnswer("A", SPEC), { selected: ["A"] });
  assert.deepEqual(parseQuestionAnswer("something else", SPEC), { selected: [], custom: "something else" });
  assert.equal(parseQuestionAnswer(JSON.stringify({ selected: ["nope"] }), SPEC), undefined);
  assert.equal(parseQuestionAnswer(JSON.stringify({ selected: [], custom: "x" }), { ...SPEC, custom: false }), undefined);
  assert.equal(parseQuestionAnswer(undefined, SPEC), undefined);
  assert.equal(parseQuestionAnswer("   ", SPEC), undefined);
  const multi = { ...SPEC, multiple: true };
  assert.deepEqual(parseQuestionAnswer(JSON.stringify({ selected: ["A", "B", "nope"] }), multi), { selected: ["A", "B"] });
  assert.match(formatAnswers([SPEC], [{ selected: ["A"], custom: "extra" }]), /Answer: A, extra/);
});

test("todo: the list is validated, parsed back and formatted", () => {
  const items = normalizeTodos([{ content: "  Read\n code ", status: "in_progress", priority: "high" }]);
  assert.deepEqual(items, [{ content: "Read code", status: "in_progress", priority: "high" }]);
  assert.throws(() => normalizeTodos([{ content: "", status: "pending", priority: "low" }]), /no content/);
  assert.throws(() => normalizeTodos([{ content: "x", status: "done", priority: "low" }]), /unknown status/);
  assert.throws(() => normalizeTodos([{ content: "x", status: "pending", priority: "urgent" }]), /unknown priority/);
  assert.throws(() => normalizeTodos("nope"), /must be a list/);

  assert.deepEqual(parseTodos([{ content: "A", status: "bogus", priority: "urgent" }, { content: "" }, null]), [{ content: "A", status: "pending", priority: "medium" }]);
  assert.equal(parseTodos("nope"), undefined);

  const list = normalizeTodos([
    { content: "A", status: "completed", priority: "low" },
    { content: "B", status: "in_progress", priority: "high" },
    { content: "C", status: "pending", priority: "medium" },
  ]);
  assert.equal(formatTodos(list), "Todos (1/3 done):\n- [x] (low) A\n- [~] (high) B\n- [ ] (medium) C");
  assert.deepEqual(widgetLines(list, "Todos · 1/3 done"), ["Todos · 1/3 done", "[x] A", "[~] B", "[ ] C"]);
  assert.equal(widgetLines([], "Todos"), undefined);
  assert.match(formatTodos([]), /empty/);

  const restored = todosFromEntries([
    { type: "custom", customType: "other", data: { todos: [] } },
    { type: "custom", customType: "tipcode-todos", data: { todos: [{ content: "Old", status: "pending", priority: "low" }] } },
    { type: "custom", customType: "tipcode-todos", data: { todos: [{ content: "New", status: "completed", priority: "high" }] } },
  ]);
  assert.deepEqual(restored, [{ content: "New", status: "completed", priority: "high" }]);
});

test("rpc: the question tool sends each question with its metadata and returns the answers", async () => {
  const script = [
    toolReply(
      "question",
      {
        questions: [
          { header: "Framework", question: "Which framework?", options: [{ label: "React", description: "Components" }, { label: "Vue" }] },
          { header: "Extras", question: "Pick add-ons", options: [{ label: "Tests" }, { label: "Lint" }], multiple: true },
        ],
      },
      "call_q",
    ),
    textReply("Noted."),
  ];
  const api = await mockApi(gateway(script));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await rpc.call({ type: "prompt", message: "ask me first" });
    const first = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    const firstMeta = JSON.parse(rpc.records[rpc.records.indexOf(first) - 1]?.statusText);
    assert.equal(rpc.records[rpc.records.indexOf(first) - 1]?.statusKey, "tipcode-question");
    assert.equal(firstMeta.toolCallId, "call_q");
    assert.equal(firstMeta.index, 1);
    assert.equal(firstMeta.total, 2);
    assert.equal(firstMeta.header, "Framework");
    assert.equal(firstMeta.question, "Which framework?");
    assert.deepEqual(firstMeta.options, [{ label: "React", description: "Components" }, { label: "Vue" }]);
    assert.equal(firstMeta.multiple, false);
    assert.equal(firstMeta.custom, true);
    assert.deepEqual(first.options, ["React", "Vue"]);
    assert.match(first.title, /Which framework\?/);
    assert.match(first.title, /\(1\/2\)/);
    rpc.send({ type: "extension_ui_response", id: first.id, value: JSON.stringify({ selected: ["React"] }) });

    const second = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select" && r.id !== first.id);
    const secondMeta = JSON.parse(rpc.records[rpc.records.indexOf(second) - 1]?.statusText);
    assert.equal(secondMeta.index, 2);
    assert.equal(secondMeta.total, 2);
    assert.equal(secondMeta.multiple, true);
    assert.match(second.title, /Pick add-ons/);
    rpc.send({ type: "extension_ui_response", id: second.id, value: JSON.stringify({ selected: ["Tests", "Lint"], custom: "Docs" }) });

    await rpc.waitFor((r) => r.type === "agent_settled");
    const end = rpc.records.find((r) => r.type === "tool_execution_end" && r.toolName === "question");
    assert.equal(end?.isError, false);
    const text = end?.result?.content?.map((c: any) => c.text).join("\n") ?? "";
    assert.match(text, /Framework: Which framework\?/);
    assert.match(text, /Answer: React/);
    assert.match(text, /Answer: Tests, Lint, Docs/);
    assert.deepEqual(end?.result?.details?.answers?.map((a: any) => a.answer), ["React", "Tests, Lint, Docs"]);

    const statuses = rpc.records.filter((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "tipcode-question");
    assert.equal(statuses.length, 4);
    assert.equal(statuses[1]?.statusText, undefined);
    assert.equal(statuses[3]?.statusText, undefined);
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: dismissing a question ends the tool with an error the model can read", async () => {
  const api = await mockApi(gateway([toolReply("question", { questions: [{ header: "Go?", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }] }, "call_q"), textReply("Okay.")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await rpc.call({ type: "prompt", message: "ask" });
    const ask = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    rpc.send({ type: "extension_ui_response", id: ask.id, cancelled: true });
    await rpc.waitFor((r) => r.type === "agent_settled");
    const end = rpc.records.find((r) => r.type === "tool_execution_end" && r.toolName === "question");
    assert.equal(end?.isError, true);
    assert.match(end?.result?.content?.[0]?.text ?? "", /dismissed/);
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: todowrite publishes the list, replacements replace it, and an empty list clears it", async () => {
  const script = [
    toolReply(
      "todowrite",
      { todos: [{ content: "Read the code", status: "in_progress", priority: "high" }, { content: "Write a fix", status: "pending", priority: "medium" }] },
      "call_t1",
    ),
    toolReply("todoread", {}, "call_t2"),
    toolReply(
      "todowrite",
      { todos: [{ content: "Read the code", status: "completed", priority: "high" }, { content: "Write a fix", status: "in_progress", priority: "medium" }] },
      "call_t3",
    ),
    toolReply("todowrite", { todos: [] }, "call_t4"),
    textReply("Planned."),
  ];
  const api = await mockApi(gateway(script));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await rpc.call({ type: "prompt", message: "plan it" });
    await rpc.waitFor((r) => r.type === "agent_settled");
    const statuses = rpc.records.filter((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "tipcode-todos");
    // The session starts with an empty list (a clear), then each write publishes the new list.
    assert.equal(statuses.length, 4);
    assert.equal(statuses[0]?.statusText, undefined);
    assert.deepEqual(JSON.parse(statuses[1]?.statusText).todos, [
      { content: "Read the code", status: "in_progress", priority: "high" },
      { content: "Write a fix", status: "pending", priority: "medium" },
    ]);
    assert.equal(JSON.parse(statuses[2]?.statusText).todos[0].status, "completed");
    assert.equal(statuses[3]?.statusText, undefined);
    const ends = rpc.records.filter((r) => r.type === "tool_execution_end" && (r.toolName === "todowrite" || r.toolName === "todoread"));
    assert.equal(ends.length, 4);
    assert.match(ends[1]?.result?.content?.[0]?.text, /Todos \(0\/2 done\)/);
    assert.match(ends[1]?.result?.content?.[0]?.text, /\[ \] \(medium\) Write a fix/);
    assert.equal(ends.some((e) => e.isError), false);
  } finally {
    await rpc.stop();
    await api.close();
  }
});
