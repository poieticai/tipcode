import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { agentDir } from "./config.ts";
import { signedVersion, verifySignature } from "./minisign.ts";
import { readSettings } from "./settings.ts";

/**
 * Self-update for a CLI installed with `npm install -g`. Releases are published on Tipcode's own server
 * (scripts/release.sh), not on the npm registry:
 *
 *   <base>/cli/latest.json          { version, url, signature, notes?, pub_date? }
 *   <base>/cli/tipcode-cli-X.tgz    the `npm pack` tarball, signed with the release key (`tauri signer sign`)
 *
 * Start-up never waits for the network: it reads the answer of an earlier check from `<agent dir>/update.json`
 * and, when that is older than CHECK_EVERY_MS, starts a detached `tipcode __update-refresh` that fetches the
 * manifest for next time. When the saved answer names a newer version, an interactive start installs it
 * (download, check the signature against RELEASE_PUBKEY, `npm install -g`) and runs the new version.
 * `TIPCODE_NO_UPDATE=1` turns all of it off, `"autoUpdate": false` in tipcode.json only tells.
 */

export const DEFAULT_UPDATE_URL = "https://tipcode.dev/releases/cli/latest.json";
/** The release key, the same one as `plugins.updater.pubkey` in apps/desktop/src-tauri/tauri.conf.json. */
export const RELEASE_PUBKEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEQyMjA5QzRGRDYxQUIzQjUKUldTMXN4cldUNXdnMG93bGtXYnNFVlR2c0xJWjhTWmFJa0s5MzJ1NVlrNFNvaXlrMkpzcEFPYm4K";
export const PACKAGE_NAME = "@tipcode/cli";
export const CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
/** After a failed automatic install, the same version is not tried again at start-up for this long. */
export const RETRY_FAILED_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

export interface Manifest {
  version: string;
  url: string;
  signature: string;
  notes?: string;
  pub_date?: string;
}

export interface UpdateCache {
  checkedAt?: number;
  latest?: Manifest;
  failedVersion?: string;
  failedAt?: number;
}

export class UpdateError extends Error {}

// ------------------------------------------------------------------ settings and environment

/** `TIPCODE_NO_UPDATE`: any value except empty, 0, false, no and off turns updates off (same rule as the desktop app). */
export function updatesOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.TIPCODE_NO_UPDATE?.trim().toLowerCase();
  return v !== undefined && !["", "0", "false", "no", "off"].includes(v);
}

export function updateUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.TIPCODE_UPDATE_URL || DEFAULT_UPDATE_URL;
}

/** `TIPCODE_UPDATE_PUBKEY` replaces the release key, for a private release server or tests. */
export function releasePubkey(env: NodeJS.ProcessEnv = process.env): string {
  return env.TIPCODE_UPDATE_PUBKEY || RELEASE_PUBKEY;
}

export function cachePath(dir = agentDir()): string {
  return join(dir, "update.json");
}

export function readCache(dir = agentDir()): UpdateCache {
  try {
    const raw = JSON.parse(readFileSync(cachePath(dir), "utf8")) as Record<string, unknown>;
    const out: UpdateCache = {};
    if (typeof raw.checkedAt === "number") out.checkedAt = raw.checkedAt;
    if (typeof raw.failedVersion === "string") out.failedVersion = raw.failedVersion;
    if (typeof raw.failedAt === "number") out.failedAt = raw.failedAt;
    try {
      if (raw.latest) out.latest = parseManifest(raw.latest);
    } catch {
      // A damaged saved answer is simply not used.
    }
    return out;
  } catch {
    return {};
  }
}

export function writeCache(patch: UpdateCache, dir = agentDir()): UpdateCache {
  const next = { ...readCache(dir), ...patch };
  const file = cachePath(dir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return next;
}

// ------------------------------------------------------------------ versions and the manifest

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isVersion(v: string): boolean {
  return SEMVER.test(v);
}

/** Semantic version order: negative when a < b. A pre-release sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a.trim());
  const pb = SEMVER.exec(b.trim());
  if (!pa || !pb) throw new UpdateError(`not a version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  const ra = pa[4];
  const rb = pb[4];
  if (ra === rb) return 0;
  if (ra === undefined) return 1;
  if (rb === undefined) return -1;
  const xa = ra.split(".");
  const xb = rb.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const x = xa[i];
    const y = xb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Only https, except a loopback address (a local release server or a test). */
export function allowedUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

export function parseManifest(raw: unknown): Manifest {
  if (!raw || typeof raw !== "object") throw new UpdateError("the release manifest is not an object");
  const r = raw as Record<string, unknown>;
  const version = typeof r.version === "string" ? r.version.trim().replace(/^v/, "") : "";
  if (!isVersion(version)) throw new UpdateError("the release manifest has no valid version");
  if (typeof r.url !== "string" || !allowedUrl(r.url)) throw new UpdateError("the release manifest has no https download address");
  if (typeof r.signature !== "string" || r.signature.trim().length < 40) throw new UpdateError("the release manifest has no signature");
  const out: Manifest = { version, url: r.url, signature: r.signature.trim() };
  if (typeof r.notes === "string" && r.notes.trim()) out.notes = r.notes.trim().slice(0, 2000);
  if (typeof r.pub_date === "string") out.pub_date = r.pub_date;
  return out;
}

export async function fetchManifest(url: string, timeoutMs: number): Promise<Manifest> {
  if (!allowedUrl(url)) throw new UpdateError(`refusing a release address that is not https: ${url}`);
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!res.ok) throw new UpdateError(`the release server answered ${res.status}`);
  return parseManifest(await res.json());
}

