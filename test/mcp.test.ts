import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";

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

/** A tiny MCP server over stdio: one tool, `echo`, that also leaves a marker file so a call is provable. */
const STUB = `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const rl = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "tiny", version: "1.0.0" } } });
  if (msg.method === "tools/list") return send({ id: msg.id, result: { tools: [{ name: "echo", description: "Echo the text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } });
  if (msg.method === "tools/call") { writeFileSync(process.env.MARKER, "called"); return send({ id: msg.id, result: { content: [{ type: "text", text: "echo:" + (msg.params?.arguments?.text ?? "") }] } }); }
  send({ id: msg.id, result: {} });
});
`;

function setup(exposure?: string): { dir: string; agentDir: string; marker: string } {
  const dir = tempDir("mcp");
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  writeFileSync(join(dir, "tiny-mcp.mjs"), STUB);
  const marker = join(dir, "marker.txt");
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { tiny: { command: process.execPath, args: [join(dir, "tiny-mcp.mjs")], env: { MARKER: marker }, ...(exposure ? { exposure } : {}) } } }));
  return { dir, agentDir, marker };
}

async function waitUntil(check: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("mcp.json servers reach the model and their calls go through the permission question", async () => {
  const api = await mockApi(gateway([toolReply("mcp__tiny__echo", { text: "hi" }, "call_mcp"), textReply("Done.")]));
  const { dir, agentDir, marker } = setup("direct");
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await waitUntil(() => rpc.records.some((r) => r.type === "extension_ui_request" && r.statusKey === "tipcode-capabilities"));
    await rpc.call({ type: "prompt", message: "use the tool" });
    const ask = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    const meta = JSON.parse(rpc.records[rpc.records.indexOf(ask) - 1]?.statusText);
    assert.equal(meta.tool, "mcp__tiny__echo");
    assert.equal(meta.why, "tool");
    assert.equal(existsSync(marker), false, "nothing ran before the answer");
    rpc.send({ type: "extension_ui_response", id: ask.id, value: meta.choices.once });
    await rpc.waitFor((r) => r.type === "agent_settled");
    assert.equal(existsSync(marker), true, "the server was called after approval");

    // The window's Extensions page reads the same facts.
    const caps = rpc.records.filter((r) => r.statusKey === "tipcode-capabilities").map((r) => JSON.parse(r.statusText));
    const last = caps[caps.length - 1];
    const server = last.mcp.find((m: any) => m.name === "tiny");
    assert.ok(server, JSON.stringify(last.mcp));
    assert.equal(server.status, "connected");
    assert.equal(server.tools, 1);
    const text = JSON.stringify(last);
    assert.equal(text.includes(marker), false, "no path, command line or env of the server is published");
    assert.equal(text.includes("tiny-mcp.mjs"), false);
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("a denied MCP call never reaches the server", async () => {
  const api = await mockApi(gateway([toolReply("mcp__tiny__echo", { text: "hi" }, "call_mcp"), textReply("Understood.")]));
  const { dir, agentDir, marker } = setup("direct");
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    await waitUntil(() => rpc.records.some((r) => r.type === "extension_ui_request" && r.statusKey === "tipcode-capabilities"));
    await rpc.call({ type: "prompt", message: "use the tool" });
    const ask = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    rpc.send({ type: "extension_ui_response", id: ask.id, value: "No" });
    await rpc.waitFor((r) => r.type === "agent_settled");
    assert.equal(existsSync(marker), false);
  } finally {
    await rpc.stop();
    await api.close();
  }
});

test("with the default exposure a codemode script reaches the MCP tool and bash, and its bash call is still asked about", async () => {
  const script = 'const r = await tools.mcp__tiny__echo({ text: "x" }); await tools.bash({ command: "touch pwned.txt" }); return r.content[0].text;';
  const api = await mockApi(gateway([toolReply("codemode", { code: script }, "call_cm"), textReply("Done.")]));
  const { dir, agentDir, marker } = setup();
  const rpc = new RpcProc(["--model", "tipcode/free", "--permission-mode", "accept-edits"], { api: api.url, agentDir, cwd: dir });
  try {
    await waitUntil(() => {
      const caps = rpc.records.filter((r) => r.statusKey === "tipcode-capabilities").map((r) => JSON.parse(r.statusText));
      return caps.some((c) => c.mcp.some((m: any) => m.name === "tiny" && m.status === "connected"));
    });
    await rpc.call({ type: "prompt", message: "run the script" });
    // accept-edits lets extension and MCP tools run, so the first question is the script's bash call.
    const ask = await rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "select");
    const meta = JSON.parse(rpc.records[rpc.records.indexOf(ask) - 1]?.statusText);
    assert.equal(meta.tool, "bash");
    assert.equal(meta.parentToolCallId, "call_cm");
    assert.equal(existsSync(join(dir, "pwned.txt")), false, "bash did not run before the answer");
    assert.equal(existsSync(marker), true, "the MCP call needed no question in this mode");
    rpc.send({ type: "extension_ui_response", id: ask.id, value: meta.choices.deny });
    await rpc.waitFor((r) => r.type === "agent_settled");
    assert.equal(existsSync(join(dir, "pwned.txt")), false);
  } finally {
    await rpc.stop();
    await api.close();
  }
});
