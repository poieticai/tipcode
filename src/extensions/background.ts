import { StringDecoder } from "node:string_decoder";

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getShellConfig,
  truncateTail,
  type BashOperations,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { t } from "../i18n/index.ts";

/** Raw output kept per job; the model-facing result is trimmed to the engine's usual limits. */
const OUTPUT_KEEP_CHARS = 200_000;

type JobStatus = "running" | "done" | "failed" | "killed";

interface BackgroundJob {
  id: string;
  command: string;
  status: JobStatus;
  exitCode?: number;
  error?: string;
  output: string;
  omitted: boolean;
  controller: AbortController;
  done: Promise<void>;
}

interface JobDetails {
  jobId: string;
  status: JobStatus;
  exitCode?: number;
}

const shellSchema = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
  run_in_background: Type.Optional(
    Type.Boolean({ description: "Start the command in the background and return a job id immediately; use background_wait to wait for it and read its output" }),
  ),
});

/** A shell tool the agent gets: the same code builds `bash` and `powershell`. */
export interface ShellSpec {
  name: "bash" | "powershell";
  shellName: string;
  /** The engine's own tool for this shell; used for the normal (foreground) run. */
  builtin: (cwd: string) => ReturnType<typeof createBashToolDefinition>;
  operations: BashOperations;
  snippet: string;
}

/** Which shell tools exist on a platform. Windows gets PowerShell next to bash; everywhere else it is bash only. */
export function shellSpecs(platform: NodeJS.Platform = process.platform, powershellOps?: BashOperations): ShellSpec[] {
  const bash: ShellSpec = {
    name: "bash",
    shellName: "bash",
    builtin: (cwd) => createBashToolDefinition(cwd),
    operations: createLocalBashOperations(),
    snippet: "Execute bash commands (ls, grep, find, etc.)",
  };
  if (platform !== "win32") return [bash];
  const powershell: ShellSpec = {
    name: "powershell",
    shellName: "PowerShell",
    builtin: (cwd) => createPowerShellToolDefinition(cwd),
    operations: powershellOps ?? createLocalPowerShellOperations(),
    snippet: "Execute PowerShell commands",
  };
  return [powershell, bash];
}

/** True when a bash really exists on this machine (Git for Windows, WSL's is not enough); the engine throws when it finds none. */
export function bashAvailable(): boolean {
  try {
    getShellConfig();
    return true;
  } catch {
    return false;
  }
}

/**
 * The tools to switch on at the start of a session. On Windows PowerShell is always in, bash only when it exists.
 * A choice made with `--tools` or the `defaultTools` setting is left alone.
 */
export function selectShellTools(active: readonly string[], opts: { platform: NodeJS.Platform; bash: boolean; explicit: boolean }): string[] {
  if (opts.platform !== "win32" || opts.explicit) return [...active];
  const next = active.filter((n) => n !== "bash" && n !== "powershell");
  const at = active.indexOf("bash");
  const shells = opts.bash ? ["powershell", "bash"] : ["powershell"];
  next.splice(at >= 0 ? Math.min(at, next.length) : next.length, 0, ...shells);
  return next;
}

const SHELL_FLAGS = ["--tools", "-t", "--no-tools", "-nt", "--no-builtin-tools", "-nbt"];

const waitSchema = Type.Object({
  id: Type.String({ description: "Background job id returned by bash with run_in_background" }),
  timeout: Type.Optional(Type.Number({ description: "Maximum seconds to wait (optional; waits until the job finishes by default)" })),
});

export interface BackgroundOptions {
  platform?: NodeJS.Platform;
  /** Replaces the engine's PowerShell runner (tests on other systems). */
  powershellOps?: BashOperations;
}

