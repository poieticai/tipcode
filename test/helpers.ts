import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** apps/cli, whether the tests run from test/ or from .test-dist/test/ */
export const cliRoot = here.includes(".test-dist") ? join(here, "..", "..") : join(here, "..");

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `tipcode-${prefix}-`));
}

export interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: any;
}

export type Handler = (req: Recorded, res: ServerResponse, seen: Recorded[]) => void | Promise<void>;

/** A tiny stand-in for the Tipcode API. Every request is recorded in `seen`. */
export async function mockApi(handler: Handler): Promise<{ url: string; seen: Recorded[]; close: () => Promise<void>; server: Server }> {
  const seen: Recorded[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    const rec: Recorded = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
    seen.push(rec);
    try {
      await handler(rec, res, seen);
    } catch (e) {
      res.statusCode = 500;
      res.end(String(e));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    server,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

export function sse(res: ServerResponse, chunks: unknown[]): void {
  res.statusCode = 200;
  res.setHeader("content-type", "text/event-stream");
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}

const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "free" };
const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };

export function textReply(text: string): unknown[] {
  return [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage },
  ];
}

export function toolReply(name: string, args: Record<string, unknown>, id = "call_1"): unknown[] {
  return [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { ...base, choices: [], usage },
  ];
}

export const FREE_MODEL = {
  id: "free",
  object: "model",
  owned_by: "tipcode",
  display_name: "Free",
  context_window: 64000,
  max_output_tokens: 4096,
  free: true,
  price_in_per_mtok: 0,
  price_out_per_mtok: 0,
  price_cache_per_mtok: 0,
};

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the built CLI (.test-dist/src/bin.js) with an isolated home and config folder. */
export function runCli(args: string[], opts: { api: string; agentDir: string; cwd: string; lang?: string; timeoutMs?: number; stdin?: string | null; env?: Record<string, string> }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(cliRoot, ".test-dist", "src", "bin.js"), ...args], {
      cwd: opts.cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: opts.cwd,
        TIPCODE_API_URL: opts.api,
        TIPCODE_CODING_AGENT_DIR: opts.agentDir,
        TIPCODE_LANG: opts.lang ?? "en",
        PI_PACKAGE_DIR: join(cliRoot, "brand"),
        NO_COLOR: "1",
        CI: "1",
        // Memory adds a note block to the prompt and an extra review request after bigger runs; only its own tests want that.
        TIPCODE_MEMORY: "0",
        // No background update checks against the real release server; test/update.test.ts turns them on.
        TIPCODE_NO_UPDATE: "1",
        ...opts.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, opts.timeoutMs ?? 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    // null: leave stdin open, like a parent process that is still running (the desktop app).
    if (opts.stdin !== null) child.stdin.end(opts.stdin ?? "");
  });
}

export type Rec = Record<string, any>;

/** A minimal RPC client: JSONL split on "\n" only (never on U+2028/2029), like the desktop app does. */
export class RpcProc {
  readonly records: Rec[] = [];
  stderr = "";
  private buffer = "";
  private waiters: { match: (r: Rec) => boolean; resolve: (r: Rec) => void }[] = [];
  private nextId = 1;
  readonly closed: Promise<number | null>;
  private child;

  /** `persist` keeps the session on disk, which forking and listing sessions need. */
  constructor(args: string[], opts: { api: string; agentDir: string; cwd: string; lang?: string; persist?: boolean; env?: Record<string, string> }) {
    this.child = spawn(process.execPath, [join(cliRoot, ".test-dist", "src", "bin.js"), "--mode", "rpc", ...(opts.persist ? [] : ["--no-session"]), ...args], {
      cwd: opts.cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: opts.cwd,
        TIPCODE_API_URL: opts.api,
        TIPCODE_CODING_AGENT_DIR: opts.agentDir,
        TIPCODE_LANG: opts.lang ?? "en",
        PI_PACKAGE_DIR: join(cliRoot, "brand"),
        NO_COLOR: "1",
        TIPCODE_MEMORY: "0",
        // No background update checks against the real release server; test/update.test.ts turns them on.
        TIPCODE_NO_UPDATE: "1",
        ...opts.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        let line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) continue;
        const rec = JSON.parse(line) as Rec;
        this.records.push(rec);
        this.waiters = this.waiters.filter((w) => (w.match(rec) ? (w.resolve(rec), false) : true));
      }
    });
    this.child.stderr.on("data", (d) => (this.stderr += d));
    this.closed = new Promise((r) => this.child.on("close", r));
  }

  send(cmd: Rec): void {
    this.child.stdin.write(`${JSON.stringify(cmd)}\n`);
  }

  /** Sends a command and resolves with its response record. */
  async call(cmd: Rec, timeoutMs = 20_000): Promise<Rec> {
    const id = `t${this.nextId++}`;
    const reply = this.waitFor((r) => r.type === "response" && r.id === id, timeoutMs);
    this.send({ ...cmd, id });
    return reply;
  }

  waitFor(match: (r: Rec) => boolean, timeoutMs = 20_000): Promise<Rec> {
    const seen = this.records.find(match);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for a record\nrecords: ${JSON.stringify(this.records.map((r) => r.type))}\nstderr: ${this.stderr}`)), timeoutMs);
      this.waiters.push({ match, resolve: (r) => (clearTimeout(timer), resolve(r)) });
    });
  }

  async stop(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 8000);
    await this.closed;
    clearTimeout(timer);
  }
}

/**
 * Test files run in parallel, and stage-brand.mjs empties and rebuilds `brand/`, so it must not run from several
 * of them at once. `npm test` stages once up front; this only covers running a single file by hand.
 */
export function ensureBrand(): void {
  if (!existsSync(join(cliRoot, "brand", "package.json"))) execFileSync(process.execPath, [join(cliRoot, "scripts", "stage-brand.mjs")], { stdio: "ignore" });
}
