import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PATCHES, patchSource } from "../src/engine-patches.ts";

const engineDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const engineFile = (patchFile: string) => join(engineDist, patchFile.replace("/@earendil-works/pi-coding-agent/dist/", ""));

test("every patch still matches the installed engine exactly once", () => {
  for (const patch of PATCHES) {
    const file = engineFile(patch.file);
    const source = readFileSync(file, "utf8");
    const patched = patchSource(pathToFileURL(file).href, source);
    assert.notEqual(patched, source, patch.file);
    for (const edit of patch.edits) assert.ok(!edit.find || edit.replace === "" || patched.includes(edit.replace), `${patch.file}: ${edit.find}`);
  }
});

test("the engine's own providers are gone, so only the Tipcode account can sign in", () => {
  const file = engineFile("/@earendil-works/pi-coding-agent/dist/core/model-runtime.js");
  const patched = patchSource(pathToFileURL(file).href, readFileSync(file, "utf8"));
  assert.ok(!patched.includes("builtinProviderCatalog.builtinProviders()"));
  assert.ok(!patched.includes("googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT)"));
});

test("other files pass through untouched", () => {
  assert.equal(patchSource("file:///x/other.js", "const a = 1;"), "const a = 1;");
});

test("an engine update that moves the code fails loudly instead of bringing the providers back", () => {
  const url = "file:///node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js";
  assert.throws(() => patchSource(url, "// something else entirely"), /expected one match/);
});

test("the engine's logo, onboarding text and its own services are gone from the interface and the prompt", () => {
  const patched = (file: string) => {
    const path = engineFile(`/@earendil-works/pi-coding-agent/dist/${file}`);
    return patchSource(pathToFileURL(path).href, readFileSync(path, "utf8"));
  };
  assert.ok(patched("modes/interactive/interactive-mode.js").includes("        if (false) {\n            const showDetails"));
  const commands = patched("core/slash-commands.js");
  for (const name of ["share", "bug", "changelog"]) assert.ok(!commands.includes(`name: "${name}"`), name);
  const help = patched("cli/args.js");
  assert.ok(!help.includes("pi.dev") && !help.includes("PI_SELF_UPDATE_COMMAND"), "the help text names no engine service");
  const prompt = patched("core/system-prompt.js");
  assert.ok(prompt.includes("running inside Tipcode"));
  assert.ok(!prompt.includes("promptSections.docs"));
});