export default function background(ext: ExtensionAPI, options: BackgroundOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const jobs = new Map<string, BackgroundJob>();
  const waiters = new Map<string, Set<() => void>>();
  let nextId = 1;
  let uiCtx: ExtensionContext | undefined;

  function refreshStatus(ctx?: ExtensionContext): void {
    if (ctx) uiCtx = ctx;
    let count = 0;
    for (const job of jobs.values()) if (job.status === "running") count += 1;
    uiCtx?.ui.setStatus("tipcode-background", count > 0 ? t("background.running", { count }) : undefined);
  }

  function outputOf(job: BackgroundJob): string {
    if (!job.output) return "";
    const tail = truncateTail(job.output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
    return tail.truncated || job.omitted ? `${tail.content}\n\n[Earlier output omitted]` : tail.content;
  }

  function summaryOf(job: BackgroundJob): string {
    switch (job.status) {
      case "done":
        return `Background job ${job.id} finished with exit code 0.`;
      case "failed":
        if (job.error) return `Background job ${job.id} failed: ${job.error}`;
        return `Background job ${job.id} exited with code ${job.exitCode ?? 1}.`;
      case "killed":
        return `Background job ${job.id} was stopped.`;
      default:
        return `Background job ${job.id} is still running.`;
    }
  }

  function resultFor(job: BackgroundJob): { content: { type: "text"; text: string }[]; details: JobDetails; isError?: boolean } {
    const output = outputOf(job);
    const summary = summaryOf(job);
    const details: JobDetails = { jobId: job.id, status: job.status, ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}) };
    return {
      content: [{ type: "text", text: output ? `${output}\n\n${summary}` : summary }],
      details,
      ...(job.status === "failed" || job.status === "killed" ? { isError: true } : {}),
    };
  }

  function startJob(ops: BashOperations, command: string, cwd: string, timeout: number | undefined): BackgroundJob {
    const id = `bg${nextId++}`;
    const controller = new AbortController();
    const decoder = new StringDecoder("utf8");
    const waiting = new Set<() => void>();
    waiters.set(id, waiting);
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const job: BackgroundJob = { id, command, status: "running", output: "", omitted: false, controller, done };

    const append = (text: string): void => {
      if (!text) return;
      job.output += text;
      if (job.output.length > OUTPUT_KEEP_CHARS) {
        job.output = job.output.slice(-OUTPUT_KEEP_CHARS);
        job.omitted = true;
      }
    };

    jobs.set(id, job);
    void (async () => {
      try {
        const result = await ops.exec(command, cwd, {
          onData: (data) => append(decoder.write(data)),
          signal: controller.signal,
          ...(timeout !== undefined ? { timeout } : {}),
        });
        append(decoder.end());
        if (controller.signal.aborted) {
          job.status = "killed";
        } else {
          job.exitCode = result.exitCode ?? undefined;
          job.status = result.exitCode === 0 ? "done" : "failed";
        }
      } catch (err) {
        append(decoder.end());
        if (controller.signal.aborted || (err instanceof Error && err.message === "aborted")) {
          job.status = "killed";
        } else {
          job.status = "failed";
          job.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        settle();
        for (const wake of waiting) wake();
        waiting.clear();
        waiters.delete(id);
        refreshStatus();
      }
    })();

    refreshStatus();
    return job;
  }

  function waitForJob(job: BackgroundJob, timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<"done" | "timeout"> {
    if (job.status !== "running") return Promise.resolve("done");
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    return new Promise<"done" | "timeout">((resolve, reject) => {
      const waiting = waiters.get(job.id);
      if (!waiting) return resolve("done");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        waiting.delete(wake);
        signal?.removeEventListener("abort", onAbort);
      };
      const wake = (): void => {
        cleanup();
        resolve("done");
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error("aborted"));
      };
      waiting.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          cleanup();
          resolve("timeout");
        }, timeoutMs);
      }
    });
  }

  function shellTool(spec: ShellSpec): ToolDefinition<typeof shellSchema, unknown> {
    const builtins = new Map<string, ReturnType<typeof createBashToolDefinition>>();
    return {
      name: spec.name,
      label: spec.name,
      description:
        `Execute a ${spec.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). Optionally provide a timeout in seconds. ` +
        "Set run_in_background to true for long-running commands such as dev servers, watch mode or builds: the command keeps running and the tool returns a job id immediately; call background_wait with that id to wait until it finishes and read its output.",
      promptSnippet: spec.snippet,
      promptGuidelines: [
        "You can inspect PI_* environment variables for current model and session details.",
        `Use ${spec.name} with run_in_background: true for long-running commands (dev servers, watch mode, builds), then background_wait to wait until the job finishes and read its output.`,
      ],
      parameters: shellSchema,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        refreshStatus(ctx);
        if (!params.run_in_background) {
          let builtin = builtins.get(ctx.cwd);
          if (!builtin) {
            builtin = spec.builtin(ctx.cwd);
            builtins.set(ctx.cwd, builtin);
          }
          return builtin.execute(toolCallId, { command: params.command, ...(params.timeout !== undefined ? { timeout: params.timeout } : {}) }, signal, onUpdate, ctx);
        }
        const command = params.command;
        if (!command.trim()) throw new Error("Command cannot be empty");
        if (params.timeout !== undefined && (!Number.isFinite(params.timeout) || params.timeout <= 0)) {
          throw new Error("Invalid timeout: must be a positive number of seconds");
        }
        const job = startJob(spec.operations, command, ctx.cwd, params.timeout);
        const details: JobDetails = { jobId: job.id, status: job.status };
        return {
          content: [
            {
              type: "text",
              text: `Started background job ${job.id}: ${command}\nUse background_wait with id "${job.id}" to wait until it finishes and read its output.`,
            },
          ],
          details,
        };
      },
    };
  }
  const specs = shellSpecs(platform, options.powershellOps);
  for (const spec of specs) ext.registerTool(shellTool(spec));

  const waitTool: ToolDefinition<typeof waitSchema, JobDetails> = {
    name: "background_wait",
    label: "Wait for background job",
    description:
      "Wait for a background job started with bash and run_in_background to finish, then return its output and exit code. " +
      "If timeout (seconds) is given and the job is still running when it expires, returns the output so far and says it is still running; call again to keep waiting.",
    promptSnippet: "Wait for a background job to finish and read its output",
    parameters: waitSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      refreshStatus(ctx);
      if (params.timeout !== undefined && (!Number.isFinite(params.timeout) || params.timeout <= 0)) {
        throw new Error("Invalid timeout: must be a positive number of seconds");
      }
      const id = params.id.trim().replace(/^#/, "");
      const job = jobs.get(id);
      if (!job) {
        const active = [...jobs.values()].filter((j) => j.status === "running").map((j) => j.id);
        throw new Error(`Unknown background job "${params.id}".${active.length > 0 ? ` Running jobs: ${active.join(", ")}.` : " There are no running background jobs."}`);
      }
      const timer = onUpdate
        ? setInterval(() => {
            const output = outputOf(job);
            onUpdate({
              content: [{ type: "text", text: output ? `Background job ${job.id} is still running.\n${output}` : `Background job ${job.id} is still running.` }],
              details: { jobId: job.id, status: "running" },
            });
          }, 1000)
        : undefined;
      try {
        const outcome = await waitForJob(job, params.timeout !== undefined ? params.timeout * 1000 : undefined, signal);
        if (outcome === "timeout") {
          const output = outputOf(job);
          const message = `Background job ${job.id} is still running after ${params.timeout} seconds.`;
          const details: JobDetails = { jobId: job.id, status: "running" };
          return { content: [{ type: "text", text: output ? `${output}\n\n${message}` : message }], details };
        }
        return resultFor(job);
      } finally {
        if (timer) clearInterval(timer);
      }
    },
  };
  ext.registerTool(waitTool);

  ext.on("session_start", (_event, ctx) => {
    uiCtx = ctx;
    refreshStatus();
    // Runs before the plan extension saves the tool list, because extensions are registered in this order.
    if (platform === "win32") {
      const explicit = ext.getSettings().defaultTools !== undefined || process.argv.some((a) => SHELL_FLAGS.includes(a));
      const next = selectShellTools(ext.getActiveTools(), { platform, bash: bashAvailable(), explicit });
      ext.setActiveTools(next);
    }
  });

  ext.on("session_shutdown", () => {
    for (const job of jobs.values()) {
      if (job.status === "running") job.controller.abort();
    }
    jobs.clear();
    waiters.clear();
    refreshStatus();
  });
}
