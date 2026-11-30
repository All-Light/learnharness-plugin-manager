/**
 * Bounded HTTPS downloads: every hop (including redirects) must be https, the
 * body is capped while streaming, and the whole request has a deadline.
 */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 90_000;

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function fetchBytes(
  input: string,
  options: { maxBytes: number; fetchImpl?: FetchLike; signal?: AbortSignal; headers?: Record<string, string> },
): Promise<Uint8Array> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let url = new URL(input);
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url.protocol !== "https:") throw new Error(`Refused a non-HTTPS download (${url.protocol}//${url.host}).`);
    const response = await fetchImpl(url.href, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "user-agent": "learnharness-plugin-manager", ...options.headers },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error("Download redirect without a location.");
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(
        response.status === 404 ? `Not found: ${url.host}${url.pathname}` : `Download failed (${response.status}) from ${url.host}.`,
        response.status,
      );
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error("The download is larger than expected.");
    }
    if (!response.body) return new Uint8Array(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > options.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("The download is larger than expected.");
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  throw new Error("Too many redirects.");
}

export async function fetchJson(
  url: string,
  options: { maxBytes: number; fetchImpl?: FetchLike; signal?: AbortSignal; headers?: Record<string, string> },
): Promise<unknown> {
  const bytes = await fetchBytes(url, options);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`${new URL(url).host} did not return valid JSON.`);
  }
}
