import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";

import { applyLine, describeStep, newRunState, parseSubagentArgs, progressText, subagentArgs } from "../src/extensions/subagent.ts";
import { ensureBrand, FREE_MODEL, json, mockApi, runCli, sse, tempDir, textReply, toolReply, type Handler, type Recorded } from "./helpers.ts";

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
  const dir = tempDir("subagent");
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  return { dir, agentDir: join(dir, "agent") };
}

const chats = (seen: Recorded[]) => seen.filter((r) => r.url === "/v1/chat/completions");
const toolNames = (r: Recorded | undefined): string[] => (r?.body.tools ?? []).map((t: any) => t.function.name).sort();

test("/subagent takes an optional kind as its first word", () => {
  assert.deepEqual(parseSubagentArgs("find the login code"), { kind: "explore", task: "find the login code" });
  assert.deepEqual(parseSubagentArgs("general  fix the typo "), { kind: "general", task: "fix the typo" });
  assert.deepEqual(parseSubagentArgs("EXPLORE where is x"), { kind: "explore", task: "where is x" });
  assert.deepEqual(parseSubagentArgs("explore"), { kind: "explore", task: "" });
  assert.deepEqual(parseSubagentArgs("exploring the code"), { kind: "explore", task: "exploring the code" });
});

test("an explore subagent can only read; a general one follows the parent's permission mode", () => {
  const explore = subagentArgs({ kind: "explore", task: "look", permissionMode: "auto", model: "tipcode/free" });
  assert.equal(explore[explore.indexOf("--tools") + 1], "read,grep,find,ls");
  assert.equal(explore[explore.indexOf("--permission-mode") + 1], "ask", "read-only work never needs more than ask");
  assert.ok(explore.includes("--no-session"));
  assert.equal(explore[explore.indexOf("--model") + 1], "tipcode/free");
  assert.equal(explore.at(-1), "Task: look");

  const general = subagentArgs({ kind: "general", task: "edit", permissionMode: "accept-edits" });
  assert.equal(general.includes("--tools"), false);
  assert.equal(general[general.indexOf("--permission-mode") + 1], "accept-edits");
  assert.equal(general.includes("--model"), false);
});

test("the child's JSON events become progress lines and a final answer", () => {
  const s = newRunState();
  assert.equal(applyLine(s, "not json"), false);
  assert.equal(applyLine(s, ""), false);
  assert.equal(applyLine(s, JSON.stringify({ type: "tool_execution_start", toolName: "grep", args: { pattern: "login", path: "src" } })), true);
  assert.equal(applyLine(s, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "toolUse" } })), true);
  assert.equal(applyLine(s, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "x" }], stopReason: "toolUse" } })), true);
  assert.equal(s.finalText, "first", "a tool-only turn does not erase the last text");
  assert.equal(applyLine(s, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "all done" }], stopReason: "stop" } })), true);
  assert.equal(s.finalText, "all done");
  assert.equal(s.turns, 3);
  assert.equal(applyLine(s, JSON.stringify({ type: "message_end", message: { role: "user", content: "hi" } })), false);
  assert.deepEqual(s.steps, ["grep login"]);
});

test("progress keeps the latest steps and says how many were left out", () => {
  const s = newRunState();
  for (let i = 0; i < 20; i++) s.steps.push(describeStep("read", { path: `f${i}.ts` }));
  const lines = progressText(s).split("\n");
  assert.equal(lines[0], "… 8 earlier steps");
  assert.equal(lines.length, 13);
  assert.equal(lines.at(-1), "read f19.ts");
  assert.equal(describeStep("bash", { command: "a\n  b   c" }), "bash a b c");
});

test("the model can hand a task to a subagent and gets only its report back", async () => {
  const api = await mockApi(gateway([toolReply("subagent", { task: "find where login is handled", description: "find login" }), textReply("Login lives in auth.ts line 12."), textReply("The subagent says: auth.ts.")]));
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "who handles login?", "--model", "tipcode/free", "--no-session"], { api: api.url, agentDir, cwd: dir, timeoutMs: 90_000 });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.match(out.stdout, /auth\.ts/);

    const requests = chats(api.seen);
    assert.equal(requests.length, 3, "parent, child, parent");
    assert.ok(toolNames(requests[0]).includes("subagent"), "the parent offers the tool");

    const child = requests[1];
    assert.deepEqual(toolNames(child), ["find", "grep", "ls", "read"], "an explore subagent is read-only and cannot start subagents");
    const childText = JSON.stringify(child?.body.messages);
    assert.match(childText, /Task: find where login is handled/);
    assert.doesNotMatch(childText, /who handles login/, "the child does not see the parent's conversation");

    assert.match(JSON.stringify(requests[2]?.body.messages), /Login lives in auth\.ts line 12\./);
  } finally {
    await api.close();
  }
});

test("a general subagent cannot edit in ask mode, because nobody is there to confirm", async () => {
  const api = await mockApi(
    gateway([
      toolReply("subagent", { task: "create made.txt", type: "general" }),
      toolReply("write", { path: "made.txt", content: "x" }, "call_w"),
      textReply("I was not allowed to write the file."),
      textReply("The subagent could not do it."),
    ]),
  );
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "make the file", "--model", "tipcode/free", "--no-session", "--permission-mode", "ask"], { api: api.url, agentDir, cwd: dir, timeoutMs: 90_000 });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.equal(existsSync(join(dir, "made.txt")), false);
    const requests = chats(api.seen);
    assert.equal(requests.length, 4);
    assert.ok(toolNames(requests[1]).includes("write"), "general keeps the normal tools");
    assert.equal(toolNames(requests[1]).includes("subagent"), false);
    assert.match(JSON.stringify(requests[2]?.body.messages), /Not allowed/);
  } finally {
    await api.close();
  }
});

test("a general subagent edits when the parent runs in auto mode", async () => {
  const api = await mockApi(
    gateway([
      toolReply("subagent", { task: "create made.txt", type: "general" }),
      toolReply("write", { path: "made.txt", content: "from the subagent" }, "call_w"),
      textReply("Created made.txt."),
      textReply("Done."),
    ]),
  );
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "make the file", "--model", "tipcode/free", "--no-session", "--permission-mode", "auto"], { api: api.url, agentDir, cwd: dir, timeoutMs: 90_000 });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.equal(existsSync(join(dir, "made.txt")), true);
  } finally {
    await api.close();
  }
});
