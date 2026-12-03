import { loads } from "../compat/json.ts";
import { RuntimeError, errorText, pySlice, pyStrip } from "../compat/py.ts";
import { quotePlus } from "../compat/url.ts";
import { VERSION } from "../version.ts";
import { isDict, pyStr } from "./semantics.ts";

export class SourceError extends RuntimeError { override readonly pyType: string = "SourceError"; }
export class HTTPError extends RuntimeError { override readonly pyType: string = "HTTPError"; }

/** All provider network requests pass through this replaceable fetch boundary. */
export const hooks = {
  request: async (request: Request): Promise<Response> => fetch(request),
  sleep: async (seconds: number): Promise<void> => { await new Promise(resolve => setTimeout(resolve, seconds * 1000)); },
  monotonic: (): number => Number(process.hrtime.bigint()) / 1e9,
  now: (): number => Date.now(),
};

export class AsyncRateLimiter {
  private lastCall = 0;
  private pending: Promise<void> = Promise.resolve();
  constructor(public interval: number) {}

  async wait(): Promise<void> {
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      const delay = this.interval - (hooks.monotonic() - this.lastCall);
      if (delay > 0) await hooks.sleep(delay);
      this.lastCall = hooks.monotonic();
    } finally { release(); }
  }
}

export interface RequestOptions {
  params?: Record<string, any> | null;
  headers?: Record<string, string> | null;
  attempts?: number;
}

export class HttpResponse {
  constructor(public status_code: number, public headers: Headers, public text: string, public content?: Uint8Array) {}
  json(): any {
    if (this.content === undefined) return loads(this.text);
    const bytes = this.content;
    let encoding = "utf-8";
    let start = 0;
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
    else if (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0) { encoding = "utf-32le"; start = 4; }
    else if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) { encoding = "utf-32be"; start = 4; }
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) { encoding = "utf-16le"; start = 2; }
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) { encoding = "utf-16be"; start = 2; }
    else if (bytes.length >= 4 && bytes[0] === 0) encoding = bytes[1] === 0 ? "utf-32be" : "utf-16be";
    else if (bytes.length >= 4 && bytes[1] === 0) encoding = bytes[2] === 0 && bytes[3] === 0 ? "utf-32le" : "utf-16le";
    else if (bytes.length === 2 && bytes[0] === 0) encoding = "utf-16be";
    else if (bytes.length === 2 && bytes[1] === 0) encoding = "utf-16le";
    if (encoding.startsWith("utf-32")) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let text = "";
      for (let offset = start; offset < bytes.length; offset += 4) text += String.fromCodePoint(view.getUint32(offset, encoding.endsWith("le")));
      return loads(text);
    }
    return loads(new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start)));
  }
}

export class HttpSession {
  readonly limiters: Record<string, AsyncRateLimiter>;
  private readonly timeout: number;
  private readonly transport: ((request: Request) => Promise<Response> | Response) | null;

  constructor({ intervals = null, timeout = 30.0, transport = null }: { intervals?: Record<string, number> | null; timeout?: number; transport?: ((request: Request) => Promise<Response> | Response) | null } = {}) {
    const defaults = { ncbi: 0.34, openalex: 0.1, "semantic-scholar": 1.0, scopus: 0.2, ...intervals };
    const limiters = Object.fromEntries(Object.entries(defaults).map(([name, interval]) => [name, new AsyncRateLimiter(interval)]));
    this.limiters = new Proxy(limiters, { get: (target, name: string) => target[name] ?? (target[name] = new AsyncRateLimiter(0.2)) });
    this.timeout = timeout;
    this.transport = transport;
  }

  async aclose(): Promise<void> { /* fetch owns its connection pool; no per-session client to close. */ }

