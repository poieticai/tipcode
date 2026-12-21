import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { byokCommand, byokKeyCommand } from "../src/byok.ts";
import { findProvider, savedProviders } from "../src/byok-keys.ts";
import { BYOK_PATCHES, patchSource } from "../src/engine-patches.ts";
import { byokEnabled, readSettings, settingsPath } from "../src/settings.ts";
import { ensureBrand, FREE_MODEL, json, mockApi, RpcProc, runCli, tempDir } from "./helpers.ts";

before(() => {
  ensureBrand();
});

const engineDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const runtimeFile = join(engineDist, "core", "model-runtime.js");

test("BYOK patches match the installed engine exactly once and keep only OpenRouter and OpenCode", () => {
  for (const patch of BYOK_PATCHES) {
    const file = join(engineDist, patch.file.replace("/@earendil-works/pi-coding-agent/dist/", ""));
    const source = readFileSync(file, "utf8");
    assert.notEqual(patchSource(pathToFileURL(file).href, source, true), source, patch.file);
  }
  const patched = patchSource(pathToFileURL(runtimeFile).href, readFileSync(runtimeFile, "utf8"), true);
  assert.ok(patched.includes('builtinProviderCatalog.builtinProviders().filter((provider) => ["openrouter","opencode","opencode-go"].includes(provider.id))'), "only the supported providers stay");
  assert.ok(!patched.includes("googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT)"), "subscription sign-ins are hidden");
});

test("the setting and TIPCODE_BYOK decide the mode; the environment wins", () => {
  const dir = tempDir("byok-setting");
  assert.equal(byokEnabled({}, dir), false, "off by default");
});

test("tipcode byok on/off/status saves the setting and rejects anything else", async () => {
  const dir = tempDir("byok-cli");
  const agentDir = join(dir, "agent");
  const api = await mockApi((_req, res) => json(res, 404, {}));
  try {
    const run = (...args: string[]) => runCli(["byok", ...args], { api: api.url, agentDir, cwd: dir });
    assert.match((await run()).stdout, /Own keys are off/);
    const on = await run("on");
    assert.equal(on.code, 0);
    assert.match(on.stdout, /Own keys are on\. Add a key with: tipcode byok key openrouter/);
    assert.equal(readSettings(agentDir).byok, true);
    assert.ok(existsSync(settingsPath(agentDir)));
    assert.match((await run("status")).stdout, /Own keys are on/);
    assert.match((await run("off")).stdout, /Own keys are off/);
    assert.equal(readSettings(agentDir).byok, undefined);
    const bad = await run("maybe");
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Usage: tipcode byok/);
  } finally {
    await api.close();
  }
});

test("environment override beats the saved setting", () => {
  const dir = tempDir("byok-env");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tipcode.json"), JSON.stringify({ byok: true }));
  assert.equal(byokEnabled({}, dir), true);
  assert.equal(byokEnabled({ TIPCODE_BYOK: "0" }, dir), false);
  assert.equal(byokEnabled({ TIPCODE_BYOK: "true" }, tempDir("byok-env2")), true);
});

async function providersWithKeys(byok: boolean): Promise<string[]> {
  const api = await mockApi((req, res) => (req.url === "/v1/models" ? json(res, 200, { object: "list", data: [FREE_MODEL] }) : json(res, 404, {})));
  const dir = tempDir("byok-rpc");
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({
      tipcode: { type: "oauth", access: "tc_live_test_key", refresh: "tc_live_test_key", expires: Date.now() + 1e12 },
      anthropic: { type: "api_key", key: "sk-ant-test" },
      openrouter: { type: "api_key", key: "sk-or-test" },
      opencode: { type: "api_key", key: "oc-test" },
    }),
  );
  if (byok) writeFileSync(join(agentDir, "tipcode.json"), JSON.stringify({ byok: true }));
  const rpc = new RpcProc(["--model", "tipcode/free"], { api: api.url, agentDir, cwd: dir });
  try {
    const models = await rpc.call({ type: "get_available_models" });
    assert.equal(models.success, true, JSON.stringify(models));
    return [...new Set<string>(models.data.models.map((m: any) => m.provider as string))].sort();
  } finally {
    await rpc.stop();
    await api.close();
  }
}

test("saved provider keys are ignored unless BYOK is on, and then only OpenRouter and OpenCode bring models", async () => {
  assert.deepEqual(await providersWithKeys(false), ["tipcode"]);
  const on = await providersWithKeys(true);
  assert.ok(on.includes("tipcode") && on.includes("openrouter") && on.includes("opencode"), on.join());
  assert.ok(!on.includes("anthropic"), "a provider that is not supported stays hidden even with a key");
  assert.ok(!on.includes("radius"), "the engine's paid service stays hidden");
});

test("tipcode byok key saves the key for the engine, keeps other entries, locks the file and turns BYOK on", async () => {
  const dir = tempDir("byok-key");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ tipcode: { type: "oauth", access: "a", refresh: "a", expires: 1 } }), { mode: 0o644 });
  const ask: string[] = [];
  const out = await byokKeyCommand("OpenRouter", { dir, env: {}, lang: "en", read: async (prompt) => (ask.push(prompt), "sk-or-v1-abc123") });
  assert.equal(out.ok, true, out.message);
  assert.match(out.message, /OpenRouter key saved/);
  assert.match(ask[0] ?? "", /OpenRouter API key/);
  const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
  assert.deepEqual(auth.openrouter, { type: "api_key", key: "sk-or-v1-abc123" });
  assert.equal(auth.tipcode.access, "a", "other entries are kept");
  if (process.platform !== "win32") assert.equal(statSync(join(dir, "auth.json")).mode & 0o777, 0o600);
  assert.equal(readSettings(dir).byok, true);
  assert.deepEqual(savedProviders(dir).map((p) => p.id), ["openrouter"]);
  assert.equal(findProvider("zen")?.id, "opencode");
  assert.ok(!byokCommand("status", {}, "en", dir).message.includes("sk-or"), "status never shows a key");
  assert.match(byokCommand("status", {}, "en", dir).message, /Saved keys: OpenRouter/);
  assert.match(byokCommand("remove openrouter", {}, "en", dir).message, /OpenRouter key removed/);
  assert.match(byokCommand("remove openrouter", {}, "en", dir).message, /No OpenRouter key/);
  assert.equal(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")).openrouter, undefined);
});

