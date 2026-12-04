/** Bounded, resumable retrieval of included articles (fetch.py). */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Element, XmlError, fromstring } from "./compat/etree.ts";
import { JSONDecodeError, dumps, isPyFloat, loads } from "./compat/json.ts";
import { isFile } from "./compat/paths.ts";
import {
  OSError_, PyException, TimeoutError_, TypeError_, ValueError, errorText, isOSError, pyLen, pySlice, pyStrip, pyTypeName, repr, same,
  squash, truthy,
} from "./compat/py.ts";
import { quote, urlencode } from "./compat/url.ts";
import { ncbiApiKey, ncbiEmail, userPath } from "./config.ts";
import { pdfPageTexts } from "./pdf.ts";
import { locate } from "./projects.ts";
import { fetchOrder, limitPlan, requireSelectionComplete, selectedUids, summary } from "./runs.ts";
import { loadSettings } from "./settings.ts";
import { type Connection, type SqlValue, atomicText, database, databaseAsync, lockedRun, now, saveRun, transaction } from "./store.ts";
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

export { OSError_ };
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
const isOsError = (e: unknown): boolean => isOSError(e);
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

/** Pages read from a PDF. */
export const PDF_PAGES = 80;

const isPdf = (data: Uint8Array): boolean => Buffer.from(data.subarray(0, 5)).equals(Buffer.from("%PDF-"));

/** Plain text of a PDF, one block per page, with line-break hyphenation undone. */
export async function pdfText(data: Uint8Array): Promise<string> {
  return (await pdfPages(data)).filter(text => text).join("\n\n");
}

