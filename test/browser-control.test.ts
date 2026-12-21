import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { before, test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { callBrowser, channelFrom, cut, MAX_TEXT } from "../src/browser-channel.ts";
import browser, { CONTROL_SPECS } from "../src/extensions/browser.ts";
import { decide } from "../src/policy.ts";
import { ensureBrand, FREE_MODEL, json, mockApi, RpcProc, sse, tempDir, textReply, toolReply, type Handler } from "./helpers.ts";

before(() => {
  ensureBrand();
});

const TOKEN = "t".repeat(48);

interface Control {
  url: string;
  requests: { auth: string | undefined; host: string | undefined; origin: string | undefined; body: Record<string, any> }[];
  close: () => Promise<void>;
}

/** A stand-in for the window's control server: answers by operation, checks the token like the real one. */
async function control(answer: (body: Record<string, any>) => { status?: number; body: unknown }): Promise<Control> {
  const requests: Control["requests"] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ auth: req.headers.authorization, host: req.headers.host, origin: req.headers.origin as string | undefined, body });
      if (req.url !== "/browser" || req.method !== "POST") {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      const a = answer(body);
      res.writeHead(a.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => server.close(() => r())) };
}

const ok = (text: string, image?: { data: string; mimeType: string }) => ({ body: { ok: true, text, ...(image ? { image } : {}) } });

test("the channel is read from the environment and only trusts a plain http address on this machine", () => {
  assert.equal(channelFrom({}), undefined);
  assert.equal(channelFrom({ TIPCODE_BROWSER_URL: "http://127.0.0.1:5000" }), undefined);
  assert.equal(channelFrom({ TIPCODE_BROWSER_TOKEN: "x" }), undefined);
  assert.deepEqual(channelFrom({ TIPCODE_BROWSER_URL: "http://127.0.0.1:5000", TIPCODE_BROWSER_TOKEN: "x" }), { url: "http://127.0.0.1:5000/browser", token: "x" });
  assert.ok(channelFrom({ TIPCODE_BROWSER_URL: "http://localhost:5000", TIPCODE_BROWSER_TOKEN: "x" }));
  for (const url of ["https://127.0.0.1:5000", "http://evil.test:5000", "http://127.0.0.1.evil.test/", "ftp://127.0.0.1", "not a url", "http://192.168.1.5:5000"]) {
    assert.equal(channelFrom({ TIPCODE_BROWSER_URL: url, TIPCODE_BROWSER_TOKEN: "x" }), undefined, url);
  }
});

test("a call sends the token, and the answer text and picture come back", async () => {
  const c = await control((b) => (b.op === "screenshot" ? ok("shot", { data: "QUJD", mimeType: "image/png" }) : ok("outline")));
  try {
    const channel = channelFrom({ TIPCODE_BROWSER_URL: c.url, TIPCODE_BROWSER_TOKEN: TOKEN })!;
    assert.deepEqual(await callBrowser(channel, { op: "snapshot" }), { text: "outline" });
    assert.deepEqual(await callBrowser(channel, { op: "screenshot" }), { text: "shot", image: { data: "QUJD", mimeType: "image/png" } });
    assert.equal(c.requests[0]?.auth, `Bearer ${TOKEN}`);
    assert.equal(c.requests[0]?.origin, undefined, "no Origin header is sent");
    assert.match(c.requests[0]?.host ?? "", /^127\.0\.0\.1:\d+$/);
  } finally {
    await c.close();
  }
});

