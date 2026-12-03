/** Bounded, resumable retrieval of included articles (fetch.py). */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Element, XmlError, fromstring } from "./compat/etree.ts";
import { JSONDecodeError, dumps, isPyFloat, loads } from "./compat/json.ts";
import { isFile } from "./compat/paths.ts";
import {
  PyException, TimeoutError_, TypeError_, ValueError, errorText, isOSError, pyLen, pySlice, pyStrip, pyTypeName, repr, same,
  squash, truthy,
} from "./compat/py.ts";
import { quote, urlencode } from "./compat/url.ts";
import { ncbiApiKey, ncbiEmail } from "./config.ts";
import { pdfPageTexts } from "./pdf.ts";
import { locate } from "./projects.ts";
import { requireSelectionComplete, selectedUids, summary } from "./runs.ts";
import { loadSettings } from "./settings.ts";
import { type Connection, type SqlValue, atomicText, databaseAsync, lockedRun, now, saveRun, transaction } from "./store.ts";
import { VERSION } from "./version.ts";

export const MAX_BODY = 10 * 1024 * 1024;
export const REQUEST_TIMEOUT = 20;
export const TIME_BUDGET = 30.0;
export const PDF_ATTEMPTS = 2;
export const MIN_PDF_TEXT = 2000;
export const PMC_IN_URL = /\/pmc\/articles\/(?:PMC)?(\p{Nd}+)/iu;
// re.search's "$" also matches before a final newline.
export const PMC_IN_OAI = /pubmedcentral\.nih\.gov:(\p{Nd}+)(?=\n?$)/iu;
let lastNcbiCall = 0.0;

// ---------------------------------------------------------------------------------------------
// Python's errors on this path: urllib raises URLError/HTTPError (OSError), json and decoding
// raise ValueError subclasses.

/** OSError (compat/py.ts has only some of its subclasses). */
export class OSError_ extends PyException { override readonly pyType: string = "OSError"; }
/** urllib.error.URLError: str() is "<urlopen error reason>". */
export class URLError extends OSError_ {
  override readonly pyType: string = "URLError";
  constructor(readonly reason: string) { super(`<urlopen error ${reason}>`); }
}
/** urllib.error.HTTPError: str() is "HTTP Error 404: Not Found". */
export class HTTPError extends URLError {
  override readonly pyType: string = "HTTPError";
  constructor(readonly code: number, msg: string) {
    super(msg);
    this.message = `HTTP Error ${code}: ${msg}`;
  }
}
class AttributeError_ extends PyException { override readonly pyType: string = "AttributeError"; }

/** except OSError: urllib's errors, timeouts, file system and SQLite errors. */
const isOsError = (e: unknown): boolean => e instanceof OSError_ || e instanceof TimeoutError_ || isOSError(e);
/** except ValueError: json.JSONDecodeError is one in Python. */
const isValueError = (e: unknown): boolean => e instanceof ValueError || e instanceof JSONDecodeError;

// ---------------------------------------------------------------------------------------------
// Small Python helpers

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const isDict = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v) && !isPyFloat(v);
/** d.get(k) */
const get = (d: any, key: string, fallback: any = null): any => (isDict(d) && Object.hasOwn(d, key) ? d[key] : fallback);
/** str(v) for a decoded JSON value. */
const str = (v: unknown): string => (typeof v === "string" ? v : repr(v));
/** Characters str.isdigit() accepts besides decimal digits (Nd): superscripts, circled digits, … (Python 3.12). */
const OTHER_DIGITS = "\\u00b2\\u00b3\\u00b9\\u1369-\\u1371\\u19da\\u2070\\u2074-\\u2079\\u2080-\\u2089\\u2460-\\u2468\\u2474-\\u247c"
  + "\\u2488-\\u2490\\u24ea\\u24f5-\\u24fd\\u24ff\\u2776-\\u277e\\u2780-\\u2788\\u278a-\\u2792\\u{10a40}-\\u{10a43}"
  + "\\u{10e60}-\\u{10e68}\\u{11052}-\\u{1105a}\\u{1f100}-\\u{1f10a}";
const DIGITS = new RegExp(`^[\\p{Nd}${OTHER_DIGITS}]+$`, "u");
/** str.isdigit() */
const isdigit = (s: string): boolean => DIGITS.test(s);

// ---------------------------------------------------------------------------------------------
// HTTP

/**
 * GET a URL as urllib.request.urlopen did: med-lit's User-Agent, no compression, redirects
 * followed; a status other than 2xx raises HTTPError, a 2xx other than 200 ValueError; at most
 * 10 MB.
 */
