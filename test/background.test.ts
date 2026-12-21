import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";

import { ensureBrand, FREE_MODEL, json, mockApi, RpcProc, runCli, sse, tempDir, textReply, toolReply, type Handler, type Recorded } from "./helpers.ts";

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
  const dir = tempDir("background");
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  return { dir, agentDir: join(dir, "agent") };
}

const chats = (seen: Recorded[]) => seen.filter((r) => r.url === "/v1/chat/completions");
const runArgs = ["--model", "tipcode/free", "--no-session", "--permission-mode", "auto"];

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("a background job returns a job id immediately and background_wait returns its output", async () => {
  const api = await mockApi(
    gateway([
      toolReply("bash", { command: "sleep 0.4; echo bg-''finished", run_in_background: true }, "call_1"),
      toolReply("background_wait", { id: "bg1" }, "call_2"),
      textReply("Done."),
    ]),
  );
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "run it in the background", ...runArgs], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    const requests = chats(api.seen);
    assert.equal(requests.length, 3);
    const afterStart = JSON.stringify(requests[1]?.body.messages);
    assert.match(afterStart, /Started background job bg1/);
    assert.doesNotMatch(afterStart, /bg-finished/, "the tool returned before the job printed");
    const afterWait = JSON.stringify(requests[2]?.body.messages);
    assert.match(afterWait, /bg-finished/);
    assert.match(afterWait, /finished with exit code 0/);
  } finally {
    await api.close();
  }
});

test("background_wait with a timeout says the job is still running, and a later wait gets the rest", async () => {
  const api = await mockApi(
    gateway([
      toolReply("bash", { command: "sleep 1.2; echo late", run_in_background: true }, "call_1"),
      toolReply("background_wait", { id: "bg1", timeout: 0.1 }, "call_2"),
      toolReply("background_wait", { id: "bg1" }, "call_3"),
      textReply("Done."),
    ]),
  );
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "wait for it", ...runArgs], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    const requests = chats(api.seen);
    assert.equal(requests.length, 4);
    assert.match(JSON.stringify(requests[2]?.body.messages), /still running after 0\.1 seconds/);
    const final = JSON.stringify(requests[3]?.body.messages);
    assert.match(final, /late/);
    assert.match(final, /finished with exit code 0/);
  } finally {
    await api.close();
  }
});

test("a failing background job reports its exit code and output", async () => {
  const api = await mockApi(
    gateway([
      toolReply("bash", { command: "sleep 0.1; echo boom; exit 3", run_in_background: true }, "call_1"),
      toolReply("background_wait", { id: "bg1" }, "call_2"),
      textReply("Done."),
    ]),
  );
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "fail", ...runArgs], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    const messages = JSON.stringify(chats(api.seen)[2]?.body.messages);
    assert.match(messages, /boom/);
    assert.match(messages, /exited with code 3/);
  } finally {
    await api.close();
  }
});

test("without confirmation, starting a background job is refused like any other command", async () => {
  const api = await mockApi(
    gateway([
      toolReply("bash", { command: "echo bg-marker > bg.txt", run_in_background: true }, "call_1"),
      textReply("Could not start."),
    ]),
  );
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "start it", "--model", "tipcode/free", "--no-session"], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(join(dir, "bg.txt")), false);
    assert.match(JSON.stringify(chats(api.seen)[1]?.body.messages), /needs the user's confirmation/);
  } finally {
    await api.close();
  }
});

test("rpc: a running background job shows a status and is stopped when the session ends", async () => {
  const api = await mockApi(
    gateway([
      toolReply("bash", { command: "echo $$ > bg.pid; sleep 30", run_in_background: true }, "call_1"),
      textReply("Started."),
    ]),
  );
  const { dir, agentDir } = project();
  const rpc = new RpcProc(["--model", "tipcode/free", "--permission-mode", "auto"], { api: api.url, agentDir, cwd: dir });
  let pid = 0;
  try {
    await rpc.call({ type: "prompt", message: "start a long task" });
    await rpc.waitFor((r) => r.type === "agent_settled");
    const status = rpc.records.find((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "tipcode-background" && r.statusText);
    assert.equal(status?.statusText, "Background tasks running · 1");
    await waitFor(() => existsSync(join(dir, "bg.pid")));
    pid = Number(readFileSync(join(dir, "bg.pid"), "utf8").trim());
    assert.ok(pid > 1, "the job wrote its pid");
    assert.doesNotThrow(() => process.kill(pid, 0));

    await rpc.stop();
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  } finally {
    if (pid > 1) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    await rpc.stop();
    await api.close();
  }
});