test("failures are readable and never contain the token or the address", async () => {
  const c = await control((b) => {
    if (b.op === "click") return { body: { ok: false, error: "that ref is stale; take a new snapshot" } };
    if (b.op === "eval") return { status: 400, body: { ok: false, error: "unknown operation" } };
    if (b.op === "console") return { body: "not an object" };
    if (b.op === "network") return ok("x".repeat(MAX_TEXT + 500));
    if (b.op === "screenshot") return ok("s", { data: "A".repeat(9 * 1024 * 1024), mimeType: "image/png" });
    if (b.op === "inspect") return ok("s", { data: "AAAA", mimeType: "image/svg+xml" });
    return ok("fine");
  });
  const channel = channelFrom({ TIPCODE_BROWSER_URL: c.url, TIPCODE_BROWSER_TOKEN: TOKEN })!;
  try {
    await assert.rejects(() => callBrowser(channel, { op: "click" }), /stale/);
    await assert.rejects(() => callBrowser(channel, { op: "eval" }), /unknown operation/);
    await assert.rejects(() => callBrowser(channel, { op: "console" }), /not an object|unreadable|could not/);
    const long = await callBrowser(channel, { op: "network" });
    assert.ok(long.text.length < MAX_TEXT + 100 && /truncated: 500 more/.test(long.text));
    await assert.rejects(() => callBrowser(channel, { op: "screenshot" }), /too large/);
    await assert.rejects(() => callBrowser(channel, { op: "inspect" }), /unexpected format/);
    const wrong = { ...channel, token: "w".repeat(48) };
    await assert.rejects(
      () => callBrowser(wrong, { op: "snapshot" }),
      (e: Error) => /refused/.test(e.message) && !e.message.includes(wrong.token) && !e.message.includes(c.url),
    );
  } finally {
    await c.close();
  }
  const gone = { url: "http://127.0.0.1:1/browser", token: TOKEN };
  await assert.rejects(
    () => callBrowser(gone, { op: "snapshot" }),
    (e: Error) => /not reachable/.test(e.message) && !e.message.includes(TOKEN) && !e.message.includes("127.0.0.1"),
  );
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(() => callBrowser(gone, { op: "snapshot" }, ctrl.signal), /cancelled/);
});

test("text is cut at the limit on characters, with a note", () => {
  assert.equal(cut("short"), "short");
  const big = cut("é".repeat(MAX_TEXT + 7));
  assert.ok(big.startsWith("é".repeat(MAX_TEXT)) && big.endsWith("[truncated: 7 more characters]"));
});

function toolsFor(env: NodeJS.ProcessEnv): string[] {
  const tools: string[] = [];
  browser({ registerTool: (t: { name: string }) => void tools.push(t.name) } as unknown as ExtensionAPI, env);
  return tools;
}

test("the page tools exist only in the desktop window with a control channel, and not in a subagent", () => {
  const chan = { TIPCODE_BROWSER_URL: "http://127.0.0.1:5000", TIPCODE_BROWSER_TOKEN: "x" };
  assert.deepEqual(toolsFor({ TIPCODE_DESKTOP: "1" }), ["browser_open"]);
  assert.deepEqual(toolsFor({ TIPCODE_DESKTOP: "1", TIPCODE_BROWSER_URL: "http://127.0.0.1:5000" }), ["browser_open"]);
  assert.deepEqual(toolsFor({ TIPCODE_DESKTOP: "1", TIPCODE_BROWSER_URL: "https://evil.test", TIPCODE_BROWSER_TOKEN: "x" }), ["browser_open"]);
  assert.deepEqual(toolsFor(chan), []);
  assert.deepEqual(toolsFor({ ...chan, TIPCODE_DESKTOP: "1", TIPCODE_SUBAGENT: "1" }), []);
  const all = toolsFor({ ...chan, TIPCODE_DESKTOP: "1" });
  for (const name of ["browser_open", "browser_snapshot", "browser_click", "browser_type", "browser_eval", "browser_screenshot", "browser_console", "browser_network", "browser_inspect", "browser_nav", "browser_cdp"]) {
    assert.ok(all.includes(name), name);
  }
});