export async function safeHttp(url: string, timeout: number = REQUEST_TIMEOUT): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(timeout * 1000);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": `med-lit-mcp/${VERSION} (medical literature review)`, "Accept-Encoding": "identity" },
      signal,
    });
  } catch (error) {
    throw requestError(error, url);
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => {});
    throw new HTTPError(response.status, response.statusText);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new ValueError(`HTTP ${response.status}`);
  }
  // response.read(MAX_BODY + 1)
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (size <= MAX_BODY) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.length;
      }
    } catch (error) {
      throw requestError(error, url);
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  if (size > MAX_BODY) throw new ValueError("Source exceeds 10 MB fetch limit");
  return Buffer.concat(chunks);
}

/** A failed fetch() as the error urllib would raise: a timeout, a bad URL, or URLError. */
function requestError(error: unknown, url: string): Error {
  const e = error as Error & { cause?: { message?: string; code?: string } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return new TimeoutError_("timed out");
  if (e instanceof TypeError && /pars|invalid url/i.test(e.message)) return new ValueError(`unknown url type: ${repr(url)}`);
  return new URLError(e?.cause?.message ?? e?.message ?? String(error));
}

/** time.monotonic(): seconds on the system's monotonic clock. */
function monotonic(): number {
  return Number(process.hrtime.bigint()) / 1e9;
}

/** Stay under NCBI's 3 (or 10 with an API key) requests per second. */
export async function ncbiPause(): Promise<void> {
  const interval = ncbiApiKey() ? 0.1 : 0.34;
  const wait = lastNcbiCall + interval - hooks.monotonic();
  if (wait > 0) await sleep(wait * 1000);
  lastNcbiCall = hooks.monotonic();
}

// ---------------------------------------------------------------------------------------------
// PMC

/** Element.itertext() */
function* itertext(element: Element): Generator<string> {
  if (element.text) yield element.text;
  for (const child of element.children) {
    yield* itertext(child);
    if (child.tail) yield child.tail;
  }
}

export function pmcBody(xml: Uint8Array | string): string {
  let root = fromstring(xml);
  if (root.tag !== "article") {
    // root.find(".//article"): the first descendant in document order.
    let article: Element | null = null;
    for (const element of root.iter("article")) {
      if (element !== root) {
        article = element;
        break;
      }
    }
    if (article === null) throw new ValueError("PMC response is not an article");
    root = article;
  }
  const body = root.find("body");
  if (body === null) throw new ValueError("PMC article has no full-text body");
  const paragraphs = [...body.iter("p")].map(node => squash([...itertext(node)].join("")));
  return paragraphs.filter(part => part).join("\n\n");
}

/** (text, content_type, source_url, method, details) */
export type Fetched = [string, string, string, string, Record<string, any>];

/** PMC article body as text: NCBI efetch first, Europe PMC as the fallback. */
async function pmcText(number: string): Promise<Fetched | null> {
  const params: Record<string, string> = { db: "pmc", id: number, rettype: "xml", tool: "med-lit-mcp" };
  params.email = ncbiEmail({ required: true })!;
  if (ncbiApiKey()) params.api_key = ncbiApiKey()!;
  const attempts: [string, string, string, boolean][] = [
    [
      "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?" + urlencode(params),
      `https://pmc.ncbi.nlm.nih.gov/articles/PMC${number}/`,
      "pmc_efetch_xml",
      true,
    ],
    [
      `https://www.ebi.ac.uk/europepmc/webservices/rest/PMC${number}/fullTextXML`,
      `https://europepmc.org/articles/PMC${number}`,
      "europepmc_fulltext_xml",
      false,
    ],
  ];
  for (const [fetchUrl, sourceUrl, method, isNcbi] of attempts) {
    try {
      if (isNcbi) await ncbiPause();
      const text = pmcBody(await hooks.safeHttp(fetchUrl));
      if (pyStrip(text)) return [text, "full_text", sourceUrl, method, { pmcid: `PMC${number}` }];
    } catch (error) {
      if (isOsError(error) || isValueError(error) || error instanceof XmlError) continue;
      throw error;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Unpaywall and PDFs

/** json.loads(bytes): UTF-8 (a BOM is skipped); undecodable bytes are a ValueError. */
function jsonFromBytes(data: Uint8Array): any {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new ValueError("'utf-8' codec can't decode the response");
  }
  return loads(text);
}

/** Open-access copies of a DOI, best first; empty when Unpaywall knows none. */
export async function unpaywallLocations(doi: string): Promise<Record<string, any>[]> {
  const email = ncbiEmail({ required: true });
  const url = `https://api.unpaywall.org/v2/${quote(pyStrip(doi), "/")}?` + urlencode({ email });
  let data: any;
  try {
    data = jsonFromBytes(await hooks.safeHttp(url));
  } catch (error) {
    if (error instanceof HTTPError) {
      if (error.code === 404) return [];
    }
    throw error;
  }
  if (!isDict(data)) throw new AttributeError_(`'${pyTypeName(data)}' object has no attribute 'get'`);
  const locations = truthy(get(data, "oa_locations")) ? data.oa_locations : [];
  if (Array.isArray(locations)) return locations.filter(isDict);
  if (typeof locations === "string" || isDict(locations)) return []; // iterating gives strings, never dicts
  throw new TypeError_(`'${pyTypeName(locations)}' object is not iterable`);
}

const HYPHEN_BREAK = /([\p{L}\p{N}_])-\n([\p{L}\p{N}_])/gu;

/** Plain text of a PDF, one block per page, with line-break hyphenation undone. */
export async function pdfText(data: Uint8Array): Promise<string> {
  if (!Buffer.from(data.subarray(0, 5)).equals(Buffer.from("%PDF-"))) {
    throw new ValueError("Not a PDF (the host may require a browser or a login)");
  }
  const blocks: string[] = [];
  for (let raw of await pdfPageTexts(data, 80)) {
    raw = raw.replace(HYPHEN_BREAK, "$1$2");
    const text = squash(raw);
    if (text) blocks.push(text);
  }
  return blocks.join("\n\n");
}

/** Full text via Unpaywall: a PMC copy when one exists, otherwise an open-access PDF. */
async function openAccess(doi: string): Promise<Fetched | null> {
  let locations: Record<string, any>[];
  try {
    locations = await hooks.unpaywallLocations(doi);
  } catch (error) {
    if (isOsError(error) || isValueError(error)) return null;
    throw error;
  }

  const details = (location: Record<string, any>): Record<string, any> => ({
    via: "unpaywall",
    doi,
    host_type: get(location, "host_type"),
    version: get(location, "version"),
    license: get(location, "license"),
  });

  const seen = new Set<string>();
  for (const location of locations) {
    let found = PMC_IN_URL.exec(["url", "url_for_pdf", "url_for_landing_page"].map(k => str(get(location, k) || "")).join(" "));
    found = found ?? PMC_IN_OAI.exec(str(get(location, "pmh_id") || ""));
    if (found && !seen.has(found[1])) {
      seen.add(found[1]);
      const result = await pmcText(found[1]);
      if (result) {
        const [text, contentType, sourceUrl, method, extra] = result;
        return [text, contentType, sourceUrl, `unpaywall_${method}`, { ...details(location), ...extra }];
      }
    }
  }
  let attempts = 0;
  for (const location of locations) {
    const pdfUrl = get(location, "url_for_pdf");
    if (!truthy(pdfUrl) || attempts >= PDF_ATTEMPTS) continue;
    attempts += 1;
    let text: string;
    try {
      text = await hooks.pdfText(await hooks.safeHttp(str(pdfUrl)));
    } catch {
      continue; // blocked hosts and malformed PDFs just mean "try the next copy"
    }
    if (pyLen(text) >= MIN_PDF_TEXT) return [text, "full_text", str(pdfUrl), "unpaywall_pdf", details(location)];
  }
  return null;
}

/** Return (text, content_type, source_url, method, details): PMC, Unpaywall, then abstract. */
export async function fetchContent(record: Record<string, any>, options: { abstractOnly?: boolean } = {}): Promise<Fetched> {
  const abstractOnly = options.abstractOnly ?? false;
  let number = str(get(record, "pmcid") || "").toUpperCase();
  if (number.startsWith("PMC")) number = number.slice(3);
  if (!abstractOnly && isdigit(number)) {
    const result = await pmcText(number);
    if (result) return result;
  }
  const doi = pyStrip(str(get(record, "doi") || ""));
  if (!abstractOnly && doi) {
    const result = await openAccess(doi);
    if (result) return result;
  }
  const abstract = squash(str(get(record, "abstract") || ""));
  if (abstract) return [abstract, "abstract_only", str(get(record, "url") || ""), "search_record_abstract", {}];
  throw new ValueError("No retrievable full text or abstract");
}

// ---------------------------------------------------------------------------------------------
// Storage

/** Parameters as sqlite3 binds them: bool as int; other types are refused as sqlite3 refuses them. */
function bind(params: unknown[]): SqlValue[] {
  return params.map((v, index) => {
    if (v === null || v === undefined) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (isPyFloat(v)) return v.value;
    if (typeof v === "number" || typeof v === "string") return v;
    throw Object.assign(new Error(`Error binding parameter ${index + 1}: type '${pyTypeName(v)}' is not supported`), { code: "ERR_SQLITE_ERROR" });
  });
}

/** Upsert the article, never replacing full text with an abstract; returns what is stored. */
export function saveArticle(
  conn: Connection,
  runId: string,
  uid: string,
  record: Record<string, any>,
  fetched: readonly unknown[],
): [string, string, string, string, string] {
  let [text, contentType, sourceUrl, method] = fetched.slice(0, 4) as [string, string, string, string];
  let authors: any = truthy(get(record, "authors")) ? record.authors : [];
  if (typeof authors === "string") authors = [authors];
  return transaction(conn, () => {
    const existing = conn.execute(
      "SELECT full_text, content_type, source_url, fetch_method FROM articles WHERE uid=?",
      [uid],
    ).fetchone();
    if (existing && existing.content_type === "full_text" && contentType === "abstract_only") {
      [text, contentType] = [existing.full_text, "full_text"];
      [sourceUrl, method] = [existing.source_url, existing.fetch_method];
    }
    const digest = sha256(text);
    const stamp = now();
    conn.execute(
      `INSERT INTO articles (uid, title, authors_json, first_author, journal, pub_date, doi,
                 url, abstract, full_text, content_type, content_sha256, source_url, fetch_method,
                 fetched_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(uid) DO UPDATE SET
                 title=COALESCE(excluded.title, articles.title),
                 authors_json=excluded.authors_json, first_author=excluded.first_author,
                 journal=COALESCE(excluded.journal, articles.journal),
                 pub_date=COALESCE(excluded.pub_date, articles.pub_date),
                 doi=COALESCE(excluded.doi, articles.doi), url=COALESCE(excluded.url, articles.url),
                 abstract=COALESCE(excluded.abstract, articles.abstract),
                 full_text=excluded.full_text, content_type=excluded.content_type,
                 content_sha256=excluded.content_sha256, source_url=excluded.source_url,
                 fetch_method=excluded.fetch_method, fetched_at=excluded.fetched_at,
                 updated_at=excluded.updated_at`,
      bind([
        uid, get(record, "title"), dumps(authors, { ensureAscii: false }),
        truthy(authors) ? authors[0] : null, get(record, "journal"),
        get(record, "publication_date"), get(record, "doi"), get(record, "url"),
        get(record, "abstract"), text, contentType, digest, sourceUrl, method, stamp, stamp,
      ]),
    );
    conn.execute(
      `INSERT INTO source_snapshots
                 (run_id, article_uid, source_url, content_type, content_sha256, fetched_at,
                  search_record_json)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(run_id, article_uid) DO UPDATE SET
                 source_url=excluded.source_url, content_type=excluded.content_type,
                 content_sha256=excluded.content_sha256, fetched_at=excluded.fetched_at,
                 search_record_json=excluded.search_record_json`,
      bind([runId, uid, sourceUrl, contentType, digest, stamp, dumps(record, { ensureAscii: false })]),
    );
    return [text, contentType, sourceUrl, method, digest];
  });
}

function isCurrent(dir: string, item: Record<string, any>): boolean {
  // Path / name: an absolute name replaces the folder.
  const source = path.resolve(dir, Object.hasOwn(item, "text_file") ? item.text_file : "missing");
  return (
    get(item, "fetch") === "full_text"
    && isFile(source)
    && same(sha256(fs.readFileSync(source)), get(item, "content_sha256"))
  );
}

export async function fetchBatch(
  runId: string,
  uids: string[] | null = null,
  options: { maxItems?: number; retryFailed?: boolean; retryAbstractOnly?: boolean; timeBudget?: number } = {},
): Promise<Record<string, any>> {
  const { maxItems = 5, retryFailed = false, retryAbstractOnly = false, timeBudget = TIME_BUDGET } = options;
  ncbiEmail({ required: true });
  const [project, dir] = locate(runId);
  const projectSettings = loadSettings(project.root);
  const config = projectSettings.fetch;
  // A bot's standing run grows every run; its intake is capped by bot.max_new_articles instead.
  const limit = projectSettings.mode === "bot" ? null : config.limit;
  const started = hooks.monotonic();
  return lockedRun(dir, async manifest => {
    requireSelectionComplete(manifest, "fetch");
    const articles = manifest.articles;
    // Highest-ranked first, so a fetch limit keeps the most relevant articles.
    const rankKey = (uid: string): [number, number] => {
      const rank = get(articles[uid], "rank");
      return [rank === null ? 1 : 0, truthy(rank) ? Number(rank) : 0];
    };
    const chosen = selectedUids(manifest, uids)
      .map(uid => ({ uid, key: rankKey(uid) }))
      .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1])
      .map(entry => entry.uid);
    const explicit = truthy(uids);
    const retrying = truthy(retryFailed) || truthy(retryAbstractOnly);
    // A retry pass tries each failed/abstract-only article once, so repeated calls finish.
    let retryKey: any = null;
    if (retrying) {
      if (!Object.hasOwn(manifest, "fetch_retry_pass")) manifest.fetch_retry_pass = now();
      retryKey = manifest.fetch_retry_pass;
    }

    const todo = (uid: string): boolean => {
      const item = articles[uid];
      if (explicit) return !isCurrent(dir, item);
      if (retrying && same(get(item, "fetch_retry"), retryKey)) return false; // already retried in this pass; do not loop on permanent failures
      return (
        item.fetch === "pending"
        || (truthy(retryFailed) && item.fetch === "failed")
        || (truthy(retryAbstractOnly) && item.fetch === "abstract_only")
      );
    };

    let queue = chosen.filter(todo);
    const skippedNow: string[] = [];
    if (limit !== null && limit !== undefined && !explicit) {
      const attempted = chosen.filter(uid => !["pending", "skipped"].includes(articles[uid].fetch)).length;
      const room = Math.max(0, limit - attempted);
      for (const uid of queue.filter(u => articles[u].fetch === "pending").slice(room)) {
        articles[uid].fetch = "skipped";
        articles[uid].error = `over the project's fetch limit (${limit})`;
        skippedNow.push(uid);
      }
      if (skippedNow.length) saveRun(dir, manifest);
      queue = queue.filter(uid => !skippedNow.includes(uid));
    }
    const processed: Record<string, any>[] = [];
    let stopped = "done";
    await databaseAsync(project.db, async conn => {
      for (const uid of queue) {
        if (processed.length >= maxItems) {
          stopped = "max_items";
          break;
        }
        if (processed.length && hooks.monotonic() - started > timeBudget) {
          stopped = "time_budget";
          break;
        }
        const item = articles[uid];
        if (retrying && item.fetch !== "pending") item.fetch_retry = retryKey;
        try {
          const fetched = await fetchContent(item.record, { abstractOnly: config.mode === "abstract_only" });
          const [text, contentType, sourceUrl, method, digest] = saveArticle(conn, runId, uid, item.record, fetched);
          const relative = `sources/${sha256(uid)}.txt`;
          atomicText(path.join(dir, relative), text);
          Object.assign(item, {
            fetch: contentType,
            wiki: same(get(item, "content_sha256"), digest) ? item.wiki : "pending",
            text_file: relative,
            content_sha256: digest,
            source_url: sourceUrl,
            fetch_method: method,
            fetched_at: now(),
          });
          delete item.error;
          if (method === fetched[3]) item.fetch_details = truthy(fetched[4]) ? fetched[4] : null; // otherwise earlier full text was kept, with its details
        } catch (error) {
          if (!(isOsError(error) || isValueError(error))) throw error;
          item.fetch = "failed";
          item.error = pySlice(errorText(error), 0, 300);
        }
        saveRun(dir, manifest);
        processed.push({
          uid,
          fetch: item.fetch,
          fetch_method: get(item, "fetch_method"),
          error: get(item, "error"),
        });
      }
    });
    const done = new Set(processed.map(entry => entry.uid));
    const remaining = queue.filter(uid => !done.has(uid)).length;
    if (retrying && !remaining) {
      delete manifest.fetch_retry_pass;
      for (const item of Object.values<any>(articles)) delete item.fetch_retry;
      saveRun(dir, manifest);
    }
    return {
      run_id: runId,
      processed,
      remaining,
      stopped_reason: remaining ? stopped : "done",
      fetch: summary(manifest).fetch,
      skipped_over_limit: skippedNow,
      note: "abstract_only articles have no retrievable full text; never describe them as full text",
    };
  });
}

/** What tests replace (Python's tests patch these module attributes, and time.monotonic). */
export const hooks = { safeHttp, unpaywallLocations, pdfText, monotonic };
