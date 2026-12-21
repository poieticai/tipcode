import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";

import { signedVersion, verifySignature } from "../src/minisign.ts";
import {
  RELEASE_PUBKEY,
  allowedUrl,
  checkSigned,
  compareVersions,
  globalPrefix,
  installTarball,
  installUpdate,
  interactiveStart,
  parseManifest,
  planStartup,
  readCache,
  updatesApply,
  updatesOff,
  withLock,
  writeCache,
  type Manifest,
} from "../src/update.ts";
import { ensureBrand, json, mockApi, runCli, tempDir } from "./helpers.ts";

before(() => {
  ensureBrand();
});

// ------------------------------------------------------------------ a test release key in Tauri's format

interface TestKey {
  pub: string;
  privateKey: KeyObject;
  keyId: Buffer;
}

function testKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const keyId = randomBytes(8);
  const line = Buffer.concat([Buffer.from("Ed", "latin1"), keyId, x]).toString("base64");
  const file = `untrusted comment: minisign public key: ${keyId.toString("hex").toUpperCase()}\n${line}\n`;
  return { pub: Buffer.from(file).toString("base64"), privateKey, keyId };
}

/** What `tauri signer sign --app-version` writes: base64 of a minisign file over the BLAKE2b-512 of the data. */
function testSign(data: Buffer, key: TestKey, trusted: string): string {
  const signature = sign(null, createHash("blake2b512").update(data).digest(), key.privateKey);
  const sigLine = Buffer.concat([Buffer.from("ED", "latin1"), key.keyId, signature]).toString("base64");
  const global = sign(null, Buffer.concat([signature, Buffer.from(trusted)]), key.privateKey).toString("base64");
  return Buffer.from(`untrusted comment: signature from tauri secret key\n${sigLine}\ntrusted comment: ${trusted}\n${global}\n`).toString("base64");
}

const comment = (version: string, file = `tipcode-cli-${version}.tgz`) => `timestamp:1797506157\tfile:${file}\tversion:${version}`;

// ------------------------------------------------------------------ signatures

test("a Tauri signature is verified, and any change to the file, comment or key is refused", () => {
  const key = testKey();
  const data = Buffer.from("release bytes");
  const sig = testSign(data, key, comment("1.2.3"));
  const trusted = verifySignature(data, sig, key.pub);
  assert.equal(signedVersion(trusted), "1.2.3");

  assert.throws(() => verifySignature(Buffer.from("release bytez"), sig, key.pub), /does not match/);
  assert.throws(() => verifySignature(data, sig, testKey().pub), /different key/);
  // Changing the trusted comment (for example the version) breaks the global signature.
  const text = Buffer.from(sig, "base64").toString("utf8").replace("version:1.2.3", "version:9.9.9");
  assert.throws(() => verifySignature(data, Buffer.from(text).toString("base64"), key.pub), /trusted comment was changed/);
  assert.throws(() => verifySignature(data, "bm90IGEgc2lnbmF0dXJl", key.pub), /minisign format/);
});

test("the built-in release key is a minisign Ed25519 key", () => {
  const text = Buffer.from(RELEASE_PUBKEY, "base64").toString("utf8");
  assert.match(text, /^untrusted comment: minisign public key: [0-9A-F]{16}\nRW/);
});

test("a download must be signed for exactly the announced version", () => {
  const key = testKey();
  const data = Buffer.from("tarball");
  const m = (version: string, trustedVersion: string): Manifest => ({ version, url: "https://x.test/a.tgz", signature: testSign(data, key, comment(trustedVersion)) });
  assert.doesNotThrow(() => checkSigned(data, m("1.2.3", "1.2.3"), key.pub));
  assert.throws(() => checkSigned(data, m("1.2.4", "1.2.3"), key.pub), /signature is for version 1\.2\.3, not 1\.2\.4/);
  const unbound: Manifest = { version: "1.2.3", url: "https://x.test/a.tgz", signature: testSign(data, key, "timestamp:1\tfile:a.tgz") };
  assert.throws(() => checkSigned(data, unbound, key.pub), /\(none\)/);
  assert.throws(() => checkSigned(Buffer.from("other"), m("1.2.3", "1.2.3"), key.pub), /not signed by Tipcode/);
});

// ------------------------------------------------------------------ versions, manifest, environment

test("versions compare like semver", () => {
  assert.ok(compareVersions("0.1.1", "0.1.0") > 0);
  assert.ok(compareVersions("0.2.0", "0.10.0") < 0);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), 0);
  assert.ok(compareVersions("1.0.0", "1.0.0-rc.1") > 0);
  assert.ok(compareVersions("1.0.0-rc.2", "1.0.0-rc.10") < 0);
  assert.ok(compareVersions("1.0.0-alpha", "1.0.0-alpha.1") < 0);
  assert.ok(compareVersions("1.0.0-alpha.1", "1.0.0-beta") < 0);
  assert.throws(() => compareVersions("1.0", "1.0.0"));
});