test("every tool turns its arguments into one control operation, or says what is missing", () => {
  const body = (name: string, params: Record<string, unknown>) => CONTROL_SPECS.find((s) => s.name === name)!.body(params, tempDir("cwd"));
  assert.deepEqual(body("browser_snapshot", {}), { op: "snapshot" });
  assert.deepEqual(body("browser_click", { ref: "e3" }), { op: "click", ref: "e3" });
  assert.deepEqual(body("browser_click", { x: 10, y: 20 }), { op: "click", x: 10, y: 20 });
  assert.throws(() => body("browser_click", {}), /ref/);
  assert.deepEqual(body("browser_type", { ref: "e1", text: "hi", submit: true }), { op: "type", ref: "e1", text: "hi", submit: true });
  assert.deepEqual(body("browser_type", { key: "Enter" }), { op: "key", key: "Enter" });
  assert.throws(() => body("browser_type", { ref: "e1" }), /text/);
  assert.deepEqual(body("browser_scroll", { dy: 300 }), { op: "scroll", dy: 300 });
  assert.throws(() => body("browser_scroll", {}), /ref/);
  assert.deepEqual(body("browser_eval", { expression: "1+1" }), { op: "eval", expression: "1+1" });
  assert.throws(() => body("browser_eval", { expression: "  " }), /expression/);
  assert.deepEqual(body("browser_screenshot", { fullPage: true }), { op: "screenshot", fullPage: true });
  assert.deepEqual(body("browser_console", {}), { op: "console", clear: false });
  assert.deepEqual(body("browser_network", { clear: true }), { op: "network", clear: true });
  assert.deepEqual(body("browser_inspect", { selector: "#a" }), { op: "inspect", selector: "#a" });
  assert.deepEqual(body("browser_nav", { url: "http://localhost:3000" }), { op: "open", url: "http://localhost:3000/" });
  assert.deepEqual(body("browser_nav", { action: "back" }), { op: "nav", action: "back" });
  assert.throws(() => body("browser_nav", { url: "javascript:alert(1)" }), /Only|not allowed/);
  assert.throws(() => body("browser_nav", { url: "file:///etc/passwd" }), Error);
  assert.throws(() => body("browser_nav", {}), /url/);
  assert.deepEqual(body("browser_cdp", { method: "DOM.getDocument" }), { op: "cdp", method: "DOM.getDocument", params: {} });
});

test("reading tools run in every mode; acting tools ask unless the mode is auto", () => {
  const run = (mode: "ask" | "accept-edits" | "auto", tool: string) => decide(tool, {}, { mode, cwd: "/p", home: "/h" });
  for (const mode of ["ask", "accept-edits", "auto"] as const) {
    for (const tool of ["browser_snapshot", "browser_screenshot", "browser_console", "browser_network", "browser_inspect", "browser_scroll"]) {
      assert.deepEqual(run(mode, tool), { kind: "allow" }, `${mode} ${tool}`);
    }
  }
  for (const tool of ["browser_click", "browser_type", "browser_eval", "browser_nav", "browser_cdp", "browser_open"]) {
    assert.deepEqual(run("ask", tool), { kind: "ask", why: "tool" }, tool);
    assert.deepEqual(run("accept-edits", tool), { kind: "ask", why: "tool" }, tool);
    assert.deepEqual(run("auto", tool), { kind: "allow" }, tool);
  }
});

function gateway(script: unknown[][]): Handler {
  let n = 0;
  return (req, res) => {
    if (req.url === "/v1/models") return json(res, 200, { object: "list", data: [FREE_MODEL] });
    if (req.url === "/v1/chat/completions") return sse(res, script[Math.min(n++, script.length - 1)] ?? textReply("(no script)"));
    json(res, 404, {});
  };
}

function agentDirIn(dir: string): string {
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 } }));
  return join(dir, "agent");
}

