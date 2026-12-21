import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import background, { selectShellTools, shellSpecs } from "../src/extensions/background.ts";
import { osLine } from "../src/extensions/commands.ts";

/** Just enough of the extension API to see what an extension registers. */
function fakeApi(): { ext: ExtensionAPI; tools: string[]; events: string[] } {
  const tools: string[] = [];
  const events: string[] = [];
  const ext = {
    registerTool: (t: { name: string }) => void tools.push(t.name),
    on: (e: string) => void events.push(e),
  } as unknown as ExtensionAPI;
  return { ext, tools, events };
}

test("Windows gets powershell and bash, other systems only bash", () => {
  for (const [platform, expected] of [
    ["win32", ["powershell", "bash", "background_wait"]],
    ["linux", ["bash", "background_wait"]],
    ["darwin", ["bash", "background_wait"]],
  ] as const) {
    const { ext, tools } = fakeApi();
    background(ext, { platform });
    assert.deepEqual(tools, expected, platform);
  }
});

test("the shell specs name the right shell", () => {
  assert.deepEqual(shellSpecs("linux").map((s) => s.name), ["bash"]);
  assert.deepEqual(shellSpecs("win32", { exec: async () => ({ exitCode: 0 }) }).map((s) => s.name), ["powershell", "bash"]);
});

test("on Windows PowerShell is always switched on and bash only when it exists", () => {
  const active = ["read", "bash", "edit", "write"];
  assert.deepEqual(selectShellTools(active, { platform: "win32", bash: true, explicit: false }), ["read", "powershell", "bash", "edit", "write"]);
  assert.deepEqual(selectShellTools(active, { platform: "win32", bash: false, explicit: false }), ["read", "powershell", "edit", "write"]);
  assert.deepEqual(selectShellTools(["read"], { platform: "win32", bash: false, explicit: false }), ["read", "powershell"]);
});

test("an explicit tool choice and other systems are left alone", () => {
  const active = ["read", "bash"];
  assert.deepEqual(selectShellTools(active, { platform: "win32", bash: false, explicit: true }), active);
  assert.deepEqual(selectShellTools(active, { platform: "linux", bash: true, explicit: false }), active);
  assert.deepEqual(selectShellTools(active, { platform: "darwin", bash: true, explicit: false }), active);
});

test("the system prompt names the operating system and the shell tool to use", () => {
  assert.match(osLine("win32", false, ["read", "powershell"]), /Windows.*powershell tool/);
  assert.match(osLine("win32", true, ["powershell", "bash"]), /powershell tool.*bash tool is also available/);
  assert.equal(osLine("linux", true, ["bash"]), "Operating system: Linux. Run commands with the bash tool.");
  assert.equal(osLine("darwin", true, ["bash"]), "Operating system: macOS. Run commands with the bash tool.");
  assert.equal(osLine("linux", true, ["read"]), "Operating system: Linux.");
});
