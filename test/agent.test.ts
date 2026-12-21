import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";

import { cliRoot, ensureBrand, FREE_MODEL, json, mockApi, runCli, sse, tempDir, textReply, toolReply, type Handler, type Recorded } from "./helpers.ts";

before(() => {
  ensureBrand();
});

/** A gateway that answers /v1/models and replays `script` (one reply per chat request, in order). */
function gateway(script: unknown[][]): Handler {
  let n = 0;
  return (req, res) => {
    if (req.url === "/v1/models") return json(res, 200, { object: "list", data: [FREE_MODEL] });
    if (req.url === "/v1/chat/completions") {
      const reply = script[Math.min(n, script.length - 1)];
      n += 1;
      return sse(res, reply ?? textReply("(no script)"));
    }
    json(res, 404, {});
  };
}

function project(): { dir: string; agentDir: string } {
  const dir = tempDir("agent");
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "notes.txt"), "hello from the project\n");
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  return { dir, agentDir: join(dir, "agent") };
}

const chats = (seen: Recorded[]) => seen.filter((r) => r.url === "/v1/chat/completions");

test("print mode talks to the gateway with the stored key and prints the answer", async () => {
  const api = await mockApi(gateway([textReply("Hello from the free model.")]));
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "say hi", "--model", "tipcode/free", "--no-session"], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.match(out.stdout, /Hello from the free model\./);

    const [req] = chats(api.seen);
    assert.ok(req, "a chat request was made");
    assert.equal(req.headers.authorization, "Bearer tc_live_test_key");
    assert.equal(req.body.model, "free");
    assert.equal(req.body.stream, true);
    assert.equal(req.body.store, undefined, "no OpenAI-only fields");
    assert.equal(req.body.max_completion_tokens, undefined);
    assert.ok(typeof req.body.max_tokens === "number" && req.body.max_tokens > 0, "max_tokens is used");
    const system = JSON.stringify(req.body.messages[0]);
    assert.match(system, /Tipcode/);
    assert.match(system, /English/);
    // Nothing is sent anywhere but our own API.
    assert.ok(api.seen.every((r) => r.url.startsWith("/v1/")));
  } finally {
    await api.close();
  }
});

test("the reply language follows the interface language", async () => {
  const api = await mockApi(gateway([textReply("Merhaba")]));
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "selam", "--model", "tipcode/free", "--no-session"], { api: api.url, agentDir, cwd: dir, lang: "tr" });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.match(JSON.stringify(chats(api.seen)[0]?.body.messages[0]), /Türkçe/);
  } finally {
    await api.close();
  }
});

test("a read-only command runs without asking and its output reaches the model", async () => {
  const api = await mockApi(gateway([toolReply("bash", { command: "ls" }), textReply("Done.")]));
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "list files", "--model", "tipcode/free", "--no-session"], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    const second = chats(api.seen)[1];
    assert.ok(second, "the model got a second turn");
    assert.match(JSON.stringify(second.body.messages), /notes\.txt/);
  } finally {
    await api.close();
  }
});

test("without a terminal, an edit that needs confirmation is refused and the model is told why", async () => {
  const api = await mockApi(gateway([toolReply("write", { path: "created.txt", content: "x" }), textReply("I could not write it.")]));
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "write a file", "--model", "tipcode/free", "--no-session"], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.equal(existsSync(join(dir, "created.txt")), false, "the file was not written");
    const second = chats(api.seen)[1];
    assert.match(JSON.stringify(second?.body.messages), /needs the user's confirmation/);
  } finally {
    await api.close();
  }
});

test("--permission-mode accept-edits lets the edit through", async () => {
  const api = await mockApi(gateway([toolReply("write", { path: "created.txt", content: "from the agent\n" }), textReply("Written.")]));
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "write a file", "--model", "tipcode/free", "--no-session", "--permission-mode", "accept-edits"], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.equal(readFileSync(join(dir, "created.txt"), "utf8"), "from the agent\n");
  } finally {
    await api.close();
  }
});

test("a risky command is refused even in auto mode when nobody can confirm it", async () => {
  const api = await mockApi(gateway([toolReply("bash", { command: "rm -rf notes.txt" }), textReply("Refused.")]));
  const { dir, agentDir } = project();
  try {
    const out = await runCli(["-p", "clean up", "--model", "tipcode/free", "--no-session", "--permission-mode", "auto"], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    assert.equal(existsSync(join(dir, "notes.txt")), true, "the file is still there");
  } finally {
    await api.close();
  }
});

test("not signed in: no models, and the app says so instead of crashing", async () => {
  const api = await mockApi(gateway([textReply("never reached")]));
  const dir = tempDir("anon");
  try {
    const out = await runCli(["-p", "hi", "--no-session"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir });
    assert.notEqual(out.code, 0);
    assert.equal(chats(api.seen).length, 0);
    assert.ok(`${out.stdout}${out.stderr}`.length > 0);
  } finally {
    await api.close();
  }
});
