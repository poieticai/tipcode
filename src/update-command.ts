import { spawn } from "node:child_process";

import { agentDir } from "./config.ts";
import { t } from "./i18n/index.ts";
import {
  UpdateError,
  autoUpdateSetting,
  compareVersions,
  currentVersion,
  fetchManifest,
  globalPrefix,
  installUpdate,
  interactiveStart,
  manualCommand,
  packageRoot,
  planStartup,
  readCache,
  spawnRefresh,
  updateUrl,
  updatesApply,
  updatesOff,
  withLock,
  writeCache,
  type Manifest,
} from "./update.ts";

const message = (e: unknown) => (e instanceof UpdateError || e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";

async function install(m: Manifest, prefix: string, dir: string, env: NodeJS.ProcessEnv): Promise<"done" | "busy" | "failed"> {
  try {
    const ran = await withLock(dir, () => installUpdate(m, prefix, env));
    if (!ran) {
      console.error(t("update.busy"));
      return "busy";
    }
    writeCache({ failedVersion: undefined, failedAt: undefined }, dir);
    return "done";
  } catch (e) {
    writeCache({ failedVersion: m.version, failedAt: Date.now() }, dir);
    console.error(t("update.failed", { error: message(e) }));
    console.error(t("update.manual", { command: manualCommand(m) }));
    return "failed";
  }
}

/** Runs this program again (now the new version) with the same arguments and returns its exit code. */
function rerun(binFile: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolveExit) => {
    const child = spawn(process.execPath, [...process.execArgv, binFile, ...args], { stdio: "inherit", env });
    // The new process owns the terminal now; Ctrl+C reaches it directly.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    child.on("error", (e) => {
      console.error(message(e));
      resolveExit(1);
    });
    child.on("exit", (code, signal) => {
      process.off("SIGINT", ignore);
      resolveExit(code ?? (signal ? 1 : 0));
    });
  });
}

/**
 * Called before the engine starts. Uses only the answer saved by an earlier check, so start-up never waits for the network;
 * a stale answer is refreshed by a detached process for next time. Returns the exit code when it ran the updated
 * version itself, or null to go on starting this one.
 */
export async function startupUpdate(args: string[], binFile: string, env: NodeJS.ProcessEnv = process.env): Promise<number | null> {
  if (!updatesApply(env)) return null;
  const root = packageRoot(binFile);
  const dir = agentDir(env);
  const current = currentVersion(root);
  const prefix = globalPrefix(root);
  const plan = planStartup({
    cache: readCache(dir),
    current,
    now: Date.now(),
    globalInstall: prefix !== null,
    autoUpdate: autoUpdateSetting(dir),
    interactive: interactiveStart(args, env, Boolean(process.stdin.isTTY), Boolean(process.stdout.isTTY)),
  });
  if (plan.refresh) spawnRefresh(binFile, env);
  if (plan.notify) console.error(t("update.available", { version: plan.notify.version, current }));
  if (!plan.install || prefix === null) return null;

  console.error(t("update.updating", { from: current, to: plan.install.version }));
  if ((await install(plan.install, prefix, dir, env)) !== "done") return null;
  console.error(t("update.done", { version: plan.install.version }));
  return rerun(binFile, args, { ...env, TIPCODE_UPDATED_FROM: current });
}

/** `tipcode update [--check]`: asks the release server now, and installs a newer version unless `--check`. */
export async function updateCommand(rest: string[], binFile: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (updatesOff(env)) {
    console.error(t("update.off"));
    return 1;
  }
  const root = packageRoot(binFile);
  const dir = agentDir(env);
  const current = currentVersion(root);
  console.log(t("update.checking"));
  let latest: Manifest;
  try {
    latest = await fetchManifest(updateUrl(env), 15_000);
    writeCache({ checkedAt: Date.now(), latest }, dir);
  } catch (e) {
    console.error(t("update.checkFailed", { error: message(e) }));
    return 1;
  }
  if (compareVersions(latest.version, current) <= 0) {
    console.log(t("update.latest", { version: current }));
    return 0;
  }
  if (rest.includes("--check")) {
    console.log(t("update.available", { version: latest.version, current }));
    return 0;
  }
  const prefix = globalPrefix(root);
  if (prefix === null) {
    console.error(t("update.notGlobal", { version: latest.version, command: manualCommand(latest) }));
    return 1;
  }
  console.log(t("update.updating", { from: current, to: latest.version }));
  if ((await install(latest, prefix, dir, env)) !== "done") return 1;
  console.log(t("update.done", { version: latest.version }));
  return 0;
}