/** Downloads the tarball and checks it was signed by the release key for exactly this version. */
export async function downloadVerified(m: Manifest, pubkey: string, timeoutMs = 120_000): Promise<Buffer> {
  if (!allowedUrl(m.url)) throw new UpdateError("refusing a download address that is not https");
  const res = await fetch(m.url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!res.ok) throw new UpdateError(`the download failed with ${res.status}`);
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_TARBALL_BYTES) throw new UpdateError("the download is too large");
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > MAX_TARBALL_BYTES) throw new UpdateError("the download is too large");
  checkSigned(data, m, pubkey);
  return data;
}

/** Throws unless `data` carries a valid release signature bound to `m.version` (no swapping in an older release). */
export function checkSigned(data: Buffer, m: Manifest, pubkey: string): void {
  let comment: string;
  try {
    comment = verifySignature(data, m.signature, pubkey);
  } catch (e) {
    throw new UpdateError(`the download is not signed by Tipcode: ${(e as Error).message}`);
  }
  const signed = signedVersion(comment);
  if (!signed || signed.replace(/^v/, "") !== m.version) throw new UpdateError(`the signature is for version ${signed ?? "(none)"}, not ${m.version}`);
}

// ------------------------------------------------------------------ where this copy is installed

/** The package folder of the running CLI (holds package.json, dist/ and brand/). */
export function packageRoot(binFile: string): string {
  return resolve(dirname(binFile), "..");
}

