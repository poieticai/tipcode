/**
 * The client of the desktop window's browser control channel. The window runs a small HTTP server on 127.0.0.1 and gives every
 * agent process its address and a per-launch token in `TIPCODE_BROWSER_URL` / `TIPCODE_BROWSER_TOKEN`. One operation is one
 * `POST /browser`. The token and the address are never put in a tool result or an error message.
 */

export interface Channel {
  /** The full address of the `/browser` endpoint. */
  url: string;
  token: string;
}

export interface BrowserAnswer {
  text: string;
  image?: { data: string; mimeType: string };
}

/** The longest text a tool returns; the window cuts to the same size, this is the second line of defence. */
export const MAX_TEXT = 20_000;
const MAX_IMAGE_BASE64 = 8 * 1024 * 1024;
/** The window gives an operation 30 seconds; the request waits a little longer for its answer. */
const TIMEOUT_MS = 35_000;

/** Reads the channel from the environment. Only a plain `http:` address on this machine is trusted with the token. */
export function channelFrom(env: NodeJS.ProcessEnv = process.env): Channel | undefined {
  const base = env.TIPCODE_BROWSER_URL;
  const token = env.TIPCODE_BROWSER_TOKEN;
  if (!base || !token) return undefined;
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) return undefined;
  return { url: new URL("/browser", u).href, token };
}

export function cut(text: string, max = MAX_TEXT): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}\n... [truncated: ${chars.length - max} more characters]`;
}

/** Sends one operation. Throws an Error with a message the model can act on; never one that holds the token or address. */
export async function callBrowser(channel: Channel, body: Record<string, unknown>, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<BrowserAnswer> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(channel.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${channel.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (e) {
    if (signal?.aborted) throw new Error("The browser action was cancelled.");
    if (timeout.aborted) throw new Error("The browser did not answer in time.");
    throw new Error("The browser in the Tipcode window is not reachable. The window may have been closed or restarted; tell the user.");
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error("The Tipcode window refused the browser request. It was probably restarted; the browser tools work again in a new conversation.");
  }
  const raw = await res.text();
  let answer: { ok?: boolean; text?: unknown; error?: unknown; image?: { data?: unknown; mimeType?: unknown } };
  try {
    answer = JSON.parse(raw);
  } catch {
    throw new Error(`The browser gave an unreadable answer (status ${res.status}).`);
  }
  if (answer.ok !== true) throw new Error(cut(typeof answer.error === "string" ? answer.error : `The browser could not do that (status ${res.status}).`, 2000));
  const text = cut(typeof answer.text === "string" ? answer.text : "");
  const image = answer.image;
  if (image && typeof image.data === "string" && typeof image.mimeType === "string") {
    if (image.data.length > MAX_IMAGE_BASE64) throw new Error("The screenshot is too large to return. Take a smaller one (not the full page).");
    if (!/^image\/(png|jpeg)$/.test(image.mimeType)) throw new Error("The browser returned a picture in an unexpected format.");
    return { text, image: { data: image.data, mimeType: image.mimeType } };
  }
  return { text };
}
