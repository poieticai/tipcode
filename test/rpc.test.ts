import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";

import { cliRoot, ensureBrand, FREE_MODEL, json, mockApi, RpcProc, sse, tempDir, textReply, toolReply, type Handler } from "./helpers.ts";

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
  const dir = tempDir("rpc");
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  return { dir, agentDir: join(dir, "agent") };
}

test("rpc: state, models and Tipcode's commands are reachable", async () => {
  const api = await mockApi(gateway([textReply("hi")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    const state = await rpc.call({ type: "get_state" });
    assert.equal(state.success, true, JSON.stringify(state));
    assert.equal(state.data.model.id, "free");

    const models = await rpc.call({ type: "get_available_models" });
    assert.deepEqual(models.data.models.map((m: any) => `${m.provider}/${m.id}`), ["tipcode/free"]);
    assert.equal(models.data.models[0].cost.input, 0);

    const commands = await rpc.call({ type: "get_commands" });
    const names = commands.data.commands.map((c: any) => c.name);
    for (const name of ["permissions", "plan", "usage", "language", "help"]) assert.ok(names.includes(name), `${name} in ${names}`);
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: a streamed answer arrives as events, and U+2028 inside text survives framing", async () => {
  const text = "line one still line one\nline two";
  const api = await mockApi(gateway([textReply(text)]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    const sent = await rpc.call({ type: "prompt", message: "say it please" });
    assert.equal(sent.success, true, JSON.stringify(sent));
    const settled = await rpc.waitFor((r) => r.type === "agent_settled");
    assert.equal(settled.aborted, false);
    const user = rpc.records.find((r) => r.type === "message_end" && r.message.role === "user");
    assert.ok(JSON.stringify(user?.message.content).includes("say it"), "the prompt reached the model intact");
    const assistant = rpc.records.find((r) => r.type === "message_end" && r.message.role === "assistant");
    const content = assistant?.message.content.map((c: any) => c.text).join("");
    assert.equal(content, text);
    assert.ok(rpc.records.some((r) => r.type === "message_update" && r.assistantMessageEvent.type === "text_delta"));
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: a permission question is sent to the client, and the answer decides", async () => {
  const api = await mockApi(gateway([toolReply("write", { path: "made.txt", content: "yes\n" }), textReply("Written."), toolReply("write", { path: "denied.txt", content: "no\n" }), textReply("Understood.")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await rpc.call({ type: "prompt", message: "write made.txt" });
    const ask = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    assert.match(ask.title, /Allow this edit\?/);
    assert.match(ask.title, /made\.txt/);
    assert.deepEqual(ask.options, ["Yes, this once", "Yes, for this session", "No"]);
    rpc.send({ type: "extension_ui_response", id: ask.id, value: "Yes, this once" });
    await rpc.waitFor((r) => r.type === "agent_settled");
    assert.equal(readFileSync(join(dir, "made.txt"), "utf8"), "yes\n");
    const end = rpc.records.find((r) => r.type === "tool_execution_end" && r.toolName === "write");
    assert.equal(end?.isError, false);

    const before = rpc.records.length;
    await rpc.call({ type: "prompt", message: "write denied.txt" });
    const ask2 = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select" && r.id !== ask.id);
    rpc.send({ type: "extension_ui_response", id: ask2.id, value: "No" });
    await rpc.waitFor((r) => r.type === "agent_settled" && rpc.records.indexOf(r) >= before);
    assert.equal(existsSync(join(dir, "denied.txt")), false);
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: a permission question is preceded by the tool call it belongs to, and the status is cleared after the answer", async () => {
  const api = await mockApi(gateway([toolReply("write", { path: "meta.txt", content: "x\n" }, "call_meta"), textReply("Written.")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  const statuses = () => rpc.records.filter((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "tipcode-permission");
  try {
    await rpc.call({ type: "prompt", message: "write meta.txt" });
    const ask = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    const at = rpc.records.indexOf(ask);
    const meta = rpc.records[at - 1];
    assert.equal(meta?.method, "setStatus", "the status record comes right before the question");
    assert.equal(meta?.statusKey, "tipcode-permission");
    const parsed = JSON.parse(meta?.statusText);
    assert.equal(parsed.toolCallId, "call_meta");
    assert.equal(parsed.tool, "write");
    assert.equal(parsed.why, "edit");
    assert.match(parsed.call, /^write .*meta\.txt$/);
    assert.deepEqual(parsed.choices, { once: "Yes, this once", session: "Yes, for this session", deny: "No" });
    assert.deepEqual(ask.options, [parsed.choices.once, parsed.choices.session, parsed.choices.deny]);
    rpc.send({ type: "extension_ui_response", id: ask.id, value: parsed.choices.deny });
    await rpc.waitFor((r) => r.type === "agent_settled");
    const all = statuses();
    assert.equal(all.length, 2);
    assert.equal(all[1]?.statusText, undefined, "cleared after the answer");
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: a dangerous command is offered without the remember-for-session choice", async () => {
  const api = await mockApi(gateway([toolReply("bash", { command: "sudo ls" }, "call_d"), textReply("Understood.")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await rpc.call({ type: "prompt", message: "run it" });
    const ask = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    const meta = JSON.parse(rpc.records[rpc.records.indexOf(ask) - 1]?.statusText);
    assert.equal(meta.why, "dangerous");
    assert.equal(meta.call, "sudo ls");
    assert.equal("session" in meta.choices, false);
    rpc.send({ type: "extension_ui_response", id: ask.id, value: meta.choices.deny });
    await rpc.waitFor((r) => r.type === "agent_settled");
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: stopping the run withdraws an open permission question instead of waiting for an answer", async () => {
  const api = await mockApi(gateway([toolReply("bash", { command: "touch never.txt" }, "call_stop"), textReply("(should not be asked)")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await rpc.call({ type: "prompt", message: "run it" });
    await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    rpc.send({ type: "abort", id: "stop" });
    await rpc.waitFor((r) => r.type === "agent_settled");
    assert.equal(existsSync(join(dir, "never.txt")), false);
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: the loaded tools are published, and browser_open exists only for the desktop app", async () => {
  const api = await mockApi(gateway([textReply("hi")]));
  const { dir, agentDir } = project();
  const plain = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  const desktop = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir, env: { TIPCODE_DESKTOP: "1" } });
  const caps = async (rpc: RpcProc) => {
    const rec = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "tipcode-capabilities");
    return JSON.parse(rec.statusText);
  };
  try {
    const a = await caps(plain);
    assert.equal(a.platform, process.platform);
    assert.equal(a.shell, process.platform === "win32" ? "powershell" : "bash");
    const names = a.tools.map((t: any) => t.name);
    for (const n of ["read", "bash", "edit", "write", "background_wait", "subagent"]) assert.ok(names.includes(n), `${n} in ${names}`);
    assert.equal(names.includes("browser_open"), false);
    assert.equal(a.tools.find((t: any) => t.name === "bash").active, true);
    assert.ok(a.tools.every((t: any) => typeof t.description === "string" && t.description.length <= 160 && !t.description.includes("\n")));
    assert.deepEqual(a.mcp, []);

    const b = await caps(desktop);
    const tool = b.tools.find((t: any) => t.name === "browser_open");
    assert.ok(tool, "browser_open is registered in the desktop app");
    assert.equal(tool.active, true);
  } finally {
    await plain.stop();
    await desktop.stop();
    await api.close();
  }
});

test("rpc: /permissions with an argument changes the mode and is handled without a model call", async () => {
  const api = await mockApi(gateway([toolReply("write", { path: "auto.txt", content: "ok\n" }), textReply("Done.")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    const set = await rpc.call({ type: "prompt", message: "/permissions auto" });
    assert.equal(set.data.disposition, "handled", JSON.stringify(set));
    const note = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "notify");
    assert.match(note.message, /Permissions: auto/);
    assert.equal(JSON.parse(readFileSync(join(agentDir, "tipcode.json"), "utf8")).permissionMode, "auto");

    await rpc.call({ type: "prompt", message: "write auto.txt" });
    await rpc.waitFor((r) => r.type === "agent_settled");
    assert.equal(readFileSync(join(dir, "auto.txt"), "utf8"), "ok\n");
    assert.equal(rpc.records.some((r) => r.type === "extension_ui_request" && r.method === "select"), false, "no question in auto mode");
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("rpc: closing stdin shuts the process down cleanly", async () => {
  const api = await mockApi(gateway([textReply("hi")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await rpc.call({ type: "get_state" });
    rpc.send({ type: "get_state", id: "last" });
    const started = Date.now();
    await rpc.stop();
    assert.ok(Date.now() - started < 8000);
  } finally {
    await api.close();
  }
});

test("rpc: /branch forks at an entry into a new session that names the old one as its parent", async () => {
  const api = await mockApi(gateway([textReply("first answer"), textReply("second answer")]));
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir, persist: true });
  try {
    for (const message of ["one", "two"]) {
      const before = rpc.records.filter((r) => r.type === "agent_settled").length;
      await rpc.call({ type: "prompt", message });
      await rpc.waitFor(() => rpc.records.filter((r) => r.type === "agent_settled").length > before);
    }
    const original = (await rpc.call({ type: "get_state" })).data.sessionFile as string;
    const entries = (await rpc.call({ type: "get_entries" })).data.entries as any[];
    const firstAnswer = entries.find((e) => e.type === "message" && e.message.role === "assistant");
    assert.ok(firstAnswer, "the first answer was saved");

    const reply = await rpc.call({ type: "prompt", message: `/branch ${firstAnswer.id}` });
    assert.equal(reply.success, true, JSON.stringify(reply));

    let state = (await rpc.call({ type: "get_state" })).data;
    for (let i = 0; i < 50 && state.sessionFile === original; i++) {
      await new Promise((r) => setTimeout(r, 100));
      state = (await rpc.call({ type: "get_state" })).data;
    }
    assert.notEqual(state.sessionFile, original, "the agent moved to a new session file");

    const header = JSON.parse(readFileSync(state.sessionFile, "utf8").split("\n")[0] ?? "{}");
    assert.equal(header.parentSession, original);

    const messages = (await rpc.call({ type: "get_messages" })).data.messages as any[];
    const text = JSON.stringify(messages);
    assert.match(text, /first answer/);
    assert.doesNotMatch(text, /second answer/, "the branch stops at the chosen entry");
    assert.equal(existsSync(original), true, "the original session is untouched");
  } finally {
    await rpc.stop();
    await api.close();
  }
});
