import { apiUrl } from "./config.ts";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

const USER_AGENT = "tipcode-cli";

async function request<T>(path: string, init: RequestInit & { signal?: AbortSignal }): Promise<T> {
  const signal = init.signal ?? AbortSignal.timeout(15_000);
  let res: Response;
  try {
    res = await fetch(`${apiUrl()}${path}`, { ...init, signal, headers: { "user-agent": USER_AGENT, ...init.headers } });
  } catch (e) {
    // A caller's own cancellation stays an abort; the built-in timeout is just an unreachable service.
    if (init.signal?.aborted) throw e;
    throw new ApiError("unavailable", e instanceof Error ? e.message : String(e), 0);
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } } | undefined)?.error;
    throw new ApiError(err?.code ?? `http_${res.status}`, err?.message ?? res.statusText, res.status);
  }
  return body as T;
}

export interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export function deviceStart(deviceName: string, signal?: AbortSignal): Promise<DeviceStart> {
  return request("/device/code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device_name: deviceName }), signal });
}

export function devicePoll(deviceCode: string, signal?: AbortSignal): Promise<{ access_token: string; token_type: string }> {
  return request("/device/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device_code: deviceCode }), signal });
}

export interface ApiModel {
  id: string;
  display_name: string;
  context_window: number;
  max_output_tokens: number;
  free: boolean;
  /** False when the account may not use the model (no plan for a paid model). Older servers omit it. */
  available?: boolean;
  price_in_per_mtok: number;
  price_out_per_mtok: number;
  price_cache_per_mtok: number;
}

export async function fetchModels(key: string, signal?: AbortSignal): Promise<ApiModel[]> {
  const out = await request<{ data: ApiModel[] }>("/v1/models", { headers: { authorization: `Bearer ${key}` }, signal });
  return out.data;
}

export interface UsageInfo {
  account_status: string;
  plan: { id: string | null; label: string | null; status: string; period_end: string | null; cancels_at_period_end: boolean } | null;
  /**
   * Rolling windows of the plan; null for accounts whose plan has none. The API never sends an amount of money:
   * `limit_micros` is always 1 000 000 and `used_micros` the share used, in millionths. Use `used / limit`.
   */
  limits?: { five_hour: UsageWindow | null; weekly: UsageWindow | null } | null;
}

export interface UsageWindow {
  limit_micros: number;
  used_micros: number;
  resets_in_seconds: number | null;
}

export function fetchUsage(key: string, signal?: AbortSignal): Promise<UsageInfo> {
  return request("/v1/usage", { headers: { authorization: `Bearer ${key}` }, signal });
}