  async request(provider: string, method: string, url: string, { params = null, headers = null, attempts = 4 }: RequestOptions = {}): Promise<HttpResponse> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      await this.limiters[provider].wait();
      let response: HttpResponse;
      const controller = new AbortController();
      let timer = setTimeout(() => controller.abort(), this.timeout * 1000);
      try {
        const target = new URL(url);
        if (params !== null) {
          // httpx query values use lower-case booleans and an empty string for None.
          const pairs: string[] = [];
          for (const [key, value] of Object.entries(params)) {
            for (const item of Array.isArray(value) ? value : [value]) {
              const text = item == null ? "" : typeof item === "boolean" ? String(item) : pyStr(item);
              pairs.push(`${quotePlus(key)}=${quotePlus(text)}`);
            }
          }
          target.search = pairs.join("&");
        }
        const requestHeaders = new Headers({ "User-Agent": `med-lit-mcp/${VERSION}` });
        for (const [name, value] of Object.entries(headers ?? {})) requestHeaders.set(name, value);
        const request = new Request(target, { method, headers: requestHeaders, redirect: "follow", signal: controller.signal });
        const raw = await (this.transport ? this.transport(request) : hooks.request(request));
        // httpx applies its read timeout to each wait for data, rather than to the whole body.
        const chunks: Uint8Array[] = [];
        if (raw.body !== null) {
          const reader = raw.body.getReader();
          try {
            while (true) {
              clearTimeout(timer);
              timer = setTimeout(() => controller.abort(), this.timeout * 1000);
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
            }
          } finally { reader.releaseLock(); }
        }
        const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(raw.headers.get("Content-Type") ?? "")?.[1] ?? "utf-8";
        let decoder: TextDecoder;
        try { decoder = new TextDecoder(charset, { ignoreBOM: true }); } catch { decoder = new TextDecoder("utf-8", { ignoreBOM: true }); }
        const content = Buffer.concat(chunks);
        const text = /^(?:latin-?1|iso-8859-1|iso8859-1)$/i.test(charset) ? Buffer.from(content).toString("latin1") : decoder.decode(content);
        response = new HttpResponse(raw.status, raw.headers, text, content);
      } catch (error) {
        if (!(error instanceof HTTPError || error instanceof TypeError || error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))) throw error;
        lastError = error;
        if (attempt === attempts - 1) break;
        await hooks.sleep(Math.min(2 ** attempt, 8));
        continue;
      } finally { clearTimeout(timer); }

      if (![429, 500, 502, 503, 504].includes(response.status_code)) {
        if (response.status_code < 200 || response.status_code >= 300) {
          throw new SourceError(`${provider} returned HTTP ${response.status_code}: ${pyStrip(pySlice(response.text, 0, 500))}`);
        }
        return response;
      }
      if (attempt === attempts - 1) throw new SourceError(`${provider} failed after ${attempts} attempts (HTTP ${response.status_code}): ${pyStrip(pySlice(response.text, 0, 500))}`);
      await hooks.sleep(retryDelay(response, attempt));
    }
    throw new SourceError(`${provider} request failed: ${lastError === null ? "None" : errorText(lastError)}`);
  }

  async json(provider: string, url: string, options: RequestOptions = {}): Promise<Record<string, any>> {
    const response = await this.request(provider, "GET", url, options);
    let data: unknown;
    try { data = response.json(); } catch { throw new SourceError(`${provider} returned invalid JSON`); }
    if (!isDict(data)) throw new SourceError(`${provider} returned an unexpected JSON value`);
    return data;
  }

  async text(provider: string, url: string, options: RequestOptions = {}): Promise<string> {
    return (await this.request(provider, "GET", url, options)).text;
  }
}

export function retryDelay(response: Pick<HttpResponse, "headers">, attempt: number): number {
  const raw = pyStrip(response.headers.get("Retry-After") ?? "");
  if (raw) {
    const digits = "[0-9](?:_?[0-9])*";
    const numeric = new RegExp(`^(?:[+-]?(?:${digits}(?:\\.(?:${digits})?)?|\\.${digits})(?:[eE][+-]?${digits})?|[+-]?(?:inf(?:inity)?|nan))$`, "i").test(raw);
    if (numeric) {
      const number = /inf/i.test(raw) ? (raw.startsWith("-") ? -Infinity : Infinity) : Number(raw.replaceAll("_", ""));
      // Python max(0.0, min(nan, 30.0)) is 0.0.
      return Number.isNaN(number) ? 0 : Math.max(0, Math.min(number, 30));
    }
    const retryAt = Date.parse(raw);
    if (Number.isFinite(retryAt)) return Math.max(0, Math.min((retryAt - hooks.now()) / 1000, 30));
  }
  return Math.min(2 ** attempt, 8);
}
import { TextDecoder } from "node:util";