test("the manifest needs a version, an https address and a signature", () => {
  const sig = "x".repeat(60);
  assert.deepEqual(parseManifest({ version: "v0.2.0", url: "https://tipcode.dev/releases/cli/tipcode-cli-0.2.0.tgz", signature: sig, notes: " n ", extra: 1 }), {
    version: "0.2.0",
    url: "https://tipcode.dev/releases/cli/tipcode-cli-0.2.0.tgz",
    signature: sig,
    notes: "n",
  });
  assert.throws(() => parseManifest({ version: "0.2", url: "https://a.test/x", signature: sig }), /version/);
  assert.throws(() => parseManifest({ version: "0.2.0", url: "http://tipcode.dev/x.tgz", signature: sig }), /https/);
  assert.throws(() => parseManifest({ version: "0.2.0", url: "https://a.test/x", signature: "" }), /signature/);
  assert.equal(allowedUrl("http://127.0.0.1:9/x"), true);
  assert.equal(allowedUrl("http://localhost/x"), true);
  assert.equal(allowedUrl("file:///etc/passwd"), false);
});

test("the switches: TIPCODE_NO_UPDATE, CI, the desktop app, subagents and a just-updated copy", () => {
  assert.equal(updatesOff({ TIPCODE_NO_UPDATE: "1" }), true);
  assert.equal(updatesOff({ TIPCODE_NO_UPDATE: "0" }), false);
  assert.equal(updatesOff({ TIPCODE_NO_UPDATE: "" }), false);
  assert.equal(updatesOff({}), false);
  assert.equal(updatesApply({}), true);
  assert.equal(updatesApply({ TIPCODE_NO_UPDATE: "yes" }), false);
  assert.equal(updatesApply({ CI: "1" }), false);
  assert.equal(updatesApply({ TIPCODE_DESKTOP: "1" }), false);
  assert.equal(updatesApply({ TIPCODE_SUBAGENT: "1" }), false);
  assert.equal(updatesApply({ TIPCODE_UPDATED_FROM: "0.1.0" }), false);
});

test("only an interactive terminal session installs at start-up", () => {
  assert.equal(interactiveStart([], {}, true, true), true);
  assert.equal(interactiveStart(["--model", "x"], {}, true, true), true);
  assert.equal(interactiveStart([], {}, false, true), false);
  assert.equal(interactiveStart([], {}, true, false), false);
  for (const a of ["-p", "--print", "--mode=rpc", "--help", "--version"]) assert.equal(interactiveStart([a], {}, true, true), false, a);
  assert.equal(interactiveStart([], { TIPCODE_DESKTOP: "1" }, true, true), false);
});

test("a global npm install is recognised on every system, other copies are not", () => {
  assert.equal(globalPrefix("/usr/lib/node_modules/@tipcode/cli", "linux"), "/usr");
  assert.equal(globalPrefix("/home/a/.nvm/versions/node/v22.19.0/lib/node_modules/@tipcode/cli", "linux"), "/home/a/.nvm/versions/node/v22.19.0");
  assert.equal(globalPrefix("/opt/homebrew/lib/node_modules/@tipcode/cli", "darwin"), "/opt/homebrew");
  assert.equal(globalPrefix("/lib/node_modules/@tipcode/cli", "linux"), "/");
  assert.equal(globalPrefix("C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@tipcode\\cli", "win32"), "C:\\Users\\a\\AppData\\Roaming\\npm");
  assert.equal(globalPrefix("/home/a/tipcode/apps/cli", "linux"), null, "a checkout");
  assert.equal(globalPrefix("/home/a/.npm/_npx/1234/node_modules/@tipcode/cli", "linux"), null, "npx");
  assert.equal(globalPrefix("C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\12\\node_modules\\@tipcode\\cli", "win32"), null, "npx");
  assert.equal(globalPrefix("/home/a/project/node_modules/@tipcode/cli", "linux"), null, "a local dependency");
  assert.equal(globalPrefix("/opt/Tipcode/resources/cli", "linux"), null, "the desktop app's copy");
});