test("tipcode byok key refuses bad input and never overwrites a broken auth file", async () => {
  const dir = tempDir("byok-key-bad");
  mkdirSync(dir, { recursive: true });
  const read = (v: string) => async () => v;
  assert.equal((await byokKeyCommand("nope", { dir, lang: "en", read: read("x") })).ok, false);
  assert.match((await byokKeyCommand("nope", { dir, lang: "en", read: read("x") })).message, /openrouter, opencode, opencode-go/);
  assert.match((await byokKeyCommand("openrouter", { dir, lang: "en", read: read("   ") })).message, /No key was given/);
  assert.match((await byokKeyCommand("openrouter", { dir, lang: "en", read: read("two words") })).message, /does not look like a key/);
  assert.equal(existsSync(join(dir, "auth.json")), false, "nothing is written for bad input");
  assert.equal(readSettings(dir).byok, undefined);
  writeFileSync(join(dir, "auth.json"), "{ not json");
  const broken = await byokKeyCommand("opencode", { dir, lang: "en", read: read("oc-key") });
  assert.equal(broken.ok, false);
  assert.equal(readFileSync(join(dir, "auth.json"), "utf8"), "{ not json", "the unreadable file is left as it was");
  assert.equal(readSettings(dir).byok, undefined);
  // A key typed into the in-session command would stay in the input history, so it is refused there.
  assert.match(byokCommand("key openrouter sk-secret", {}, "en", dir).message, /tipcode byok key openrouter/);
  assert.ok(!byokCommand("key openrouter sk-secret", {}, "en", dir).message.includes("sk-secret"));
});

test("tipcode byok key reads the key from stdin when piped, and the key is never an argument", async () => {
  const dir = tempDir("byok-key-cli");
  const agentDir = join(dir, "agent");
  const api = await mockApi((_req, res) => json(res, 404, {}));
  try {
    const run = (args: string[], stdin: string) => runCli(args, { api: api.url, agentDir, cwd: dir, stdin });
    const ok = await run(["byok", "key", "opencode"], "oc-secret-123\n");
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /OpenCode Zen key saved/);
    assert.ok(!ok.stdout.includes("oc-secret-123") && !ok.stderr.includes("oc-secret-123"), "the key is never echoed");
    assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")).opencode, { type: "api_key", key: "oc-secret-123" });
    assert.equal(readSettings(agentDir).byok, true);
    assert.match((await run(["byok", "status"], "")).stdout, /Saved keys: OpenCode Zen/);
    const empty = await run(["byok", "key", "openrouter"], "");
    assert.equal(empty.code, 2);
    assert.match(empty.stderr, /No key was given/);
    assert.equal((await run(["byok", "key", "bogus"], "x\n")).code, 2);
  } finally {
    await api.close();
  }
});

test("byok --json is what the desktop app uses: status, key from a stdin line, remove", async () => {
  const dir = tempDir("byok-json");
  const agentDir = join(dir, "agent");
  const api = await mockApi((_req, res) => json(res, 404, {}));
  try {
    const run = async (args: string[], stdin = "") => {
      const out = await runCli(["byok", ...args, "--json"], { api: api.url, agentDir, cwd: dir, stdin });
      return { code: out.code, body: JSON.parse(out.stdout.trim().split("\n").pop() ?? "{}"), raw: out.stdout + out.stderr };
    };
    const first = await run(["status"]);
    assert.equal(first.code, 0);
    assert.equal(first.body.byok, false);
    assert.deepEqual(first.body.providers.map((p: any) => [p.id, p.saved]), [["openrouter", false], ["opencode", false], ["opencode-go", false]]);
    const saved = await run(["key", "openrouter"], `${JSON.stringify({ key: "sk-or-json-1" })}\n`);
    assert.deepEqual(saved.body, { ok: true });
    assert.ok(!saved.raw.includes("sk-or-json-1"), "the key is never printed");
    assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")).openrouter, { type: "api_key", key: "sk-or-json-1" });
    const after = await run(["status"]);
    assert.equal(after.body.byok, true);
    assert.equal(after.body.providers.find((p: any) => p.id === "openrouter").saved, true);
    const bad = await run(["key", "openrouter"], `${JSON.stringify({ key: "two words" })}\n`);
    assert.equal(bad.code, 1);
    assert.equal(bad.body.ok, false);
    assert.equal((await run(["key", "openrouter"], "not json\n")).body.ok, false);
    assert.equal((await run(["key", "nope"], `${JSON.stringify({ key: "k" })}\n`)).body.ok, false);
    assert.deepEqual((await run(["remove", "openrouter"])).body, { ok: true });
    assert.equal((await run(["status"])).body.providers.find((p: any) => p.id === "openrouter").saved, false);
  } finally {
    await api.close();
  }
});
