/**
 * Per-user settings and API keys stored outside any client configuration (keys.py).
 *
 * `~/.config/med-lit-mcp/config.json` holds non-secret machine settings (contact email, reviews
 * folder) and `keys.json` the API keys, readable only by the user. Both are loaded into the
 * environment at startup; variables already set by the MCP client always win.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cpCompare, dumps, loads } from "./compat/json.ts";
import { ValueError, errorText } from "./compat/py.ts";
import { urlencode } from "./compat/url.ts";
import { userPath } from "./config.ts";
import { protect } from "./platforms.ts";
import { VERSION } from "./version.ts";

export const CONFIG_FILE = "config.json";
export const KEYS_FILE = "keys.json";
export const CONFIG_VARS = ["NCBI_EMAIL", "MED_LIT_PROJECTS_DIR"];

export interface Provider { name: string; title: string; env: string; signup: string; purpose: string }

export const PROVIDERS: Provider[] = [
  { name: "ncbi", title: "NCBI (PubMed/PMC)", env: "NCBI_API_KEY", signup: "https://account.ncbi.nlm.nih.gov/settings/",
    purpose: "raises PubMed/PMC rate limits" },
  { name: "openalex", title: "OpenAlex", env: "OPENALEX_API_KEY", signup: "https://openalex.org/settings/api",
    purpose: "avoids OpenAlex's anonymous rate limits" },
  { name: "semantic-scholar", title: "Semantic Scholar", env: "SEMANTIC_SCHOLAR_API_KEY",
    signup: "https://www.semanticscholar.org/product/api#api-key-form",
    purpose: "makes Semantic Scholar usable (keyless requests are mostly refused)" },
  { name: "scopus", title: "Scopus", env: "SCOPUS_API_KEY", signup: "https://dev.elsevier.com/",
    purpose: "adds Scopus; needs your institution's Scopus access" },
  { name: "scopus-insttoken", title: "Scopus institutional token", env: "SCOPUS_INSTTOKEN", signup: "https://dev.elsevier.com/",
    purpose: "lets Scopus work off your institution's network, if Elsevier issued one" },
];
export const BY_NAME: Record<string, Provider> = Object.fromEntries(PROVIDERS.map(p => [p.name, p]));
const loaded = new Map<string, string>();

export function configDir(): string {
  const configured = (process.env.MED_LIT_CONFIG_DIR ?? "").trim();
  if (configured) return userPath(configured);
  return path.join(userPath(process.env.XDG_CONFIG_HOME || "~/.config"), "med-lit-mcp");
}

function read(name: string): Record<string, string> {
  const file = path.join(configDir(), name);
  if (!isFile(file)) return {};
  const data = loads(fs.readFileSync(file, "utf8"));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data ?? {})) if (typeof v === "string" && v.trim()) out[String(k)] = v;
  return out;
}

const isFile = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** Write a file only the user can read (directory 0700, file 0600), atomically. */
function writePrivate(name: string, data: Record<string, string>): string {
  const directory = configDir();
  fs.mkdirSync(directory, { recursive: true });
  protect(directory, { directory: true });
  const file = path.join(directory, name);
  const temporary = path.join(directory, `.${name}.${randomBytes(6).toString("hex")}`);
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      protect(temporary);
      const sorted = Object.fromEntries(Object.entries(data).sort(([a], [b]) => cpCompare(a, b)));
      fs.writeSync(fd, dumps(sorted, { indent: 2 }) + "\n", null, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    protect(file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return file;
}

export const readConfig = (): Record<string, string> => read(CONFIG_FILE);

export function writeConfig(values: Record<string, string>): string {
  const current = readConfig();
  for (const [k, v] of Object.entries(values)) if (CONFIG_VARS.includes(k) && v) current[k] = v;
  return writePrivate(CONFIG_FILE, current);
}

export const readKeys = (): Record<string, string> => read(KEYS_FILE);

export function setKey(provider: Provider, value: string): string {
  const stored = readKeys();
  stored[provider.env] = value.trim();
  return writePrivate(KEYS_FILE, stored);
}

/** Apply the specified key changes in one write. A null value removes the key. */
export function updateKeys(changes: Readonly<Record<string, string | null>>): string | null {
  const entries = Object.entries(changes);
  if (!entries.length) return null;
  const stored = readKeys();
  let changed = false;
  for (const [name, value] of entries) {
    if (value === null) {
      if (!Object.hasOwn(stored, name)) continue;
      delete stored[name];
    } else {
      const trimmed = value.trim();
      if (stored[name] === trimmed) continue;
      stored[name] = trimmed;
    }
    changed = true;
  }
  return changed ? writePrivate(KEYS_FILE, stored) : null;
}

export function removeKey(provider: Provider): boolean {
  return updateKeys({ [provider.env]: null }) !== null;
}

/**
 * Refresh saved settings, preserving variables supplied by the MCP client.
 *
 * Only replace values this process previously loaded itself. This lets an open MCP session pick
 * up private-form edits and key removals without overriding a client's explicit environment.
 */
export function loadIntoEnviron(): void {
  const saved = { ...readConfig(), ...readKeys() };
  for (const name of new Set([...loaded.keys(), ...Object.keys(saved)])) {
    const current = process.env[name] ?? "";
    if (!current.trim() || (loaded.has(name) && current === loaded.get(name))) {
      const value = saved[name];
      if (value) {
        process.env[name] = value;
        loaded.set(name, value);
      } else {
        delete process.env[name];
        loaded.delete(name);
      }
    }
  }
}

export const mask = (value: string): string => (value.length > 8 ? "…" + value.slice(-4) : "set");

/** Where each key comes from, without revealing it. */
export function status(): { key: string; title: string; source: string | null; value: string | null }[] {
  const stored = readKeys();
  return PROVIDERS.map(provider => {
    const envValue = (process.env[provider.env] ?? "").trim();
    let source: string | null;
    if (Object.hasOwn(stored, provider.env) && envValue === stored[provider.env]) source = "key store";
    else if (envValue) source = "environment";
    else source = null;
    return { key: provider.name, title: provider.title, source, value: envValue ? mask(envValue) : null };
  });
}

/** A GET with a 30 s limit: (status, the first 2000 bytes of the body). Network failures throw. */
async function request(url: string, headers: Record<string, string> = {}): Promise<[number, string]> {
  const response = await fetch(url, { headers: { "User-Agent": `med-lit-mcp/${VERSION}`, ...headers }, signal: AbortSignal.timeout(30_000) });
  const bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, 2000);
  return [response.status, new TextDecoder("utf-8").decode(bytes)];
}


/** Check a key against its provider: [true, ok] / [false, why] / [null, inconclusive]. */
export async function testKey(provider: Provider, value: string, options: { insttoken?: string | null } = {}): Promise<[boolean | null, string]> {
  let code: number, body: string;
  try {
    if (provider.name === "ncbi") {
      [code, body] = await request("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?" + urlencode({ db: "pubmed", term: "sepsis", retmax: 1, retmode: "json", api_key: value }));
    } else if (provider.name === "openalex") {
      [code, body] = await request("https://api.openalex.org/works?" + urlencode({ "per-page": 1, api_key: value }));
    } else if (provider.name === "semantic-scholar") {
      [code, body] = await request("https://api.semanticscholar.org/graph/v1/paper/search?query=sepsis&limit=1", { "x-api-key": value });
    } else if (provider.name === "scopus" || provider.name === "scopus-insttoken") {
      const key = provider.name === "scopus" ? value : (process.env.SCOPUS_API_KEY || readKeys().SCOPUS_API_KEY || "");
      const token = provider.name === "scopus" ? options.insttoken : value;
      if (!key) return [null, "set the Scopus API key first; the token is tested together with it"];
      const headers: Record<string, string> = { "X-ELS-APIKey": key, Accept: "application/json" };
      if (token) headers["X-ELS-Insttoken"] = token;
      [code, body] = await request("https://api.elsevier.com/content/search/scopus?query=TITLE(sepsis)&count=1", headers);
      if (code === 200) return [true, "Scopus search works from this machine"];
      if (code === 401 && body.includes("Invalid API Key")) return [false, "Elsevier rejected the key as invalid"];
      if (code === 401 || code === 403) {
        return [false, "the key is recognised but not authorized here: Scopus needs your institution's network "
          + "(campus or VPN) or an institutional token"];
      }
      return [null, `Scopus answered HTTP ${code}; try again later`];
    } else {
      throw new ValueError(provider.name);
    }
  } catch (error) {
    if (error instanceof ValueError) throw error;
    return [null, `could not reach ${provider.title}: ${networkErrorText(error)}`];
  }
  if (code === 200) return [true, `${provider.title} accepted the key`];
  if (code === 400 || code === 401 || code === 403) return [false, `${provider.title} rejected the key (HTTP ${code})`];
  if (code === 429) return [null, `${provider.title} is rate-limiting right now; the key may still be fine`];
  return [null, `${provider.title} answered HTTP ${code}`];
}

/**
 * The text Python's urllib gave for a failed request, as near as fetch allows: "<urlopen error
 * [Errno -2] Name or service not known>" and "timed out" have no exact fetch equivalent.
 */
export function networkErrorText(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  if ((error as Error)?.name === "TimeoutError") return "timed out";
  if (cause?.code === "ENOTFOUND" || cause?.code === "EAI_AGAIN") return "<urlopen error [Errno -2] Name or service not known>";
  if (cause?.code === "ECONNREFUSED") return "<urlopen error [Errno 111] Connection refused>";
  return cause?.message ? `<urlopen error ${cause.message}>` : errorText(error);
}
