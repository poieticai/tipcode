import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";

/** What the desktop window lists under Extensions (see `tipcode-capabilities`). Never holds a command line, URL, header or env. */
export interface Capabilities {
  platform: string;
  shell: "bash" | "powershell";
  tools: { name: string; description: string; active: boolean; source: string }[];
  mcp: { name: string; tools: number; status: "connected" | "connecting" }[];
}

const DESCRIPTION_CHARS = 160;

function firstLine(text: string | undefined): string {
  const line = (text ?? "").split("\n").find((l) => l.trim()) ?? "";
  const trimmed = line.trim();
  return trimmed.length > DESCRIPTION_CHARS ? `${trimmed.slice(0, DESCRIPTION_CHARS - 1)}…` : trimmed;
}

function sourceOf(info: ToolInfo): string {
  const source = info.sourceInfo?.source ?? "";
  if (info.sourceInfo?.path?.startsWith("builtin:")) return "builtin";
  // A file path would reveal where an extension lives; the window only needs to tell the kinds apart.
  return /[\\/]/.test(source) || !source ? "extension" : source;
}

export function buildCapabilities(input: {
  platform: NodeJS.Platform;
  all: ToolInfo[];
  active: readonly string[];
  mcpRegistered: readonly string[];
  mcpPending: readonly string[];
}): Capabilities {
  const active = new Set(input.active);
  const mcp = new Map<string, { name: string; tools: number; status: "connected" | "connecting" }>();
  const bump = (name: string, status: "connected" | "connecting", tools: number): void => {
    const known = mcp.get(name);
    if (known) {
      known.tools += tools;
      if (status === "connected") known.status = "connected";
    } else {
      mcp.set(name, { name, tools, status });
    }
  };
  for (const tool of input.all) {
    const ns = tool.namespace?.name;
    if (ns?.startsWith("mcp__")) bump(ns.slice("mcp__".length), "connected", 1);
  }
  for (const name of input.mcpRegistered) bump(name, "connecting", 0);
  for (const name of input.mcpPending) bump(name.replace(/^mcp__/, ""), "connecting", 0);
  return {
    platform: input.platform,
    shell: input.platform === "win32" ? "powershell" : "bash",
    tools: input.all.map((t) => ({ name: t.name, description: firstLine(t.description), active: active.has(t.name), source: sourceOf(t) })),
    mcp: [...mcp.values()],
  };
}

/** Tells the window which tools, shell and MCP servers the engine has loaded, so its Extensions page shows the real thing. */
export default function capabilities(ext: ExtensionAPI): void {
  let last = "";

  function publish(ctx: ExtensionContext): void {
    if (ctx.mode !== "rpc") return;
    const value = buildCapabilities({
      platform: process.platform,
      all: ext.getAllTools(),
      active: ext.getActiveTools(),
      mcpRegistered: ext.getMcpServers().map((s) => s.name),
      mcpPending: ext.getPendingNamespaces().map((p) => p.namespace.name),
    });
    const text = JSON.stringify(value);
    if (text === last) return;
    last = text;
    ctx.ui.setStatus("tipcode-capabilities", text);
  }

  // MCP servers connect in the background after the session starts and the engine sends no event for their tools, so look
  // again for a short while; `publish` stays silent when nothing changed.
  let timer: ReturnType<typeof setInterval> | undefined;
  function watch(ctx: ExtensionContext): void {
    if (timer) clearInterval(timer);
    let left = 30;
    timer = setInterval(() => {
      publish(ctx);
      if (--left <= 0 && timer) clearInterval(timer);
    }, 1000);
    timer.unref();
  }

  ext.on("session_start", (_event, ctx) => {
    last = "";
    publish(ctx);
    if (ctx.mode === "rpc") watch(ctx);
  });
  ext.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  });
  ext.on("mcp_servers_change", (_event, ctx) => publish(ctx));
  ext.on("before_agent_start", (_event, ctx) => {
    publish(ctx);
  });
  ext.on("agent_settled", (_event, ctx) => publish(ctx));
}
