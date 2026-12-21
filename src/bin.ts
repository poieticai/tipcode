#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LoginError, deviceLogin, removeCredential, saveCredential } from "./login.ts";
import { t } from "./i18n/index.ts";
import { PRODUCT } from "./config.ts";
import { loginMessage } from "./login-message.ts";
import { byokCommand, byokKeyCommand } from "./byok.ts";
import { byokJson, loginJson, memoryJson, usageJson } from "./machine.ts";
import { memoryCommand } from "./memory-command.ts";
import { byokEnabled } from "./settings.ts";
import { startupUpdate, updateCommand } from "./update-command.ts";
import { refreshCache } from "./update.ts";

const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
  console.error(`${PRODUCT} needs Node.js 22.19 or newer (this is ${process.versions.node}).`);
  process.exit(1);
}

const selfBin = fileURLToPath(import.meta.url);
const here = dirname(selfBin);
const brandDir = process.env.PI_PACKAGE_DIR || join(here, "..", "brand");
// The engine reads these when it loads, so they must be set before it is imported.
if (!process.env.PI_PACKAGE_DIR) process.env.PI_PACKAGE_DIR = brandDir;
if (!existsSync(join(brandDir, "package.json"))) {
  console.error("The brand folder is missing. Run `npm run build` (or `node scripts/stage-brand.mjs`) first.");
  process.exit(1);
}

// No automatic requests to the engine vendor (version check, model catalog). Tipcode talks to its own API only.
process.env.PI_OFFLINE ??= "1";
process.env.PI_SKIP_VERSION_CHECK ??= "1";
// The engine's /bug and /share upload a session to the engine's own services. Tipcode has no such service, so point them
// at an address that refuses the connection instead of sending a conversation to a third party.
process.env.PI_RADIUS_GATEWAY ??= "http://127.0.0.1:9";
process.env.PI_SHARE_VIEWER_URL ??= "http://127.0.0.1:9/";

// The engine's own provider list (and its paid service) is replaced by the Tipcode account; see engine-patches.ts.
// With `tipcode byok on` the providers come back (except the engine's paid service) for people using their own keys.
// Must be registered before the engine is imported.
register(new URL("./engine-patches.js", import.meta.url), { data: { byok: byokEnabled() } });

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The address is printed anyway.
  }
}

async function login(args: string[]): Promise<number> {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  try {
    const key = await deviceLogin({
      signal: controller.signal,
      onCode: (info) => {
        console.log(`\n${t("login.openUrl", { url: info.url })}`);
        console.log(`${t("login.checkCode", { code: info.userCode })}\n`);
        console.log(t("login.waiting"));
        if (process.stdout.isTTY && !args.includes("--no-browser")) openBrowser(info.url);
      },
    });
    saveCredential(key);
    console.log(t("login.done"));
    return 0;
  } catch (e) {
    console.error(loginMessage(e));
    return e instanceof LoginError && e.reason === "cancelled" ? 130 : 1;
  }
}

const args = process.argv.slice(2);
const [first, ...rest] = args;

if (first === "__update-refresh") {
  // Started detached by startupUpdate; saves the release server's answer for the next start.
  await refreshCache();
} else if (first === "update") {
  process.exitCode = await updateCommand(rest, selfBin);
} else if (first === "login") {
  process.exitCode = rest.includes("--json") ? await loginJson() : await login(rest);
} else if (first === "usage" && rest.includes("--json")) {
  process.exitCode = await usageJson();
} else if (first === "memory") {
  if (rest.includes("--json")) {
    process.exitCode = memoryJson(rest);
  } else {
    const out = memoryCommand(rest.join(" "), { cwd: process.cwd() });
    (out.ok ? console.log : console.error)(out.message);
    process.exitCode = out.ok ? 0 : 2;
  }
} else if (first === "byok" && rest.includes("--json")) {
  process.exitCode = await byokJson(rest);
} else if (first === "byok") {
  const out = rest[0]?.toLowerCase() === "key" ? await byokKeyCommand(rest[1]) : byokCommand(rest.join(" "));
  (out.ok ? console.log : console.error)(out.message);
  process.exitCode = out.ok ? 0 : 2;
} else if (first === "logout") {
  console.log(removeCredential() ? t("logout.done") : t("logout.nothing"));
} else {
  // A newer version saved by an earlier check is installed and run instead of this one (see update.ts).
  const updated = await startupUpdate(args, selfBin);
  if (updated !== null) {
    process.exitCode = updated;
  } else {
    const [{ main }, { extensions }] = await Promise.all([import("@earendil-works/pi-coding-agent"), import("./extensions/index.ts")]);
    await main(args, { extensionFactories: extensions });
  }
}
