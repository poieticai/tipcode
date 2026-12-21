import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import browser, { resolveBrowserTarget } from "../src/extensions/browser.ts";
import { tempDir } from "./helpers.ts";

function project(): { cwd: string; outside: string } {
  const root = tempDir("browser");
  const cwd = join(root, "project");
  const outside = join(root, "outside");
  mkdirSync(join(cwd, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(cwd, "index.html"), "<h1>hi</h1>");
  writeFileSync(join(cwd, "sub", "page.HTM"), "<h1>hi</h1>");
  writeFileSync(join(cwd, "notes.txt"), "x");
  writeFileSync(join(outside, "secret.html"), "<h1>secret</h1>");
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(join(outside, "secret.html"), join(cwd, "link.html"));
  symlinkSync(join(outside, "secret.txt"), join(cwd, "disguised.html"));
  symlinkSync(outside, join(cwd, "linkdir"));
  return { cwd, outside };
}

test("files inside the project open; the result carries the real path", () => {
  const { cwd } = project();
  const a = resolveBrowserTarget("index.html", cwd);
  assert.equal(a.kind, "browser_open");
  assert.ok("path" in a && a.path.endsWith("index.html"));
  assert.ok("path" in resolveBrowserTarget("./sub/page.HTM", cwd));
  assert.ok("path" in resolveBrowserTarget(join(cwd, "index.html"), cwd));
});

test("files outside the project, through symlinks, of other types or missing are refused", () => {
  const { cwd, outside } = project();
  for (const target of ["../outside/secret.html", join(outside, "secret.html"), "link.html", "linkdir/secret.html", "disguised.html", "notes.txt", "missing.html", "sub", "", "  "]) {
    assert.throws(() => resolveBrowserTarget(target, cwd), Error, target);
  }
});

test("http and https addresses are accepted; credentials, app origins, and other schemes are refused", () => {
  const { cwd } = project();
  for (const [target, href] of [
    ["http://localhost:3000", "http://localhost:3000/"],
    ["http://127.0.0.1:5173/app?x=1", "http://127.0.0.1:5173/app?x=1"],
    ["http://[::1]:8080/", "http://[::1]:8080/"],
    ["HTTP://LOCALHOST/", "http://localhost/"],
    ["https://localhost:3000", "https://localhost:3000/"],
    ["https://example.com/docs", "https://example.com/docs"],
    ["http://example.com", "http://example.com/"],
  ] as const) {
    const r = resolveBrowserTarget(target, cwd);
    assert.deepEqual(r, { kind: "browser_open", url: href });
  }
  for (const target of [
    "http://localhost:1420/",
    "http://127.0.0.1:1420/",
    "http://tauri.localhost/",
    "https://sub.tauri.localhost/",
    "http://ipc.localhost/",
    "http://asset.localhost/",
    "http://localhost@evil.com",
    "http://localhost:80@evil.com/",
    "http://user:pw@localhost/",
    "ftp://localhost/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<script>1</script>",
    "tauri://localhost",
  ]) {
    assert.throws(() => resolveBrowserTarget(target, cwd), Error, target);
  }
});

test("the tool exists only in the desktop app, and not in a subagent", () => {
  const names = (env: NodeJS.ProcessEnv): string[] => {
    const tools: string[] = [];
    browser({ registerTool: (t: { name: string }) => void tools.push(t.name) } as unknown as ExtensionAPI, env);
    return tools;
  };
  assert.deepEqual(names({ TIPCODE_DESKTOP: "1" }), ["browser_open"]);
  assert.deepEqual(names({}), []);
  assert.deepEqual(names({ TIPCODE_DESKTOP: "0" }), []);
  assert.deepEqual(names({ TIPCODE_DESKTOP: "1", TIPCODE_SUBAGENT: "1" }), []);
});
