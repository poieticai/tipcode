import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

type Api = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai" | "typesafe-system-one";

export type OpenCodeProviderId = "opencode" | "opencode-go";

export const OPENCODE_ENDPOINTS: Record<OpenCodeProviderId, { modelsUrl: string; defaultBaseUrl: string }> = {
  opencode: {
    modelsUrl: "https://opencode.ai/zen/v1/models",
    defaultBaseUrl: "https://opencode.ai/inference/openai/v1",
  },
  "opencode-go": {
    modelsUrl: "https://opencode.ai/zen/go/v1/models",
    defaultBaseUrl: "https://opencode.ai/inference/go/openai/v1",
  },
};

const API_MAP: Record<string, Api> = {
  "chat-completions": "openai-completions",
  responses: "openai-responses",
  messages: "anthropic-messages",
  "generate-content": "google-generative-ai",
  systemone: "typesafe-system-one",
};

const API_PRIORITY = ["chat-completions", "messages", "responses", "generate-content", "systemone"] as const;

type RawApiEntry = { base_url?: unknown };
type RawOpenCodeModel = {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  recommended_api?: unknown;
  api?: Record<string, RawApiEntry>;
  modalities?: { input?: unknown };
  capabilities?: { reasoning?: { supported?: unknown; effort?: unknown } };
  limit?: { context?: unknown; output?: unknown };
  cost?: {
    text?: {
      input?: { price?: unknown; cache?: { read?: unknown; write?: unknown } };
      output?: { price?: unknown };
    };
  };
};

function pickApi(raw: RawOpenCodeModel): { api: Api; baseUrl: string } | null {
  const apiMap = raw.api;
  if (!apiMap || typeof apiMap !== "object") return null;

  const rec = typeof raw.recommended_api === "string" ? raw.recommended_api : "";
  const candidates = rec && API_MAP[rec] ? [rec, ...API_PRIORITY.filter((k) => k !== rec)] : [...API_PRIORITY];

  for (const key of candidates) {
    const mapped = API_MAP[key];
    const entry = apiMap[key];
    if (mapped && entry && typeof entry.base_url === "string" && entry.base_url) {
      return { api: mapped, baseUrl: entry.base_url };
    }
  }
  return null;
}

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** Converts an OpenCode `/models` entry into the engine's `ProviderChatModelConfig`. Returns `null` for non-chat or unsupported models. */
export function toOpenCodePiModel(raw: unknown): ProviderModelConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as RawOpenCodeModel;
  if (typeof m.id !== "string" || !m.id.trim()) return null;
  if (m.type !== undefined && m.type !== "chat") return null;

  const picked = pickApi(m);
  if (!picked) return null;

  const rawInputs = Array.isArray(m.modalities?.input) ? m.modalities.input : [];
  const hasImage = rawInputs.some((i) => typeof i === "string" && i.startsWith("image"));
  const input: ("text" | "image")[] = hasImage ? ["text", "image"] : ["text"];
  const reasoning = m.capabilities?.reasoning?.supported === true;

  const efforts = Array.isArray(m.capabilities?.reasoning?.effort)
    ? m.capabilities.reasoning.effort.filter((e): e is string => typeof e === "string")
    : [];
  const thinkingLevelMap: Record<string, string | null> | undefined =
    reasoning && efforts.length > 0
      ? {
          off: null,
          minimal: efforts.includes("minimal") ? "minimal" : null,
          low: efforts.includes("low") ? "low" : null,
          medium: efforts.includes("medium") ? "medium" : null,
          high: efforts.includes("high") ? "high" : null,
          xhigh: efforts.includes("xhigh") ? "xhigh" : null,
          max: efforts.includes("max") ? "max" : null,
        }
      : undefined;

  return {
    id: m.id,
    name: typeof m.name === "string" && m.name.trim() ? m.name : m.id,
    api: picked.api,
    baseUrl: picked.baseUrl,
    reasoning,
    input,
    cost: {
      input: num(m.cost?.text?.input?.price, 0),
      output: num(m.cost?.text?.output?.price, 0),
      cacheRead: num(m.cost?.text?.input?.cache?.read, 0),
      cacheWrite: num(m.cost?.text?.input?.cache?.write, 0),
    },
    contextWindow: num(m.limit?.context, 128_000),
    maxTokens: num(m.limit?.output, 32_768),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(picked.api === "openai-completions"
      ? { compat: { supportsStore: false, supportsStrictMode: true, maxTokensField: "max_tokens" as const } }
      : {}),
  } as ProviderModelConfig;
}

/** Fetches live chat models from OpenCode Zen or OpenCode Go. */
export async function fetchOpenCodeModels(
  providerId: OpenCodeProviderId,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<ProviderModelConfig[]> {
  const { modelsUrl } = OPENCODE_ENDPOINTS[providerId];
  const res = await fetchFn(modelsUrl, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok) throw new Error(`OpenCode ${providerId} models HTTP ${res.status}`);
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body?.data)) return [];
  return body.data.map(toOpenCodePiModel).filter((m): m is ProviderModelConfig => m !== null);
}
