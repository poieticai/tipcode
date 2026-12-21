import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { execFileSync } from "node:child_process";

import { cliRoot, ensureBrand, json, mockApi, runCli, tempDir } from "./helpers.ts";

before(() => {
  ensureBrand();
});

test("tipcode login: shows the code, waits for approval, stores the key, and logout removes it", async () => {
  let polls = 0;
  const api = await mockApi((req, res) => {
    if (req.url === "/device/code") {
      assert.equal(req.method, "POST");
      assert.match(String(req.body.device_name), /\(\w+\)$/);
      return json(res, 200, {
        device_code: "dc_secret",
        user_code: "BCDF-GHJK",
        verification_uri: "https://tipcode.test/device",
        verification_uri_complete: "https://tipcode.test/device?code=BCDF-GHJK",
        expires_in: 600,
        interval: 1,
      });
    }
    if (req.url === "/device/token") {
      assert.equal(req.body.device_code, "dc_secret");
      polls += 1;
      if (polls < 2) return json(res, 400, { error: { code: "authorization_pending", message: "Waiting" } });
      return json(res, 200, { access_token: "tc_live_example_key", token_type: "bearer" });
    }
    json(res, 404, {});
  });
  const dir = tempDir("login");
  const agentDir = join(dir, "agent");
  try {
    const out = await runCli(["login", "--no-browser"], { api: api.url, agentDir, cwd: dir });
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /https:\/\/tipcode\.test\/device\?code=BCDF-GHJK/);
    assert.match(out.stdout, /BCDF-GHJK/);
    assert.match(out.stdout, /Signed in\./);
    const file = join(agentDir, "auth.json");
    const auth = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(auth.tipcode.type, "oauth");
    assert.equal(auth.tipcode.access, "tc_live_example_key");
    assert.ok(auth.tipcode.expires > Date.now() + 5 * 365 * 24 * 3600 * 1000);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);

    const bye = await runCli(["logout"], { api: api.url, agentDir, cwd: dir, lang: "tr" });
    assert.equal(bye.code, 0, bye.stderr);
    assert.match(bye.stdout, /Bu cihazda çıkış yapıldı/);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).tipcode, undefined);
  } finally {
    await api.close();
  }
});

test("tipcode login: a declined request fails with a clear message in the chosen language", async () => {
  const api = await mockApi((req, res) => {
    if (req.url === "/device/code") {
      return json(res, 200, { device_code: "dc", user_code: "BCDF-GHJK", verification_uri: "https://tipcode.test/device", verification_uri_complete: "https://tipcode.test/device?code=BCDF-GHJK", expires_in: 600, interval: 1 });
    }
    return json(res, 400, { error: { code: "access_denied", message: "declined" } });
  });
  const dir = tempDir("login-denied");
  try {
    const out = await runCli(["login", "--no-browser"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir, lang: "de" });
    assert.equal(out.code, 1);
    assert.match(out.stderr, /Die Anmeldeanfrage wurde abgelehnt/);
  } finally {
    await api.close();
  }
});

test("tipcode login --json: machine-readable events for the desktop app", async () => {
  let polls = 0;
  const api = await mockApi((req, res) => {
    if (req.url === "/device/code") {
      return json(res, 200, { device_code: "dc", user_code: "BCDF-GHJK", verification_uri: "https://tipcode.test/device", verification_uri_complete: "https://tipcode.test/device?code=BCDF-GHJK", expires_in: 600, interval: 1 });
    }
    polls += 1;
    return polls < 2 ? json(res, 400, { error: { code: "authorization_pending", message: "" } }) : json(res, 200, { access_token: "tc_live_desktop", token_type: "bearer" });
  });
  const dir = tempDir("login-json");
  try {
    const out = await runCli(["login", "--json"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir, stdin: null });
    assert.equal(out.code, 0, out.stderr);
    const events = out.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(events.map((e) => e.event), ["code", "done"]);
    assert.equal(events[0].user_code, "BCDF-GHJK");
    assert.equal(events[0].url, "https://tipcode.test/device?code=BCDF-GHJK");
    assert.equal(JSON.parse(readFileSync(join(dir, "agent", "auth.json"), "utf8")).tipcode.access, "tc_live_desktop");
  } finally {
    await api.close();
  }
});

test("tipcode login --json: closing stdin cancels the request", async () => {
  const api = await mockApi((req, res) => {
    if (req.url === "/device/code") {
      return json(res, 200, { device_code: "dc", user_code: "BCDF-GHJK", verification_uri: "https://tipcode.test/device", verification_uri_complete: "https://tipcode.test/device?code=BCDF-GHJK", expires_in: 600, interval: 30 });
    }
    return json(res, 400, { error: { code: "authorization_pending", message: "" } });
  });
  const dir = tempDir("login-cancel");
  try {
    // stdin is closed straight away by runCli, which is exactly a cancel request.
    const out = await runCli(["login", "--json"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir });
    assert.equal(out.code, 130);
    const events = out.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(events.at(-1).event, "error");
    assert.equal(events.at(-1).reason, "cancelled");
  } finally {
    await api.close();
  }
});

test("tipcode usage --json: reports the plan, or that nobody is signed in", async () => {
  const api = await mockApi((req, res) => {
    if (req.url === "/v1/usage") {
      return req.headers.authorization === "Bearer tc_live_ok"
        ? json(res, 200, { account_status: "active", plan: null, limits: null })
        : json(res, 401, { error: { code: "invalid_api_key", message: "no" } });
    }
    json(res, 404, {});
  });
  const dir = tempDir("usage-json");
  try {
    const none = await runCli(["usage", "--json"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir });
    assert.equal(none.code, 1);
    assert.equal(JSON.parse(none.stdout).error.code, "not_signed_in");

    mkdirSync(join(dir, "agent"), { recursive: true });
    writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_ok", refresh: "tc_live_ok", expires: Date.now() + 1e12 } }));
    const ok = await runCli(["usage", "--json"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir });
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).account_status, "active");

    writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "tc_live_revoked", refresh: "x", expires: Date.now() + 1e12 } }));
    const revoked = await runCli(["usage", "--json"], { api: api.url, agentDir: join(dir, "agent"), cwd: dir });
    assert.equal(revoked.code, 1);
    assert.equal(JSON.parse(revoked.stdout).error.code, "not_signed_in");
  } finally {
    await api.close();
  }
});