test("rpc: the real program offers the tools, reads the page, returns a picture, passes errors on and keeps the token out of results", async () => {
  const dir = tempDir("browser-control-rpc");
  const agentDir = agentDirIn(dir);
  const c = await control((b) => {
    switch (b.op) {
      case "snapshot":
        return ok("url: http://localhost:3000/\ntitle: Demo\n\n[e1] button \"Go\"");
      case "screenshot":
        return ok("screenshot of the visible part", { data: Buffer.from("fake png").toString("base64"), mimeType: "image/png" });
      case "click":
        return { body: { ok: false, error: "no page open; use browser_open first" } };
      case "open":
        return ok("opened http://localhost:3000/\ntitle: Demo");
      default:
        return ok("done");
    }
  });
  const api = await mockApi(
    gateway([
      toolReply("browser_open", { target: "http://localhost:3000" }, "c1"),
      toolReply("browser_snapshot", {}, "c2"),
      toolReply("browser_screenshot", {}, "c3"),
      toolReply("browser_click", { ref: "e1" }, "c4"),
      textReply("Done."),
    ]),
  );
  const rpc = new RpcProc(["--model", "tipcode/free", "--permission-mode", "auto"], {
    api: api.url,
    agentDir,
    cwd: dir,
    env: { TIPCODE_DESKTOP: "1", TIPCODE_BROWSER_URL: c.url, TIPCODE_BROWSER_TOKEN: TOKEN },
  });
  try {
    await rpc.call({ type: "prompt", message: "test the page" });
    await rpc.waitFor((r) => r.type === "agent_settled", 40_000);
    const ends = rpc.records.filter((r) => r.type === "tool_execution_end");
    const by = (name: string) => ends.find((r) => r.toolName === name)!;
    assert.equal(by("browser_open").isError, false);
    assert.match(by("browser_open").result.content[0].text, /opened http:\/\/localhost:3000/);
    assert.equal(by("browser_open").result.details.kind, "browser_open", "the window still reads the details");
    assert.match(by("browser_snapshot").result.content[0].text, /\[e1\] button "Go"/);
    assert.equal(by("browser_screenshot").result.content[1].type, "image");
    assert.equal(by("browser_screenshot").result.content[1].mimeType, "image/png");
    assert.equal(by("browser_click").isError, true);
    assert.match(by("browser_click").result.content[0].text, /no page open; use browser_open first/);
    assert.deepEqual(
      c.requests.map((r) => r.body.op),
      ["open", "snapshot", "screenshot", "click"],
    );
    assert.ok(c.requests.every((r) => r.auth === `Bearer ${TOKEN}`));
    for (const r of rpc.records) assert.ok(!JSON.stringify(r).includes(TOKEN), "the token is never in an event");
    assert.ok(!JSON.stringify(rpc.records).includes(c.url), "the control address is never in an event");
  } finally {
    await rpc.stop();
    await api.close();
    await c.close();
  }
});

test("rpc: without the channel there are no page tools; in plan mode acting is refused and reading works", async () => {
  const dir = tempDir("browser-control-plan");
  const agentDir = agentDirIn(dir);
  const c = await control(() => ok("outline"));
  const api = await mockApi(gateway([toolReply("browser_snapshot", {}, "p1"), toolReply("browser_click", { ref: "e1" }, "p2"), toolReply("browser_open", { target: "http://localhost:3000" }, "p3"), textReply("Plan done.")]));
  const rpc = new RpcProc(["--model", "tipcode/free", "--permission-mode", "auto", "--plan"], {
    api: api.url,
    agentDir,
    cwd: dir,
    env: { TIPCODE_DESKTOP: "1", TIPCODE_BROWSER_URL: c.url, TIPCODE_BROWSER_TOKEN: TOKEN },
  });
  try {
    await rpc.call({ type: "prompt", message: "look" });
    // Plan mode asks for approval before it settles, so the run is over at agent_end.
    await rpc.waitFor((r) => r.type === "agent_end", 40_000);
    const ends = rpc.records.filter((r) => r.type === "tool_execution_end");
    assert.equal(ends.find((r) => r.toolName === "browser_snapshot")?.isError, false);
    for (const name of ["browser_click", "browser_open"]) {
      const e = ends.find((r) => r.toolName === name);
      assert.equal(e?.isError, true, name);
      assert.match(e?.result.content[0].text, /Plan mode is on/);
    }
    assert.deepEqual(
      c.requests.map((r) => r.body.op),
      ["snapshot"],
      "nothing but the read reached the window",
    );
  } finally {
    await rpc.stop();
    await api.close();
    await c.close();
  }

  const api2 = await mockApi(gateway([toolReply("browser_snapshot", {}, "n1"), textReply("ok")]));
  const rpc2 = new RpcProc(["--model", "tipcode/free"], { api: api2.url, agentDir, cwd: dir, env: { TIPCODE_DESKTOP: "1" } });
  try {
    await rpc2.call({ type: "prompt", message: "look" });
    await rpc2.waitFor((r) => r.type === "agent_settled", 40_000);
    const e = rpc2.records.find((r) => r.type === "tool_execution_end" && r.toolName === "browser_snapshot");
    assert.equal(e?.isError, true, "the tool is not registered without the channel");
  } finally {
    await rpc2.stop();
    await api2.close();
  }
});