test("start-up decides from the saved answer only", () => {
  const now = 1_000_000_000_000;
  const latest: Manifest = { version: "0.2.0", url: "https://a.test/x.tgz", signature: "s".repeat(60) };
  const base = { current: "0.1.0", now, globalInstall: true, autoUpdate: true, interactive: true };
  assert.deepEqual(planStartup({ ...base, cache: {} }), { refresh: true });
  assert.deepEqual(planStartup({ ...base, cache: { checkedAt: now - 60_000 } }), { refresh: false });
  assert.deepEqual(planStartup({ ...base, cache: { checkedAt: now - 13 * 3600_000 } }), { refresh: true });
  assert.deepEqual(planStartup({ ...base, cache: { checkedAt: now + 3600_000 } }), { refresh: true }, "a clock that went back");
  assert.deepEqual(planStartup({ ...base, cache: { checkedAt: now, latest } }), { refresh: false, install: latest });
  assert.deepEqual(planStartup({ ...base, current: "0.2.0", cache: { checkedAt: now, latest } }), { refresh: false });
  assert.deepEqual(planStartup({ ...base, current: "0.3.0", cache: { checkedAt: now, latest } }), { refresh: false }, "never a downgrade");
  assert.deepEqual(planStartup({ ...base, interactive: false, cache: { checkedAt: now, latest } }), { refresh: false });
  assert.deepEqual(planStartup({ ...base, autoUpdate: false, cache: { checkedAt: now, latest } }), { refresh: false, notify: latest });
  assert.deepEqual(planStartup({ ...base, globalInstall: false, cache: { checkedAt: now, latest } }), { refresh: false, notify: latest });
  const failed = { checkedAt: now, latest, failedVersion: "0.2.0", failedAt: now - 3600_000 };
  assert.deepEqual(planStartup({ ...base, cache: failed }), { refresh: false, notify: latest }, "no retry loop after a failure");
  assert.deepEqual(planStartup({ ...base, cache: { ...failed, failedAt: now - 25 * 3600_000 } }), { refresh: false, install: latest });
});

test("the saved answer survives damage and one update holds the lock", async () => {
  const dir = tempDir("update-cache");
  assert.deepEqual(readCache(dir), {});
  writeFileSync(join(dir, "update.json"), "{nope");
  assert.deepEqual(readCache(dir), {});
  writeFileSync(join(dir, "update.json"), JSON.stringify({ checkedAt: 5, latest: { version: "bad" } }));
  assert.deepEqual(readCache(dir), { checkedAt: 5 });
  writeCache({ failedVersion: "1.0.0", failedAt: 7 }, dir);
  assert.deepEqual(writeCache({ failedVersion: undefined, failedAt: undefined }, dir), { checkedAt: 5, failedVersion: undefined, failedAt: undefined });
  assert.deepEqual(readCache(dir), { checkedAt: 5 });

  let inner: boolean | undefined;
  const outer = await withLock(dir, async () => {
    inner = await withLock(dir, async () => {});
  });
  assert.equal(outer, true);
  assert.equal(inner, false);
  assert.equal(await withLock(dir, async () => {}), true, "released afterwards");
});

// ------------------------------------------------------------------ installing with the real npm (offline)

/** A tiny package with the CLI's name and no dependencies, packed with `npm pack`. */
function tinyTarball(version: string): string {
  const dir = tempDir("tiny-pkg");
  const pkg = join(dir, "pkg");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@tipcode/cli", version, bin: { tipcode: "dist/bin.js" } }));
  writeFileSync(join(pkg, "dist", "bin.js"), `#!/usr/bin/env node\nconsole.log("tiny ${version}");\n`);
  const npmCli = join(process.execPath, "..", process.platform === "win32" ? "" : "..", process.platform === "win32" ? "node_modules" : "lib/node_modules", "npm", "bin", "npm-cli.js");
  const out = existsSync(npmCli)
    ? execFileSync(process.execPath, [npmCli, "pack", "--silent", "--pack-destination", dir], { cwd: pkg, encoding: "utf8" })
    : execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--silent", "--pack-destination", dir], { cwd: pkg, encoding: "utf8", shell: process.platform === "win32" });
  return join(dir, out.trim().split(/\r?\n/).pop() ?? "");
}

function installedVersion(prefix: string): string | undefined {
  for (const p of [join(prefix, "lib", "node_modules", "@tipcode", "cli", "package.json"), join(prefix, "node_modules", "@tipcode", "cli", "package.json")]) {
    if (existsSync(p)) return (JSON.parse(readFileSync(p, "utf8")) as { version: string }).version;
  }
  return undefined;
}