/** Each page's plain text (empty for a page without text), with line-break hyphenation undone. */
export async function pdfPages(data: Uint8Array): Promise<string[]> {
  if (!isPdf(data)) throw new ValueError("Not a PDF (the host may require a browser or a login)");
  return (await pdfPageTexts(data, PDF_PAGES)).map(raw => squash(raw.replace(HYPHEN_BREAK, "$1$2")));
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
    const chosen = fetchOrder(articles, selectedUids(manifest, uids));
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
        // Skipped for the fetch limit: fetched once the limit is raised or removed.
        || item.fetch === "skipped"
        || (truthy(retryFailed) && item.fetch === "failed")
        || (truthy(retryAbstractOnly) && item.fetch === "abstract_only")
      );
    };

    let queue = chosen.filter(todo);
    const skippedNow: string[] = [];
    if (!explicit) {
      const over = new Set(limitPlan(articles, chosen, limit).over);
      let changed = false;
      for (const uid of queue) {
        const item = articles[uid];
        if (over.has(uid) && item.fetch === "pending") {
          item.fetch = "skipped";
          item.error = `over the project's fetch limit (${limit})`;
          skippedNow.push(uid);
          changed = true;
        } else if (!over.has(uid) && item.fetch === "skipped") {
          item.fetch = "pending";
          delete item.error;
          changed = true;
        }
      }
      if (changed) saveRun(dir, manifest);
      queue = queue.filter(uid => !over.has(uid));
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

// ---------------------------------------------------------------------------------------------
// Full text found outside the fetch's sources

/** Letters and digits only, lower case, single spaces: a title as it can be found in PDF text. */
function plain(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Whether the text names the article: its title, or its DOI. */
export function namesArticle(text: string, record: Record<string, any>): boolean {
  const title = plain(str(get(record, "title") || ""));
  if (title.length >= 10 && plain(text).includes(title)) return true;
  const doi = str(get(record, "doi") || "").toLowerCase().replace(/\s+/g, "");
  return doi.length > 0 && text.toLowerCase().replace(/\s+/g, "").includes(doi);
}

/**
 * Store the full text of an included article from a PDF the researcher or the agent found: at an
 * open-access URL, or already downloaded to this computer (for sites that refuse automated
 * downloads). The text must name the article's title or DOI unless the researcher confirms it is
 * the article. It then counts as full text like any fetched article, and the wiki reads it again.
 */
export async function addFullText(
  runId: string,
  uid: string,
  options: { url?: string | null; path?: string | null; firstPage?: number | null; lastPage?: number | null; confirmed?: boolean } = {},
): Promise<Record<string, any>> {
  const url = pyStrip(options.url ?? "");
  const file = pyStrip(options.path ?? "");
  if (!url && !file) throw new ValueError("Give url (an open-access PDF) or path (a PDF already downloaded to this computer)");
  if (url && !/^https?:\/\//i.test(url)) throw new ValueError("url must be an http(s) address");
  const [project, dir] = locate(runId);
  return lockedRun(dir, async manifest => {
    selectedUids(manifest, [uid]); // an included article of this run
    const item = manifest.articles[uid];
    let data: Uint8Array;
    if (file) {
      if (!(path.isAbsolute(file) || file.startsWith("~"))) throw new ValueError("path must be an absolute path to the PDF");
      const resolved = userPath(file);
      if (!isFile(resolved)) throw new ValueError(`No file at ${resolved}`);
      if (fs.statSync(resolved).size > MAX_BODY) throw new ValueError("The file is over the 10 MB limit");
      data = fs.readFileSync(resolved);
    } else {
      try {
        data = await hooks.safeHttp(url);
      } catch (error) {
        if (!(isOsError(error) || isValueError(error))) throw error;
        throw new ValueError(
          `Could not download ${url}: ${pySlice(errorText(error), 0, 200)}. If the site refuses automated downloads, `
          + "the researcher can download the PDF in a browser; then pass its path, with url as where it is published",
        );
      }
    }
    if (!isPdf(data)) {
      throw new ValueError(
        "Not a PDF: the address may lead to a web page, a login or a browser check. Give the PDF itself, or a downloaded copy's path",
      );
    }
    const pages = await hooks.pdfPages(data);
    const first = options.firstPage ?? 1;
    const last = options.lastPage ?? pages.length;
    if (!(first >= 1 && first <= last && last <= pages.length)) {
      throw new ValueError(
        `The PDF has ${pages.length} page(s) med-lit reads (at most ${PDF_PAGES}); first_page and last_page must lie within them`,
      );
    }
    const text = pages.slice(first - 1, last).filter(page => page).join("\n\n");
    if (pyLen(text) < MIN_PDF_TEXT) {
      throw new ValueError(
        `Only ${pyLen(text)} characters of text on pages ${first}-${last}: the PDF may be scanned images, or these are the wrong pages`,
      );
    }
    if (!truthy(options.confirmed) && !namesArticle(text, item.record)) {
      throw new ValueError(
        "The text names neither this article's title nor its DOI. Check that it is the article (in a collection, "
        + "also the pages); if the researcher confirms it is, call add_full_text again with confirmed=true",
      );
    }
    const method = file ? "added_pdf_file" : "added_pdf_url";
    const [stored, , sourceUrl, , digest] = database(project.db, conn => saveArticle(conn, runId, uid, item.record, [text, "full_text", url, method]));
    const relative = `sources/${sha256(uid)}.txt`;
    atomicText(path.join(dir, relative), stored);
    Object.assign(item, {
      fetch: "full_text",
      wiki: same(get(item, "content_sha256"), digest) ? item.wiki : "pending",
      text_file: relative,
      content_sha256: digest,
      source_url: sourceUrl,
      fetch_method: method,
      fetched_at: now(),
      fetch_details: {
        via: "add_full_text",
        url: url || null,
        file: file ? path.basename(file) : null,
        pages: [first, last],
        pdf_sha256: sha256(data),
        confirmed_by_researcher: truthy(options.confirmed),
      },
    });
    delete item.error;
    saveRun(dir, manifest);
    return {
      run_id: runId,
      uid,
      fetch: "full_text",
      fetch_method: method,
      characters: pyLen(stored),
      pages: [first, last],
      source_url: sourceUrl || null,
      wiki: item.wiki,
      note: "Stored as this article's full text; the wiki reads it again. Check the article's license before sharing its wiki page.",
    };
  });
}

/** What tests replace (Python's tests patch these module attributes, and time.monotonic). */
export const hooks = { safeHttp, unpaywallLocations, pdfText, pdfPages, monotonic };