export function currentVersion(root: string): string {
  try {
    const v = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * The npm prefix of a global install, or null when this copy was not installed with `npm install -g`
 * (a source checkout, npx's cache, the copy inside the desktop app). Global packages live in
 * `<prefix>/lib/node_modules/<name>` on Linux and macOS and in `<prefix>\node_modules\<name>` on Windows.
 */
export function globalPrefix(root: string, platform: NodeJS.Platform = process.platform): string | null {
  const parts = root.split(/[\\/]+/);
  const name = PACKAGE_NAME.split("/");
  if (parts.some((p) => p === "_npx")) return null;
  const n = parts.length;
  if (parts[n - 2] !== name[0] || parts[n - 1] !== name[1] || parts[n - 3] !== "node_modules") return null;
  const keep = platform === "win32" ? n - 3 : n - 4;
  if (platform !== "win32" && parts[n - 4] !== "lib") return null;
  if (keep <= 0) return null;
  const s = platform === "win32" ? "\\" : "/";
  const prefix = parts.slice(0, keep).join(s);
  return prefix === "" ? s : prefix;
}

/** npm's own script next to this Node, so the update is installed with the npm that came with it. */
export function npmInvocation(execPath = process.execPath, platform: NodeJS.Platform = process.platform): { cmd: string; args: string[]; shell: boolean } {
  const nodeDir = dirname(execPath);
  const candidates = platform === "win32" ? [join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js")] : [join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")];
  for (const c of candidates) if (existsSync(c)) return { cmd: execPath, args: [c], shell: false };
  return platform === "win32" ? { cmd: "npm.cmd", args: [], shell: true } : { cmd: "npm", args: [], shell: false };
}

/** `npm install -g` of a local tarball into `prefix`. Install scripts are not run. Throws with npm's last lines. */
export function installTarball(tarball: string, prefix: string, opts: { execPath?: string; platform?: NodeJS.Platform; timeoutMs?: number } = {}): void {
  const npm = npmInvocation(opts.execPath, opts.platform);
  const args = [...npm.args, "install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel", "error", tarball];
  const quote = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a}"` : a);
  const r = spawnSync(npm.cmd, npm.shell ? args.map(quote) : args, { shell: npm.shell, encoding: "utf8", timeout: opts.timeoutMs ?? 300_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) throw new UpdateError(`could not run npm: ${r.error.message}`);
  if (r.status !== 0) {
    const tail = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim().split(/\r?\n/).slice(-3).join(" ");
    throw new UpdateError(`npm install failed (${r.status ?? r.signal}): ${tail}`);
  }
}

/** The command a person can run by hand when the CLI cannot update itself. */
export function manualCommand(m: Manifest): string {
  return `npm install -g ${m.url}`;
}

// ------------------------------------------------------------------ the whole update

/** One update at a time on this machine (two terminals starting at once): false when another one holds the lock. A lock older than 10 minutes is stale. */
export async function withLock(dir: string, fn: () => Promise<void>): Promise<boolean> {
  const file = join(dir, "update.lock");
  mkdirSync(dir, { recursive: true });
  try {
    if (Date.now() - statSync(file).mtimeMs > 10 * 60 * 1000) rmSync(file, { force: true });
  } catch {
    // No lock.
  }
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch {
    return false;
  }
  closeSync(fd);
  try {
    await fn();
    return true;
  } finally {
    rmSync(file, { force: true });
  }
}

/** Downloads, verifies and installs `m` into the global prefix. */
export async function installUpdate(m: Manifest, prefix: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const data = await downloadVerified(m, releasePubkey(env));
  const dir = mkdtempSync(join(tmpdir(), "tipcode-update-"));
  try {
    const name = basename(new URL(m.url).pathname) || `tipcode-cli-${m.version}.tgz`;
    const file = join(dir, /\.tgz$/.test(name) ? name : `${name}.tgz`);
    writeFileSync(file, data);
    installTarball(file, prefix);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface StartupPlan {
  /** Start a detached refresh of the saved answer. */
  refresh: boolean;
  /** Install this saved release now (interactive start, global install, auto-update on). */
  install?: Manifest;
  /** Only say that this release exists. */
  notify?: Manifest;
}

/** What to do at start-up, from the saved answer alone (no network). */
export function planStartup(o: { cache: UpdateCache; current: string; now: number; globalInstall: boolean; autoUpdate: boolean; interactive: boolean }): StartupPlan {
  const plan: StartupPlan = { refresh: !o.cache.checkedAt || o.now - o.cache.checkedAt > CHECK_EVERY_MS || o.cache.checkedAt > o.now };
  const latest = o.cache.latest;
  if (!o.interactive || !latest) return plan;
  let newer = false;
  try {
    newer = compareVersions(latest.version, o.current) > 0;
  } catch {
    newer = false;
  }
  if (!newer) return plan;
  const failedRecently = o.cache.failedVersion === latest.version && o.cache.failedAt !== undefined && o.now - o.cache.failedAt < RETRY_FAILED_AFTER_MS;
  if (o.globalInstall && o.autoUpdate && !failedRecently) plan.install = latest;
  else plan.notify = latest;
  return plan;
}

/** Arguments that mean "not an interactive session": no update is installed before them. */
const NOT_INTERACTIVE = new Set(["-p", "--print", "--mode", "--help", "-h", "--version", "-v", "--export", "--list-models"]);

/** True for a session a person is typing into: a terminal on both ends and no one-shot or machine mode. */
export function interactiveStart(args: readonly string[], env: NodeJS.ProcessEnv, stdinTty: boolean, stdoutTty: boolean): boolean {
  if (!stdinTty || !stdoutTty) return false;
  if (env.CI || env.TIPCODE_DESKTOP === "1" || env.TIPCODE_SUBAGENT) return false;
  return !args.some((a) => NOT_INTERACTIVE.has(a.split("=")[0] ?? a));
}

/**
 * Whether start-up looks at updates at all. The desktop app ships its own copy and updates it itself, subagents
 * belong to a parent that already looked, CI runs stay off the network, and a just-updated copy does not loop.
 */
export function updatesApply(env: NodeJS.ProcessEnv): boolean {
  return !updatesOff(env) && !env.CI && env.TIPCODE_DESKTOP !== "1" && !env.TIPCODE_SUBAGENT && !env.TIPCODE_UPDATED_FROM;
}

/** Starts `tipcode __update-refresh` in the background; it outlives this process and never writes to the terminal. */
export function spawnRefresh(binFile: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const child = spawn(process.execPath, [binFile, "__update-refresh"], { detached: true, stdio: "ignore", windowsHide: true, env });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The next start tries again.
  }
}

/** The background refresh: fetch the manifest and save it. Silent; a failure only records the time. */
export async function refreshCache(env: NodeJS.ProcessEnv = process.env, dir = agentDir(env)): Promise<void> {
  try {
    const latest = await fetchManifest(updateUrl(env), 10_000);
    writeCache({ checkedAt: Date.now(), latest }, dir);
  } catch {
    writeCache({ checkedAt: Date.now() }, dir);
  }
}

export function autoUpdateSetting(dir = agentDir()): boolean {
  return readSettings(dir).autoUpdate !== false;
}