test("a signed release is downloaded, checked and installed into the global prefix; a forged one is not", async () => {
  const key = testKey();
  const good = readFileSync(tinyTarball("9.9.9"));
  const forged = readFileSync(tinyTarball("9.9.8"));
  const api = await mockApi((req, res) => {
    res.statusCode = 200;
    res.end(req.url === "/good.tgz" ? good : forged);
  });
  try {
    const prefix = tempDir("prefix");
    const env = { ...process.env, TIPCODE_UPDATE_PUBKEY: key.pub };
    // Signed over the good bytes, served the forged ones.
    const forgedManifest: Manifest = { version: "9.9.9", url: `${api.url}/forged.tgz`, signature: testSign(good, key, comment("9.9.9")) };
    await assert.rejects(installUpdate(forgedManifest, prefix, env), /not signed by Tipcode/);
    assert.equal(installedVersion(prefix), undefined, "nothing was installed");

    await installUpdate({ ...forgedManifest, url: `${api.url}/good.tgz` }, prefix, env);
    assert.equal(installedVersion(prefix), "9.9.9");
  } finally {
    await api.close();
  }
});

test("npm's failure is reported", () => {
  const prefix = tempDir("prefix-bad");
  const bogus = join(tempDir("bogus"), "nothing.tgz");
  writeFileSync(bogus, "not a tarball");
  assert.throws(() => installTarball(bogus, prefix), /npm install failed/);
});

// ------------------------------------------------------------------ the real program

test("`tipcode update --check` and `tipcode update` ask the release server", async () => {
  const key = testKey();
  const data = Buffer.from("x");
  let served: unknown = { version: "99.0.0", url: "https://tipcode.dev/releases/cli/tipcode-cli-99.0.0.tgz", signature: testSign(data, key, comment("99.0.0")) };
  const api = await mockApi((req, res) => (req.url === "/cli/latest.json" ? json(res, 200, served) : json(res, 404, {})));
  try {
    const cwd = tempDir("update-cwd");
    const agentDir = join(cwd, "agent");
    const env = { TIPCODE_NO_UPDATE: "", TIPCODE_UPDATE_URL: `${api.url}/cli/latest.json`, TIPCODE_UPDATE_PUBKEY: key.pub };
    let r = await runCli(["update", "--check"], { api: api.url, agentDir, cwd, env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Tipcode 99\.0\.0 is available/);
    assert.equal(readCache(agentDir).latest?.version, "99.0.0", "the answer is saved for start-up");

    // The test build runs from the checkout, not from a global install: it says how to install by hand.
    r = await runCli(["update"], { api: api.url, agentDir, cwd, env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot update itself.*npm install -g https:\/\/tipcode\.dev\/releases\/cli\/tipcode-cli-99\.0\.0\.tgz/s);

    // The test build has no package.json next to it, so it counts as 0.0.0.
    served = { ...(served as object), version: "0.0.0" };
    r = await runCli(["update"], { api: api.url, agentDir, cwd, env });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /is the latest version/);

    r = await runCli(["update"], { api: api.url, agentDir, cwd, env: { ...env, TIPCODE_NO_UPDATE: "1" } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /turned off/);
    assert.equal(api.seen.length, 3, "TIPCODE_NO_UPDATE makes no request");

    served = { version: "1.0.0", url: "http://evil.test/x.tgz", signature: "s".repeat(60) };
    r = await runCli(["update"], { api: api.url, agentDir, cwd, env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Could not check for updates: .*https/);
  } finally {
    await api.close();
  }
});

test("start-up refreshes a stale answer in the background without waiting for it", async () => {
  const key = testKey();
  const manifest = { version: "99.0.0", url: "https://tipcode.dev/releases/cli/tipcode-cli-99.0.0.tgz", signature: testSign(Buffer.from("x"), key, comment("99.0.0")) };
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const api = await mockApi(async (req, res) => {
    if (req.url === "/cli/latest.json") {
      // The release server is slow: the program must not wait for it.
      await held;
      return json(res, 200, manifest);
    }
    json(res, 404, {});
  });
  try {
    const cwd = tempDir("refresh-cwd");
    const agentDir = join(cwd, "agent");
    const env = { TIPCODE_NO_UPDATE: "", CI: "", TIPCODE_UPDATE_URL: `${api.url}/cli/latest.json` };
    // `--help` exits right away; the refresh it started keeps running on its own.
    const r = await runCli(["--help"], { api: api.url, agentDir, cwd, env, timeoutMs: 30_000 });
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /99\.0\.0/);
    const deadline = Date.now() + 15_000;
    while (!api.seen.some((s) => s.url === "/cli/latest.json") && Date.now() < deadline) await new Promise((res) => setTimeout(res, 100));
    assert.ok(api.seen.some((s) => s.url === "/cli/latest.json"), "the background refresh asked the server");
    release();
    while (readCache(agentDir).latest?.version !== "99.0.0" && Date.now() < deadline) await new Promise((res) => setTimeout(res, 100));
    assert.equal(readCache(agentDir).latest?.version, "99.0.0");
    assert.ok(readdirSync(agentDir).includes("update.json"));
  } finally {
    release();
    await api.close();
  }
});
