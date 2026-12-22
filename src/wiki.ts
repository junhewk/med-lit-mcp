/** Agent-driven knowledge graph: paged extraction, lexical entity resolution, synthesis (wiki.py). */
import { createHash } from "node:crypto";
import { casefold } from "./compat/casefold.ts";
import { cpCompare, dumps, loads, pyFloat } from "./compat/json.ts";
import { KeyError, PY_WS, ValueError, pyLen, pyRound, pySlice, pyStrip, repr, same, squash, truthy } from "./compat/py.ts";
import {
  DUPLICATES_CONTRACT,
  EXTRACTION_REMINDER,
  SYNTHESIS_CONTRACT,
  TASK_TOOLS,
  extractionContract,
} from "./contracts.ts";
import { compactSize, fill } from "./limits.ts";
import {
  AliasScanner,
  candidates,
  containsVerbatim,
  findAcronymDefinitions,
  fold,
  looksLikeAcronym,
  nameKey,
  splitAcronym,
} from "./matching.ts";
import { relatedTypes } from "./ontology.ts";
import { type Project, locate, runDir } from "./projects.ts";
import { isEligible, loadManifest } from "./runs.ts";
import { loadSettings } from "./settings.ts";
import { type Connection, type Row, database, databaseAsync, lockedRun, now, questionText, saveRun, transaction } from "./store.ts";

export const PAGE_CHARS = 12_000;
export const MENTION_LIMIT = 30;
export const MENTION_CHARS = 9_000;
export const CITATION = /\[([a-z][a-z0-9_-]*:[A-Za-z0-9._/-]+)\]/g;
export const WIKI_LINK = /\[\[([^[\]|]+)(?:\|[^[\]]*)?\]\]/g;
export const EXCLUDED_NAMES: ReadonlySet<string> = new Set(
  `article|articles|author|authors|cc by|cc by 4.0|copyright|creative commons|
    creative commons attribution license|creative commons attribution license cc-by 4.0|
    creative commons license|epub|journal|open access|paper|papers|pmc|pmc-last-change|pmc-live|
    pmc-release|publication|publications|pubmed|research article|journal article|
    jmir publications inc.|nature publishing group|scientific reports|springer|source|sources|
    study|studies|this study|the study|authors' contributions|conflict of interest|
    funding|acknowledgements|acknowledgments|references|supplementary material|
    spss|ibm spss|ibm spss statistics|spss statistics|stata|sas|graphpad|graphpad prism|prism|nvivo|
    microsoft excel|excel|r software|r statistical software|jamovi|jasp|atlas.ti|maxqda|
    python software|redcap|qualtrics`.replace(/\n/g, "").split("|").map(name => squash(name)),
);
export const MONTHS = [
  "january", "february", "march", "april", "may", "june", "july", "august", "september",
  "october", "november", "december",
];

// ---------------------------------------------------------------------------------------------
// Python helpers

/** d.get(k) */
const get = (d: any, key: string, fallback: any = null): any =>
  (d !== null && typeof d === "object" && Object.hasOwn(d, key) ? d[key] : fallback);
/** d[k]: KeyError when missing. */
function need(d: any, key: string): any {
  if (d === null || typeof d !== "object" || !Object.hasOwn(d, key)) throw new KeyError(key);
  return d[key];
}
/** Entries of a dict-like value (a Map, or an object). */
const entriesOf = <V>(d: Map<any, V> | Record<string, V>): [any, V][] => (d instanceof Map ? [...d.entries()] : Object.entries(d));
const hasKey = (d: Map<any, any> | Record<string, any>, key: any): boolean => (d instanceof Map ? d.has(key) : Object.hasOwn(d, key));
const getKey = (d: Map<any, any> | Record<string, any>, key: any): any => (d instanceof Map ? d.get(key) : d[key]);
/** ",".join("?" * n) */
const marksFor = (n: number): string => Array(n).fill("?").join(",");
/** sorted(numbers) */
const sortedNumbers = (values: Iterable<number>): number[] => [...values].sort((a, b) => a - b);
/** sorted(strings) */
const sortedStrings = (values: Iterable<string>): string[] => [...values].sort(cpCompare);
/** range(n) minus a set, sorted. */
const missing = (count: number, recorded: Set<number>): number[] => {
  const out: number[] = [];
  for (let i = 0; i < count; i++) if (!recorded.has(i)) out.push(i);
  return out;
};
/** str.find in code points. */
function pyFind(haystack: string, needle: string): number {
  const at = haystack.indexOf(needle);
  return at < 0 ? -1 : pyLen(haystack.slice(0, at));
}
/** pattern.findall(text) for a pattern with one group. */
const findall = (pattern: RegExp, text: string): string[] => [...text.matchAll(pattern)].map(m => m[1]);
/** str(x) of a database or JSON value. */
const str = (v: unknown): string => (typeof v === "string" ? v : repr(v));

const SENTENCE_END = new RegExp(`(?<=[.!?])[${PY_WS}]+`, "u");
const SENTENCE_OR_PARAGRAPH = new RegExp(`(?<=[.!?])[${PY_WS}]+|\\n\\n`, "u");

// ---------------------------------------------------------------------------------------------

/** Publication metadata that must never become an entity (port of the Rust filter). */
export function isJunkName(name: string): boolean {
  const value: string = fold(name);
  if (!value || EXCLUDED_NAMES.has(value)) return true;
  if (/^(?:(19|20)\p{Nd}\p{Nd}|2100)$/u.test(value)) return true;
  if (new RegExp(`^(?:(pmc|pubmed|pmid)[${PY_WS}]*:?[${PY_WS}]*\\p{Nd}+)$`, "u").test(value)
    || new RegExp(`^(?:10\\.\\p{Nd}{4,}/[^${PY_WS}]+)$`, "u").test(value)) return true;
  if (["doi:", "license:", "volume ", "issue ", "https://", "http://"].some(prefix => value.startsWith(prefix))) return true;
  if (pyLen(value) <= 40 && MONTHS.some(month => value.includes(month))) {
    const tokens = value.split(/[^a-z0-9]+/);
    const hasYear = tokens.some(token => /^(19|20)[0-9][0-9]$/.test(token));
    const hasDay = tokens.some(token => /^[0-9]+$/.test(token) && Number(token) >= 1 && Number(token) <= 31);
    if (hasYear && hasDay) return true;
  }
  return false;
}

/** Deterministic pages at paragraph, then sentence, then hard boundaries. */
export function paginate(title: string, text: string, size: number = PAGE_CHARS): string[] {
  const units: string[] = [];
  for (let paragraph of `Title: ${title}\n\n${text}`.split("\n\n")) {
    paragraph = pyStrip(paragraph);
    if (!paragraph) continue;
    if (pyLen(paragraph) <= size) {
      units.push(paragraph);
      continue;
    }
    for (let sentence of paragraph.split(SENTENCE_END)) {
      while (pyLen(sentence) > size) {
        units.push(pySlice(sentence, 0, size));
        sentence = pySlice(sentence, size);
      }
      if (sentence) units.push(sentence);
    }
  }
  const pages: string[] = [];
  let current = "";
  let currentLength = 0;
  for (const unit of units) {
    const unitLength = pyLen(unit);
    if (current && currentLength + 2 + unitLength > size) {
      pages.push(current);
      current = unit;
      currentLength = unitLength;
    } else {
      current = current ? `${current}\n\n${unit}` : unit;
      currentLength = currentLength ? currentLength + 2 + unitLength : unitLength;
    }
  }
  if (current) pages.push(current);
  return pages.length ? pages : [`Title: ${title}`];
}

function article(conn: Connection, uid: string): Row {
  const row = conn.execute("SELECT * FROM articles WHERE uid=?", [uid]).fetchone();
  if (row === null) throw new ValueError(`Article ${uid} has not been fetched`);
  return row;
}

const pagesOf = (row: Row): string[] => paginate(str(truthy(row.title) ? row.title : row.uid), str(row.full_text));

/** wiki.full_text_only: the wiki is built only from articles read in full. */
export const fullTextOnly = (project: Project): boolean => loadSettings(project.root).wiki.full_text_only === true;

/** Included articles the wiki is built from: fetched ones, or with onlyFullText those read in full. */
function fetchedUids(manifest: any, onlyFullText = false): string[] {
  const revision = get(manifest, "selection_revision");
  const kinds = onlyFullText ? ["full_text"] : ["full_text", "abstract_only"];
  return Object.entries<any>(need(manifest, "articles"))
    .filter(([, item]) => isEligible(item, revision) && kinds.includes(need(item, "fetch")))
    .map(([uid]) => uid);
}

/** The error when a run has no article for the wiki. */
function noArticles(onlyFullText: boolean): string {
  return onlyFullText
    ? "No included article has full text, and this project's wiki.full_text_only builds the wiki from full text only"
    : "No fetched included articles; run fetch_articles first";
}

/** The error for an article the wiki does not take, saying why when it is the full-text setting. */
function notInWiki(manifest: any, uid: string, onlyFullText: boolean): ValueError {
  const item = get(need(manifest, "articles"), uid);
  if (onlyFullText && get(item, "fetch") === "abstract_only") {
    return new ValueError(`${uid} has only an abstract, and this project's wiki.full_text_only leaves such articles out of the wiki`);
  }
  return new ValueError(`${uid} is not a fetched, included article in this run`);
}

function markStale(conn: Connection, entityIds: Iterable<number>): void {
  for (const entityId of entityIds) conn.execute("UPDATE kg_syntheses SET stale=1 WHERE entity_id=?", [entityId]);
}

/** Drop graph data extracted from an older version of the article text. */
function resetIfChanged(conn: Connection, row: Row): void {
  const old = conn.execute(
    "SELECT 1 FROM kg_extraction_pages WHERE article_uid=? AND content_sha256!=? LIMIT 1",
    [row.uid, row.content_sha256],
  ).fetchone();
  if (!old && (row.kg_sha256 === null || row.kg_sha256 === row.content_sha256)) return;
  transaction(conn, () => {
    const touched = new Set<number>([...conn.execute("SELECT entity_id FROM kg_mentions WHERE article_uid=?", [row.uid])].map(r => r.entity_id));
    conn.execute("DELETE FROM kg_mentions WHERE article_uid=?", [row.uid]);
    conn.execute("DELETE FROM kg_relationship_evidence WHERE article_uid=?", [row.uid]);
    conn.execute(
      "DELETE FROM kg_extraction_pages WHERE article_uid=? AND content_sha256!=?",
      [row.uid, row.content_sha256],
    );
    conn.execute(
      "UPDATE articles SET kg_sha256=NULL, kg_page_count=NULL, kg_completed_at=NULL WHERE uid=?",
      [row.uid],
    );
    markStale(conn, touched);
  });
}

/**
 * Remove an article from the wiki after screening turned it into an exclude.
 *
 * Its mentions, evidence, extraction pages and stored text go; entity pages that cited it are
 * rewritten (or lose their synthesis when too few sources remain). The run keeps its record and
 * screening history, and the article is fetched again if it is ever included again.
 */
export function withdrawArticle(conn: Connection, uid: string, minSources: number): Set<number> {
  return transaction(conn, () => {
    const touched = dropGraph(conn, uid, minSources);
    conn.execute("DELETE FROM articles WHERE uid=?", [uid]);
    return touched;
  });
}

/**
 * Take an article's mentions, relationship evidence and extraction pages out of the graph (inside
 * a transaction). Entity pages that cited it are marked for an update, which lists it among the
 * removed sources; pages left with too few sources lose their synthesis.
 */
function dropGraph(conn: Connection, uid: string, minSources: number): Set<number> {
  const touched = new Set<number>([...conn.execute("SELECT entity_id FROM kg_mentions WHERE article_uid=?", [uid])].map(r => r.entity_id));
  conn.execute("DELETE FROM kg_mentions WHERE article_uid=?", [uid]);
  conn.execute("DELETE FROM kg_relationship_evidence WHERE article_uid=?", [uid]);
  conn.execute(
    "DELETE FROM kg_relationships WHERE id NOT IN (SELECT DISTINCT relationship_id FROM kg_relationship_evidence)",
  );
  conn.execute("DELETE FROM kg_extraction_pages WHERE article_uid=?", [uid]);
  markStale(conn, touched);
  if (touched.size) {
    const marks = marksFor(touched.size);
    conn.execute(
      `DELETE FROM kg_syntheses WHERE entity_id IN (${marks}) AND entity_id IN
                  (SELECT entity_id FROM kg_entity_stats WHERE source_count < ?)`,
      [...touched, minSources],
    );
  }
  return touched;
}

/**
 * wiki.full_text_only: take what was extracted from abstract-only articles out of the graph, so
 * entity pages and the export rest only on articles read in full. The articles stay stored: with
 * the setting off they are extracted again, and full text added later brings them in.
 */
export function leaveOutAbstracts(conn: Connection, minSources: number): string[] {
  const uids: string[] = conn.execute(
    `SELECT uid FROM articles a WHERE content_type='abstract_only'
       AND (kg_sha256 IS NOT NULL OR kg_page_count IS NOT NULL
            OR EXISTS (SELECT 1 FROM kg_extraction_pages p WHERE p.article_uid = a.uid)
            OR EXISTS (SELECT 1 FROM kg_mentions m WHERE m.article_uid = a.uid))
       ORDER BY uid`,
  ).fetchall().map(r => r.uid);
  if (!uids.length) return uids;
  transaction(conn, () => {
    for (const uid of uids) {
      dropGraph(conn, uid, minSources);
      conn.execute("UPDATE articles SET kg_sha256=NULL, kg_page_count=NULL, kg_completed_at=NULL WHERE uid=?", [uid]);
    }
  });
  return uids;
}

function cap(row: Row, maxPages: number | null): number {
  const total = pagesOf(row).length;
  return maxPages ? Math.min(total, maxPages) : total;
}

/**
 * Pages of this article that may be read for and recorded in the wiki: the project's
 * wiki.max_pages (or every page), or a smaller limit stored for the article by an explicit
 * request. Nothing raises it above the project setting; the researcher changes the setting itself
 * with project_settings.
 */
function allowance(row: Row, maxPages: number | null): number {
  const limit = cap(row, maxPages);
  const stored = row.kg_page_count;
  return stored === null ? limit : Math.min(Math.trunc(Number(stored)), limit);
}

/**
 * The article's allowance, stored for reporting. An explicit request sets it anywhere up to the
 * project setting (so a raised setting can extend an article already opened), never above it.
 */
function pageCount(conn: Connection, row: Row, maxPages: number | null, requested: number | null = null): number {
  const count = requested === null || requested === undefined ? allowance(row, maxPages) : Math.min(Math.max(1, requested), cap(row, maxPages));
  if (row.kg_page_count !== count) conn.execute("UPDATE articles SET kg_page_count=? WHERE uid=?", [count, row.uid]);
  return count;
}

function beyondAllowance(page: number, count: number, maxPages: number | null): string {
  const setting = maxPages ? `wiki.max_pages = ${maxPages}` : "every page";
  return (
    `page ${page} is outside this article's extraction allowance (pages 0-${count - 1}; the project setting is `
    + `${setting}). The researcher can change wiki.max_pages with project_settings.`
  );
}

function recordedPages(conn: Connection, uid: string, digest: string): Set<number> {
  return new Set(
    conn.execute(
      "SELECT page_index FROM kg_extraction_pages WHERE article_uid=? AND content_sha256=?",
      [uid, digest],
    ).fetchall().map(r => r.page_index),
  );
}

function pageHeader(
  conn: Connection, runId: string, uids: string[], row: Row, page: number,
  pages: string[], count: number, recorded: Set<number>, remaining: number,
): Record<string, any> {
  const scanner = new AliasScanner(conn.execute("SELECT alias_key, entity_id FROM kg_aliases").fetchall().map(r => [r.alias_key, r.entity_id]));
  const hits = scanner.scan(pages[page]);
  const known: Record<string, any>[] = [];
  const ranked = entriesOf<number>(hits as any).map(([id, n]) => [Number(id), n] as [number, number]).sort((a, b) => b[1] - a[1]);
  for (const [entityId] of ranked.slice(0, 80)) {
    const entity = conn.execute("SELECT id, canonical_name, entity_type FROM kg_entities WHERE id=?", [entityId]).fetchone();
    if (entity) known.push({ id: entity.id, name: entity.canonical_name, type: entity.entity_type });
  }
  const marks = marksFor(uids.length);
  const frequent = conn.execute(
    `SELECT e.id, e.canonical_name, e.entity_type, COUNT(DISTINCT m.article_uid) AS n
                FROM kg_mentions m JOIN kg_entities e ON e.id = m.entity_id
                WHERE m.article_uid IN (${marks}) GROUP BY e.id ORDER BY n DESC, e.id LIMIT 30`,
    uids,
  ).fetchall().map(r => ({ id: r.id, name: r.canonical_name, type: r.entity_type, sources: r.n }));
  const header: Record<string, any> = {
    run_id: runId,
    uid: row.uid,
    title: row.title,
    content_type: row.content_type,
    content_sha256: row.content_sha256,
    page,
    page_count: count,
    pages_recorded: sortedNumbers(recorded),
    remaining_articles: remaining,
    research_question: questionText(runDir(runId)),
    known_entities: known,
    frequent_entities: frequent,
    instructions: EXTRACTION_REMINDER,
  };
  if (row.content_type === "abstract_only") {
    header.notice = "Only the abstract is available for this article; never describe it as full text.";
  }
  return header;
}

/**
 * Mark articles whose allowance is fully recorded as extracted (the allowance was lowered after
 * their last page was recorded, so record_extraction did not see them finish).
 */
async function completeExtracted(runId: string, uids: string[]): Promise<void> {
  const [project, dir] = locate(runId);
  await lockedRun(dir, manifest => database(project.db, conn => {
    for (const uid of uids) {
      const row = article(conn, uid);
      if (row.kg_sha256 === row.content_sha256) continue;
      const recorded = recordedPages(conn, uid, row.content_sha256);
      if (missing(allowance(row, loadSettings(project.root).wiki.max_pages), recorded).length) continue;
      conn.execute("UPDATE articles SET kg_sha256=?, kg_completed_at=? WHERE uid=?", [row.content_sha256, now(), uid]);
      const hasMentions = conn.execute("SELECT 1 FROM kg_mentions WHERE article_uid=? LIMIT 1", [uid]).fetchone();
      manifest.articles[uid].wiki = hasMentions ? "kg_complete" : "no_entities";
      delete manifest.articles[uid].wiki_completed_at;
    }
    saveRun(dir, manifest);
  }));
}

/**
 * Return {header, text} for the next unextracted page, or {done: true}.
 *
 * With uid, only that article's pages are served, so one worker can own one article.
 */
export async function nextArticle(runId: string, maxPages: number | null = null, uid: string | null = null): Promise<Record<string, any>> {
  const [result, finished] = nextArticleNow(runId, maxPages ?? null, uid ?? null);
  if (finished.length) await completeExtracted(runId, finished);
  if (truthy(get(result, "done")) && (uid === null || uid === undefined)) await finishArticles(runId);
  return result;
}

function nextArticleNow(runId: string, maxPages: number | null, uid: string | null): [Record<string, any>, string[]] {
  const [project] = locate(runId);
  const manifest = loadManifest(runId);
  const settings = loadSettings(project.root).wiki;
  const onlyFullText = settings.full_text_only === true;
  const runUids = fetchedUids(manifest, onlyFullText);
  if (!runUids.length) throw new ValueError(noArticles(onlyFullText));
  if (uid !== null && !runUids.includes(uid)) throw notInWiki(manifest, uid, onlyFullText);
  const uids = uid !== null ? [uid] : runUids;
  const requested = maxPages;
  maxPages = settings.max_pages;
  const finished: string[] = [];
  return database(project.db, conn => {
    if (onlyFullText) leaveOutAbstracts(conn, settings.min_sources);
    const pending: [Row, number, number[]][] = [];
    for (const candidate of uids) {
      let row = conn.execute("SELECT * FROM articles WHERE uid=?", [candidate]).fetchone();
      if (row === null) continue;
      resetIfChanged(conn, row);
      row = article(conn, candidate);
      const count = pageCount(conn, row, maxPages, !pending.length ? requested : null);
      const todo = missing(count, recordedPages(conn, candidate, row.content_sha256));
      if (todo.length) {
        pending.push([row, count, todo]);
        if (pending.length > 1) break;
      } else if (row.kg_sha256 !== row.content_sha256) {
        finished.push(candidate);
      }
    }
    if (!pending.length) {
      if (uid !== null) return [{ done: true, run_id: runId, uid, note: "This article is fully extracted" }, finished];
      return [{ done: true, run_id: runId, next: "wiki_tasks(run_id) for the next step" }, finished];
    }
    const [row, count, todo] = pending[0];
    const pages = pagesOf(row);
    const recorded = recordedPages(conn, row.uid, row.content_sha256);
    let remaining = 0;
    for (const other of runUids) {
      const r = conn.execute("SELECT kg_sha256, content_sha256 FROM articles WHERE uid=?", [other]).fetchone();
      if (r && r.kg_sha256 !== r.content_sha256) remaining += 1;
    }
    const header = pageHeader(conn, runId, runUids, row, todo[0], pages, count, recorded, remaining);
    return [{ header, text: pages[todo[0]] }, finished];
  });
}

export function getPage(runId: string, uid: string, page: number): Record<string, any> {
  const [project] = locate(runId);
  const manifest = loadManifest(runId);
  const onlyFullText = fullTextOnly(project);
  const uids = fetchedUids(manifest, onlyFullText);
  if (!uids.includes(uid)) throw notInWiki(manifest, uid, onlyFullText);
  return database(project.db, conn => {
    const row = article(conn, uid);
    const pages = pagesOf(row);
    const maxPages = loadSettings(project.root).wiki.max_pages;
    const count = allowance(row, maxPages);
    if (!(page >= 0 && page < count)) throw new ValueError(beyondAllowance(page, count, maxPages));
    const recorded = recordedPages(conn, uid, row.content_sha256);
    const header = pageHeader(conn, runId, uids, row, page, pages, count, recorded, 0);
    return { header, text: pages[page] };
  });
}

function addAlias(conn: Connection, alias: string, entityId: number, source: string): void {
  const key = nameKey(alias);
  if (key) {
    conn.execute(
      "INSERT OR IGNORE INTO kg_aliases (alias_key, alias, entity_id, source, created_at) VALUES (?, ?, ?, ?, ?)",
      [key, alias, entityId, source, now()],
    );
  }
}

function lookup(conn: Connection, key: string): Row | null {
  return conn.execute(
    `SELECT e.id, e.entity_type, e.name_key FROM kg_aliases a JOIN kg_entities e ON e.id = a.entity_id
           WHERE a.alias_key=?`,
    [key],
  ).fetchone();
}

/** Return (entity_id, action, type_differs); only exact keys or explicit links merge. */
function resolve(conn: Connection, entity: Record<string, any>, definitions: Map<string, string> | Record<string, string>): [number, string, boolean] {
  const name: string = need(entity, "name");
  const entityType = need(entity, "entity_type");
  if (truthy(get(entity, "entity_id"))) {
    const row = conn.execute("SELECT id, entity_type FROM kg_entities WHERE id=?", [entity.entity_id]).fetchone();
    if (row === null) throw new ValueError(`entity_id ${str(entity.entity_id)} does not exist`);
    addAlias(conn, name, row.id, "agent");
    return [row.id, "linked_id", row.entity_type !== entityType];
  }
  const split = splitAcronym(name);
  let [canonical, extra] = split ? [split[0], [split[1]]] : [name, [] as string[]];
  let key = nameKey(canonical);
  const lookups: [string, string][] = [[key, "exact"], ...extra.map(alias => [nameKey(alias), "acronym"] as [string, string])];
  if (looksLikeAcronym(name) && hasKey(definitions, key)) lookups.push([nameKey(getKey(definitions, key)), "acronym"]);
  for (const [acronym, expansion] of entriesOf<string>(definitions)) {
    if (nameKey(expansion) === key) lookups.push([nameKey(acronym), "acronym"]);
  }
  let names = [canonical, ...extra];
  for (const [lookupKey, kind] of lookups) {
    let action = kind;
    const row = lookup(conn, lookupKey);
    if (row) {
      for (const alias of names) addAlias(conn, alias, row.id, "mention");
      if (action === "exact" && row.name_key !== lookupKey) action = "alias";
      return [row.id, action, row.entity_type !== entityType];
    }
  }
  if (looksLikeAcronym(name) && hasKey(definitions, key)) {
    [canonical, names] = [getKey(definitions, key), [getKey(definitions, key), name]];
    key = nameKey(canonical);
  }
  const stamp = now();
  const cursor = conn.execute(
    `INSERT INTO kg_entities (canonical_name, name_key, entity_type, description, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
    [canonical, key, entityType, need(entity, "description"), stamp, stamp],
  );
  const entityId = Number(cursor.lastrowid);
  addAlias(conn, canonical, entityId, "canonical");
  for (const alias of names.slice(1)) addAlias(conn, alias, entityId, "acronym");
  for (const [acronym, expansion] of entriesOf<string>(definitions)) {
    if (nameKey(expansion) === key) addAlias(conn, acronym.toUpperCase(), entityId, "acronym");
  }
  return [entityId, "created", false];
}

function context(page: string, mention: string): string {
  for (let sentence of page.split(SENTENCE_OR_PARAGRAPH)) {
    if (containsVerbatim(sentence, mention)) {
      sentence = squash(sentence);
      if (pyLen(sentence) <= 600) return sentence;
      const at = Math.max(0, pyFind(fold(sentence), fold(mention)) - 250);
      return "…" + pySlice(sentence, at, at + 500) + "…";
    }
  }
  return mention;
}

function queueDuplicates(conn: Connection, entityId: number): Record<string, any>[] {
  const entity = conn.execute("SELECT * FROM kg_entities WHERE id=?", [entityId]).fetchone()!;
  const kinds = relatedTypes(entity.entity_type);
  const marks = marksFor(kinds.length);
  const pool: [number, string][] = conn.execute(
    `SELECT a.entity_id, a.alias_key FROM kg_aliases a JOIN kg_entities e ON e.id = a.entity_id
                WHERE e.entity_type IN (${marks}) AND a.entity_id!=?`,
    [...kinds, entityId],
  ).fetchall().map(r => [r.entity_id, r.alias_key]);
  const distinct = new Set<number>(
    conn.execute("SELECT a, b FROM kg_distinct_pairs WHERE a=? OR b=?", [entityId, entityId]).fetchall()
      .map(r => (r.b === entityId ? r.a : r.b)),
  );
  const found: Record<string, any>[] = [];
  for (const [candidateId, score, reasons] of candidates(entity.name_key, pool)) {
    if (distinct.has(candidateId)) continue;
    conn.execute(
      `INSERT OR IGNORE INTO kg_duplicate_candidates
               (entity_id, candidate_id, score, reasons_json, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`,
      [entityId, candidateId, Number(score), dumps(reasons), now()],
    );
    const other = conn.execute("SELECT canonical_name, entity_type FROM kg_entities WHERE id=?", [candidateId]).fetchone()!;
    found.push({ id: candidateId, name: other.canonical_name, type: other.entity_type, score: pyFloat(Number(score)), reasons });
  }
  return found;
}

export async function recordExtraction(
  runId: string,
  uid: string,
  contentSha256: string,
  page: number,
  entities: Record<string, any>[],
  relationships: Record<string, any>[],
  options: { client?: string | null } = {},
): Promise<Record<string, any>> {
  const client = options.client ?? null;
  const [project, dir] = locate(runId);
  const onlyFullText = fullTextOnly(project);
  return lockedRun(dir, manifest => {
    if (!fetchedUids(manifest, onlyFullText).includes(uid)) throw notInWiki(manifest, uid, onlyFullText);
    return database(project.db, conn => {
      const row = article(conn, uid);
      if (row.content_sha256 !== contentSha256) throw new ValueError("Article text changed; call next_wiki_article again");
      const pages = pagesOf(row);
      const maxPages = loadSettings(project.root).wiki.max_pages;
      const count = allowance(row, maxPages);
      if (!(page >= 0 && page < count)) throw new ValueError(beyondAllowance(page, count, maxPages));
      const text = pages[page];
      const title = str(truthy(row.title) ? row.title : "");
      const definitions = findAcronymDefinitions(str(row.full_text));
      const accepted: Record<string, any>[] = [], rejected: Record<string, any>[] = [], duplicates: Record<string, any>[] = [];
      let recordedRelationships = 0;
      transaction(conn, () => {
        const touched = new Set<number>(
          conn.execute("SELECT entity_id FROM kg_mentions WHERE article_uid=? AND page_index=?", [uid, page]).fetchall().map(r => r.entity_id),
        );
        conn.execute("DELETE FROM kg_mentions WHERE article_uid=? AND page_index=?", [uid, page]);
        conn.execute("DELETE FROM kg_relationship_evidence WHERE article_uid=? AND page_index=?", [uid, page]);
        const ids = new Map<string, number>();
        const setdefault = (key: string, id: number) => { if (!ids.has(key)) ids.set(key, id); };
        const created: number[] = [];
        entities.forEach((entity, index) => {
          const name = squash(need(entity, "name"));
          const mention = squash(need(entity, "mention"));
          let reason: string | null = null;
          if (isJunkName(name)) reason = "publication metadata is not an entity";
          else if (!(containsVerbatim(text, mention) || containsVerbatim(title, mention))) reason = "mention is not a verbatim quote from this page";
          if (reason) {
            rejected.push({ kind: "entity", index, name, reason });
            return;
          }
          const [entityId, action, typeDiffers] = resolve(conn, { ...entity, name }, definitions);
          if (action === "created") created.push(entityId);
          conn.execute(
            `INSERT OR IGNORE INTO kg_mentions
                           (article_uid, entity_id, page_index, mention_text, context, description, role)
                           VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [uid, entityId, page, mention, context(text, mention), need(entity, "description"), get(entity, "role")],
          );
          touched.add(entityId);
          const split = splitAcronym(name);
          for (const alias of [name, mention, ...(split ?? [])]) setdefault(nameKey(alias), entityId);
          const canonical = conn.execute("SELECT canonical_name FROM kg_entities WHERE id=?", [entityId]).scalar();
          setdefault(nameKey(canonical), entityId);
          accepted.push({
            name, entity_id: entityId, canonical_name: canonical, action,
            type_differs: typeDiffers, role: get(entity, "role"),
          });
        });
        relationships.forEach((relation, index) => {
          const source = ids.get(nameKey(need(relation, "source"))) ?? null;
          const target = ids.get(nameKey(need(relation, "target"))) ?? null;
          const evidence = squash(need(relation, "evidence"));
          let reason: string | null = null;
          if (source === null || target === null) reason = "source and target must be accepted entities from this call";
          else if (source === target) reason = "a relationship needs two different entities";
          else if (!containsVerbatim(text, evidence)) reason = "evidence is not a verbatim quote from this page";
          if (reason) {
            rejected.push({ kind: "relationship", index, name: need(relation, "relationship"), reason });
            return;
          }
          const kind = squash(casefold(need(relation, "relationship")));
          const detail = truthy(get(relation, "detail")) ? relation.detail : null;
          conn.execute(
            `INSERT INTO kg_relationships (source_entity_id, target_entity_id, relationship_type, detail)
                           VALUES (?, ?, ?, ?) ON CONFLICT (source_entity_id, target_entity_id, relationship_type) DO NOTHING`,
            [source, target, kind, detail],
          );
          const relationshipId = conn.execute(
            "SELECT id FROM kg_relationships WHERE source_entity_id=? AND target_entity_id=? AND relationship_type=?",
            [source, target, kind],
          ).scalar();
          conn.execute(
            `INSERT OR REPLACE INTO kg_relationship_evidence
                           (relationship_id, article_uid, page_index, evidence, detail) VALUES (?, ?, ?, ?, ?)`,
            [relationshipId, uid, page, evidence, detail],
          );
          recordedRelationships += 1;
        });
        conn.execute(
          `INSERT OR REPLACE INTO kg_extraction_pages
                       (article_uid, content_sha256, page_index, page_count, payload_json, client, recorded_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [uid, contentSha256, page, count, dumps({ entities, relationships }), client, now()],
        );
        markStale(conn, touched);
        for (const entityId of created) {
          const found = queueDuplicates(conn, entityId);
          if (found.length) {
            const name = accepted.find(item => item.entity_id === entityId)!.canonical_name;
            duplicates.push({ entity_id: entityId, name, candidates: found });
          }
        }
      });
      const remainingPages = missing(count, recordedPages(conn, uid, contentSha256));
      let status = manifest.articles[uid].wiki;
      if (!remainingPages.length) {
        conn.execute("UPDATE articles SET kg_sha256=?, kg_completed_at=? WHERE uid=?", [contentSha256, now(), uid]);
        const hasMentions = conn.execute("SELECT 1 FROM kg_mentions WHERE article_uid=? LIMIT 1", [uid]).fetchone();
        status = hasMentions ? "kg_complete" : "no_entities";
        manifest.articles[uid].wiki = status;
        delete manifest.articles[uid].wiki_completed_at;
        saveRun(dir, manifest);
      }
      return {
        uid,
        page,
        accepted,
        rejected,
        relationships_recorded: recordedRelationships,
        possible_duplicates: duplicates,
        pages_remaining: remainingPages,
        article_wiki_status: status,
        note: duplicates.length
          ? "Resolve possible_duplicates with resolve_duplicates (merge or distinct) before synthesis."
          : null,
      };
    });
  });
}

function entityBrief(conn: Connection, entityId: number): Record<string, any> {
  const entity = conn.execute("SELECT * FROM kg_entities WHERE id=?", [entityId]).fetchone();
  if (entity === null) throw new ValueError(`Entity ${entityId} does not exist`);
  const stats = conn.execute("SELECT * FROM kg_entity_stats WHERE entity_id=?", [entityId]).fetchone();
  const aliases = conn.execute("SELECT alias FROM kg_aliases WHERE entity_id=? ORDER BY alias", [entityId]).fetchall().map(r => r.alias);
  return {
    id: entityId,
    name: entity.canonical_name,
    type: entity.entity_type,
    description: entity.description,
    aliases: aliases.slice(0, 12),
    source_count: stats ? stats.source_count : 0,
  };
}

export function findEntities(project: Project, query: string, entityType: string | null = null, limit = 10): Record<string, any>[] {
  const key = nameKey(query);
  if (!key) throw new ValueError("query is empty");
  return database(project.db, conn => {
    const sql = "SELECT a.entity_id, a.alias_key FROM kg_aliases a JOIN kg_entities e ON e.id = a.entity_id";
    const rows = conn.execute(sql + (entityType ? " WHERE e.entity_type=?" : ""), entityType ? [entityType] : []).fetchall();
    const scored = new Map<number, number>();
    const better = (id: number, score: number) => {
      const old = scored.get(id) ?? 0;
      scored.set(id, score > old ? score : old);
    };
    for (const { entity_id: entityId, alias_key: aliasKey } of rows) {
      if (aliasKey.includes(key)) better(entityId, key !== aliasKey ? 0.8 : 1.0);
    }
    for (const [entityId, score] of candidates(key, rows.map(r => [r.entity_id, r.alias_key] as [number, string]), { threshold: 0.5, limit })) {
      better(entityId, Number(score));
    }
    const ranked = [...scored.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
    return ranked.map(([entityId, score]) => ({ ...entityBrief(conn, entityId), score: pyRound(score, 3) }));
  });
}

export function mergeEntities(
  project: Project,
  keepId: number,
  mergeIds: number[],
  options: { canonicalName?: string | null; entityType?: string | null; reason?: string | null } = {},
): Record<string, any> {
  let canonicalName = options.canonicalName ?? null;
  const entityType = options.entityType ?? null;
  const reason = options.reason === undefined ? "" : options.reason;
  return database(project.db, conn => transaction(conn, () => {
    if (conn.execute("SELECT 1 FROM kg_entities WHERE id=?", [keepId]).fetchone() === null) {
      throw new ValueError(`Entity ${keepId} does not exist`);
    }
    const merged: Record<string, any>[] = [];
    for (const mergeId of [...new Set(mergeIds)]) {
      if (mergeId === keepId) continue;
      const other = conn.execute("SELECT * FROM kg_entities WHERE id=?", [mergeId]).fetchone();
      if (other === null) throw new ValueError(`Entity ${mergeId} does not exist`);
      conn.execute("UPDATE OR IGNORE kg_mentions SET entity_id=? WHERE entity_id=?", [keepId, mergeId]);
      conn.execute(
        "UPDATE kg_aliases SET entity_id=?, source=CASE WHEN source='canonical' THEN 'merge' ELSE source END WHERE entity_id=?",
        [keepId, mergeId],
      );
      for (const relation of conn.execute(
        "SELECT * FROM kg_relationships WHERE source_entity_id=? OR target_entity_id=?", [mergeId, mergeId],
      ).fetchall()) {
        const source = relation.source_entity_id === mergeId ? keepId : relation.source_entity_id;
        const target = relation.target_entity_id === mergeId ? keepId : relation.target_entity_id;
        if (source === target) {
          conn.execute("DELETE FROM kg_relationships WHERE id=?", [relation.id]);
          continue;
        }
        const existing = conn.execute(
          `SELECT id FROM kg_relationships WHERE source_entity_id=? AND target_entity_id=?
                       AND relationship_type=? AND id!=?`,
          [source, target, relation.relationship_type, relation.id],
        ).fetchone();
        if (existing) {
          conn.execute(
            "UPDATE OR IGNORE kg_relationship_evidence SET relationship_id=? WHERE relationship_id=?",
            [existing.id, relation.id],
          );
          conn.execute("DELETE FROM kg_relationships WHERE id=?", [relation.id]);
        } else {
          conn.execute(
            "UPDATE kg_relationships SET source_entity_id=?, target_entity_id=? WHERE id=?",
            [source, target, relation.id],
          );
        }
      }
      for (const { a, b } of conn.execute("SELECT a, b FROM kg_distinct_pairs WHERE a=? OR b=?", [mergeId, mergeId]).fetchall()) {
        const partner = a === mergeId ? b : a;
        conn.execute("DELETE FROM kg_distinct_pairs WHERE a=? AND b=?", [a, b]);
        if (partner !== keepId) {
          conn.execute(
            "INSERT OR IGNORE INTO kg_distinct_pairs (a, b, reason, decided_at) VALUES (?, ?, 'carried over by merge', ?)",
            [Math.min(partner, keepId), Math.max(partner, keepId), now()],
          );
        }
      }
      conn.execute(
        "INSERT INTO kg_merge_log (kept_id, merged_id, merged_name, reason, merged_at) VALUES (?, ?, ?, ?, ?)",
        [keepId, mergeId, other.canonical_name, reason, now()],
      );
      conn.execute("DELETE FROM kg_entities WHERE id=?", [mergeId]);
      merged.push({ id: mergeId, name: other.canonical_name });
    }
    if (canonicalName) {
      canonicalName = squash(canonicalName);
      const key = nameKey(canonicalName);
      const owner = lookup(conn, key);
      if (owner && owner.id !== keepId) throw new ValueError(`'${canonicalName}' already names entity ${owner.id}; merge it instead`);
      conn.execute(
        "UPDATE kg_entities SET canonical_name=?, name_key=?, page_name=NULL, updated_at=? WHERE id=?",
        [canonicalName, key, now(), keepId],
      );
      addAlias(conn, canonicalName, keepId, "agent");
    }
    if (entityType) conn.execute("UPDATE kg_entities SET entity_type=?, updated_at=? WHERE id=?", [entityType, now(), keepId]);
    markStale(conn, [keepId]);
    return { ...entityBrief(conn, keepId), merged };
  }));
}

export function listDuplicateCandidates(project: Project, runId: string | null = null, limit = 20): Record<string, any> {
  return database(project.db, conn => {
    const rows = conn.execute(
      "SELECT * FROM kg_duplicate_candidates WHERE status='pending' ORDER BY score DESC",
    ).fetchall();
    let allowed: Set<number> | null = null;
    if (runId) {
      const uids = fetchedUids(loadManifest(runId), fullTextOnly(project));
      const marks = marksFor(uids.length);
      allowed = new Set(conn.execute(`SELECT DISTINCT entity_id FROM kg_mentions WHERE article_uid IN (${marks})`, uids).fetchall().map(r => r.entity_id));
    }
    const pairs: Record<string, any>[] = [];
    for (const row of rows) {
      if (allowed !== null && !allowed.has(row.entity_id) && !allowed.has(row.candidate_id)) continue;
      // score is a REAL column: a whole value prints as 1.0, as Python's float.
      const pair: Record<string, any> = { score: pyFloat(row.score), reasons: loads(row.reasons_json) };
      for (const [side, entityId] of [["entity", row.entity_id], ["candidate", row.candidate_id]] as [string, number][]) {
        const example = conn.execute(
          "SELECT context FROM kg_mentions WHERE entity_id=? ORDER BY id LIMIT 1", [entityId],
        ).fetchone();
        pair[side] = { ...entityBrief(conn, entityId), example: example ? example.context : null };
      }
      pairs.push(pair);
    }
    return { total: pairs.length, pairs: pairs.slice(0, limit) };
  });
}

export function resolveDuplicates(project: Project, decisions: Record<string, any>[]): Record<string, any> {
  const results: Record<string, any>[] = [];
  for (const decision of decisions) {
    const [entityId, candidateId] = [need(decision, "entity_id"), need(decision, "candidate_id")];
    if (need(decision, "action") === "merge") {
      const [keep, other] = get(decision, "keep", "candidate") === "candidate" ? [candidateId, entityId] : [entityId, candidateId];
      results.push({ action: "merge", ...mergeEntities(project, keep, [other], { reason: get(decision, "reason", "") }) });
      continue;
    }
    database(project.db, conn => transaction(conn, () => {
      conn.execute(
        "INSERT OR IGNORE INTO kg_distinct_pairs (a, b, reason, decided_at) VALUES (?, ?, ?, ?)",
        [Math.min(entityId, candidateId), Math.max(entityId, candidateId), get(decision, "reason"), now()],
      );
      conn.execute(
        `UPDATE kg_duplicate_candidates SET status='distinct'
                   WHERE (entity_id=? AND candidate_id=?) OR (entity_id=? AND candidate_id=?)`,
        [entityId, candidateId, candidateId, entityId],
      );
    }));
    results.push({ action: "distinct", entity_id: entityId, candidate_id: candidateId });
  }
  const pending = database(project.db, conn => conn.execute("SELECT COUNT(*) FROM kg_duplicate_candidates WHERE status='pending'").scalar());
  return { results, pending_duplicates: pending };
}

/** Mentions and sources an entity's current page was written from. */
function coverage(conn: Connection, entityId: number): [Set<number>, Set<string>] {
  const covered = new Set<number>(conn.execute("SELECT mention_id FROM kg_synthesis_mentions WHERE entity_id=?", [entityId]).fetchall().map(r => r.mention_id));
  const row = conn.execute("SELECT sources_json FROM kg_syntheses WHERE entity_id=?", [entityId]).fetchone();
  return [covered, row ? new Set<string>(loads(row.sources_json || "[]")) : new Set<string>()];
}

type Pending = { new: Row[]; substantive: number; removed: string[]; due: boolean };

/**
 * What a written page does not reflect yet: new mentions and withdrawn sources.
 *
 * An update is due for new mentions that say something about the entity; a mention whose role
 * is only the study's setting ("context") does not by itself change the page.
 */
function pendingOf(conn: Connection, entityId: number): Pending {
  const [covered, cited] = coverage(conn, entityId);
  const rows = conn.execute("SELECT id, article_uid, role FROM kg_mentions WHERE entity_id=?", [entityId]).fetchall();
  const fresh = rows.filter(row => !covered.has(row.id));
  const present = new Set(rows.map(row => row.article_uid));
  const removed = sortedStrings([...cited].filter(uid => !present.has(uid)));
  const substantive = fresh.filter(row => row.role !== "context");
  return { new: fresh, substantive: substantive.length, removed, due: Boolean(substantive.length || removed.length) };
}

/** Mark setting-only new mentions as covered: the page's source list shows them already. */
function absorb(conn: Connection, entityId: number, pending: Pending): void {
  transaction(conn, () => {
    conn.executemany(
      "INSERT OR IGNORE INTO kg_synthesis_mentions (entity_id, mention_id) VALUES (?, ?)",
      pending.new.map(row => [entityId, row.id]),
    );
    const sources = sortedStrings(new Set(conn.execute("SELECT DISTINCT article_uid FROM kg_mentions WHERE entity_id=?", [entityId]).fetchall().map(r => r.article_uid)));
    conn.execute("UPDATE kg_syntheses SET stale=0, sources_json=? WHERE entity_id=?", [dumps(sources), entityId]);
  });
}

/**
 * The evidence for writing a new entity page, or for updating a written one.
 *
 * mode "new": all mentions (up to the limits). mode "update": the current page in full plus only
 * the mentions added since it was written, and the sources withdrawn since.
 */
export function synthesisContext(conn: Connection, entityId: number): Record<string, any> {
  const brief = entityBrief(conn, entityId);
  const current = conn.execute("SELECT * FROM kg_syntheses WHERE entity_id=?", [entityId]).fetchone();
  const [covered, cited] = current ? coverage(conn, entityId) : [new Set<number>(), new Set<string>()];
  const rows = conn.execute(
    `SELECT m.id, m.article_uid, m.page_index, m.mention_text, m.context, m.description, m.role,
                  a.title, a.pub_date, a.content_type
           FROM kg_mentions m JOIN articles a ON a.uid = m.article_uid
           WHERE m.entity_id=? ORDER BY a.pub_date DESC, m.article_uid, m.page_index, m.id`,
    [entityId],
  ).fetchall();
  const byArticle = new Map<string, Row[]>();
  for (const row of rows) {
    if (!byArticle.has(row.article_uid)) byArticle.set(row.article_uid, []);
    byArticle.get(row.article_uid)!.push(row);
  }
  const sources = [...byArticle.entries()].map(([uid, group]) => ({
    uid,
    title: group[0].title,
    year: pySlice(str(truthy(group[0].pub_date) ? group[0].pub_date : ""), 0, 4) || null,
    content_type: group[0].content_type,
    roles: sortedStrings(new Set(group.filter(row => truthy(row.role)).map(row => row.role as string))),
    ...(current ? { new: !cited.has(uid) } : {}),
  }));
  const pool = new Map<string, Row[]>();
  for (const [uid, group] of byArticle) {
    const fresh = group.filter(row => !covered.has(row.id));
    if (fresh.length) pool.set(uid, fresh);
  }
  const mentions: Record<string, any>[] = [];
  let used = 0;
  const depthCount = Math.max(0, ...[...pool.values()].map(group => group.length));
  for (let depth = 0; depth < depthCount; depth++) {
    for (const group of pool.values()) {
      if (depth < group.length && mentions.length < MENTION_LIMIT) {
        const row = group[depth];
        const size = pyLen(row.context) + pyLen(row.description || "");
        if (used + size > MENTION_CHARS && mentions.length) continue;
        used += size;
        mentions.push({
          id: row.id, uid: row.article_uid, page: row.page_index, role: row.role,
          context: row.context, description: row.description,
        });
      }
    }
  }
  const removed = current ? sortedStrings([...cited].filter(uid => !byArticle.has(uid))) : [];
  const relations: Record<string, any>[] = [];
  for (const row of conn.execute(
    `SELECT r.id, r.relationship_type, r.source_entity_id, r.target_entity_id, r.detail,
                  COUNT(DISTINCT ev.article_uid) AS sources, MIN(ev.evidence) AS evidence
           FROM kg_relationships r JOIN kg_relationship_evidence ev ON ev.relationship_id = r.id
           WHERE r.source_entity_id=? OR r.target_entity_id=?
           GROUP BY r.id ORDER BY sources DESC, r.id LIMIT 20`,
    [entityId, entityId],
  )) {
    const outgoing = row.source_entity_id === entityId;
    const neighbour = conn.execute(
      "SELECT canonical_name, entity_type FROM kg_entities WHERE id=?",
      [outgoing ? row.target_entity_id : row.source_entity_id],
    ).fetchone()!;
    relations.push({
      id: row.id,
      statement: outgoing
        ? `${brief.name} ${row.relationship_type} ${neighbour.canonical_name}`
        : `${neighbour.canonical_name} ${row.relationship_type} ${brief.name}`,
      neighbour: neighbour.canonical_name,
      neighbour_type: neighbour.entity_type,
      source_count: row.sources,
      detail: row.detail,
      evidence: row.evidence,
    });
  }
  const digest = createHash("sha256").update(dumps({
    mentions: mentions.map(m => [m.id, m.context, m.role]),
    relations: relations.map(r => [r.id, r.source_count]),
    aliases: brief.aliases,
    sources: sources.map(s => s.uid),
    removed,
    version: current ? current.version : 0,
  }), "utf8").digest("hex");
  let result: Record<string, any> = {
    ...brief,
    mode: current ? "update" : "new",
    input_digest: digest,
    sources,
    mentions,
    relationships: relations,
    version: current ? current.version : 0,
  };
  if (current) {
    result = {
      ...result,
      removed_sources: removed,
      current_summary: current.summary,
      current_key_aspects: loads(current.key_aspects_json),
      current_synthesis: current.synthesis,
      current_sections: sections(current.synthesis).map(([heading]) => heading).filter(heading => heading),
    };
  }
  return result;
}

/**
 * Entities whose page is due: new pages first (most sources first), then updates (most new
 * evidence first). Written pages whose only new evidence names the setting are marked current.
 */
export function synthesisQueue(conn: Connection, uids: string[] | null, minSources: number): [number[], number] {
  const rows = conn.execute(
    `SELECT e.id, e.canonical_name, s.source_count, y.entity_id IS NOT NULL AS written,
                  EXISTS (SELECT 1 FROM kg_duplicate_candidates d WHERE d.status='pending'
                          AND (d.entity_id=e.id OR d.candidate_id=e.id)) AS blocked
           FROM kg_entities e JOIN kg_entity_stats s ON s.entity_id = e.id
           LEFT JOIN kg_syntheses y ON y.entity_id = e.id
           WHERE e.entity_type != 'PERSON'
             AND ((y.entity_id IS NULL AND s.source_count >= ?) OR y.stale = 1)
           ORDER BY s.source_count DESC, e.id`,
    [minSources],
  ).fetchall();
  let allowed: Set<number> | null = null;
  if (uids !== null) {
    const marks = marksFor(uids.length);
    allowed = new Set(conn.execute(`SELECT DISTINCT entity_id FROM kg_mentions WHERE article_uid IN (${marks})`, uids).fetchall().map(r => r.entity_id));
  }
  const fresh: number[] = [], updates: [number, number][] = [];
  let blocked = 0;
  for (const row of rows) {
    if (isJunkName(row.canonical_name) || (allowed !== null && !allowed.has(row.id))) continue;
    let pending: Pending | null = null;
    if (row.written) {
      pending = pendingOf(conn, row.id);
      if (!pending.due) {
        absorb(conn, row.id, pending);
        continue;
      }
    }
    if (row.blocked) blocked += 1;
    else if (row.written) updates.push([-(pending!.substantive + pending!.removed.length), row.id]);
    else fresh.push(row.id);
  }
  updates.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return [[...fresh, ...updates.map(([, entityId]) => entityId)], blocked];
}

export const NEW_PAGE = (
  "Write from these mentions only, in a neutral encyclopedic tone, describing how the gathered "
  + "articles depict the entity. Sections (as '## ' headings): Overview, How Gathered Articles Depict It, "
  + "Recurring Themes, Tensions and Limitations, Relationships. Mentions and sources carry the entity's "
  + "PICO/PCC role in each study (for example intervention or outcome); use them to say how studies used "
  + "it. Cite sources inline as [uid]; link other entities as [[Name]]. Call record_synthesis with "
  + "summary, synthesis, key_aspects and related_entities, passing input_digest back."
);
export const UPDATE_PAGE = (
  "This entity already has a page (current_synthesis). Update it; do not rewrite it. `mentions` are only "
  + "the evidence added since the page was written (sources marked new: true); removed_sources were "
  + "withdrawn from the review. Change only the sections this evidence affects: add what the new "
  + "sources show, citing them as [uid], and delete every statement citing a removed source. Keep all "
  + "other text as it is. Call record_synthesis with `sections`: only the changed sections, as "
  + "{heading: full new text of that section} (use the current_sections headings; a new heading adds a "
  + "section). Pass summary or key_aspects only if they change. Pass input_digest back."
);

export async function nextSynthesis(
  project: Project, runId: string | null = null, minSources: number | null = null,
  compact?: { batchSize: number; budget: number },
): Promise<Record<string, any>> {
  const sources = truthy(minSources) ? (minSources as number) : loadSettings(project.root).wiki.min_sources;
  const onlyFullText = fullTextOnly(project);
  let uids: string[] | null = null;
  if (runId) {
    const [owner, dir] = locate(runId);
    if (owner.id !== project.id) throw new ValueError(`Run ${runId} belongs to project '${owner.name}'`);
    uids = await lockedRun(dir, manifest => {
      const fetched = fetchedUids(manifest, onlyFullText);
      if (!same(get(manifest, "wiki_min_sources"), sources)) {
        manifest.wiki_min_sources = sources;
        saveRun(dir, manifest);
      }
      return fetched;
    });
  }
  const { synthesisAllowance } = await import("./bot.ts");
  const allowance = await synthesisAllowance(project);
  if (allowance === 0) {
    return { done: true, note: "This bot run reached its safety limit on entity pages (bot.max_syntheses); the rest wait for the next run" };
  }
  return databaseAsync(project.db, async conn => {
    if (onlyFullText) leaveOutAbstracts(conn, sources);
    const [queue, blocked] = synthesisQueue(conn, uids, sources);
    if (!queue.length) {
      if (runId) await finishArticles(runId);
      return {
        done: true,
        skipped_pending_duplicates: blocked,
        note: blocked ? "Resolve duplicates to unblock skipped entities" : "Call export_wiki to refresh all pages",
      };
    }
    if (compact && compact.batchSize > 1) {
      const entries: Record<string, any>[] = [];
      const modes = new Set<string>();
      const limit = Math.min(compact.batchSize, allowance ?? SYNTHESIS_BATCH);
      for (const id of queue.slice(0, limit)) {
        const entry = synthesisContext(conn, id);
        if (!modes.has(entry.mode)) entry.instructions = entry.mode === "update" ? UPDATE_PAGE : NEW_PAGE;
        if (entries.length && compactSize([...entries, entry]) > compact.budget) break;
        entries.push(entry);
        modes.add(entry.mode);
      }
      return { project: project.name, entries, remaining: queue.length, skipped_pending_duplicates: blocked };
    }
    const result = synthesisContext(conn, queue[0]);
    return {
      project: project.name,
      ...result,
      remaining: queue.length,
      skipped_pending_duplicates: blocked,
      instructions: result.mode === "update" ? UPDATE_PAGE : NEW_PAGE,
    };
  });
}

/** (heading, block) pairs of a page's '## ' sections; the first pair holds any preamble. */
function sections(text: string): [string, string][] {
  // re.split(r"(?m)^(?=## )", text): split before every line that starts with "## " (Python keeps
  // an empty first part when the text starts with one).
  const cuts: number[] = [];
  for (let at = 0; ;) {
    if (text.startsWith("## ", at)) cuts.push(at);
    const newline = text.indexOf("\n", at);
    if (newline < 0) break;
    at = newline + 1;
  }
  const parts: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    parts.push(text.slice(start, cut));
    start = cut;
  }
  parts.push(text.slice(start));
  return parts.map(part => {
    const first = part.split("\n", 1)[0];
    const heading = first.startsWith("## ") ? pyStrip(first.slice(3)) : "";
    return [heading, part];
  });
}

/** str.lstrip("#") */
const lstripHashes = (s: string): string => s.replace(/^#+/, "");

/**
 * Replace the named sections of a page (matched case-insensitively); new headings are added
 * at the end and an empty text removes a section.
 */
export function patchSections(text: string, changes: Record<string, string>): string {
  const parts = sections(text);
  const index = new Map<string, number>();
  parts.forEach(([heading], number) => { if (heading) index.set(casefold(heading), number); });
  for (const [name, value] of Object.entries(changes)) {
    const heading = pyStrip(lstripHashes(pyStrip(name)));
    if (!heading) throw new ValueError("Every section needs a heading");
    let body = pyStrip(value);
    const newline = body.indexOf("\n");
    const [first, rest] = newline < 0 ? [body, ""] : [body.slice(0, newline), body.slice(newline + 1)];
    if (first.startsWith("#") && casefold(pyStrip(lstripHashes(first))) === casefold(heading)) body = pyStrip(rest);
    const block = body ? `## ${heading}\n\n${body}\n\n` : "";
    if (index.has(casefold(heading))) {
      const number = index.get(casefold(heading))!;
      parts[number] = [parts[number][0], block];
    } else if (body) {
      parts.push([heading, block]);
    }
  }
  return pyStrip(parts.map(([, block]) => (block.endsWith("\n") || !block ? block : block + "\n")).join("")) + "\n";
}

/**
 * Save a new page, or an update: changed `sections` patched into the current page (or a full
 * `synthesis`). The page then covers the evidence its context showed.
 */
export async function recordSynthesis(
  project: Project,
  entityId: number,
  inputDigest: string,
  summary: string | null = null,
  synthesis: string | null = null,
  keyAspects: string[] | null = null,
  relatedEntities: Record<string, any>[] | null = null,
  options: { sections?: Record<string, string> | null; client?: string | null } = {},
): Promise<Record<string, any>> {
  const changes = options.sections ?? null;
  const client = options.client ?? null;
  const { synthesisAllowance } = await import("./bot.ts");
  const { exportEntity } = await import("./wiki_export.ts");

  if ((await synthesisAllowance(project)) === 0) {
    throw new ValueError("This bot run reached its safety limit on entity pages (bot.max_syntheses); stop and report done");
  }

  return databaseAsync(project.db, async conn => {
    const evidence = synthesisContext(conn, entityId);
    if (evidence.input_digest !== inputDigest) throw new ValueError("The entity's evidence changed; call next_synthesis again");
    const current = conn.execute("SELECT * FROM kg_syntheses WHERE entity_id=?", [entityId]).fetchone();
    let text: string;
    if (current === null) {
      if (truthy(changes) || !(truthy(summary) && truthy(synthesis) && truthy(keyAspects))) {
        throw new ValueError("A new page needs summary, synthesis and key_aspects (sections are for updates)");
      }
      text = synthesis!;
    } else {
      if (truthy(changes) && truthy(synthesis)) throw new ValueError("Give either sections (the changed ones) or a full synthesis, not both");
      if (!truthy(changes) && !truthy(synthesis)) throw new ValueError("Give the changed sections as {heading: text}");
      text = truthy(changes) ? patchSections(current.synthesis, changes!) : synthesis!;
      summary = truthy(summary) ? summary : current.summary;
      keyAspects = truthy(keyAspects) ? keyAspects : loads(current.key_aspects_json);
    }
    const sources = new Set<string>(evidence.sources.map((source: any) => source.uid));
    const cited = new Set(findall(CITATION, text));
    if (!cited.size) throw new ValueError("Cite at least one source inline as [uid], e.g. [pmc:PMC123]");
    const unknown = sortedStrings([...cited].filter(uid => !sources.has(uid)));
    if (unknown.length) {
      const where = sortedStrings(new Set(
        sections(text).filter(([, block]) => unknown.some(uid => block.includes(`[${uid}]`))).map(([heading]) => heading || "(top)"),
      ));
      const removedSources: string[] = get(evidence, "removed_sources", []);
      const withdrawn = unknown.filter(uid => removedSources.includes(uid));
      const note = withdrawn.length ? ` (${withdrawn.join(", ")} withdrawn from the review)` : "";
      throw new ValueError(`Citations are not sources of this entity: ${unknown.join(", ")}${note}; fix sections: ${where.join(", ")}`);
    }
    const warnings: string[] = [];
    for (const name of findall(WIKI_LINK, text)) {
      if (!lookup(conn, nameKey(name))) warnings.push(`[[${name}]] does not match a known entity and will be plain text`);
    }
    let related: Record<string, any>[];
    if ((relatedEntities === null || relatedEntities === undefined) && current !== null) {
      related = loads(current.related_entities_json);
    } else {
      related = [];
      for (const entry of relatedEntities ?? []) {
        const found = lookup(conn, nameKey(need(entry, "name")));
        related.push({ ...entry, entity_id: found ? found.id : null });
      }
    }
    transaction(conn, () => {
      conn.execute(
        `INSERT INTO kg_syntheses (entity_id, summary, synthesis, key_aspects_json, related_entities_json,
                     input_digest, source_article_count, stale, version, client, compiled_at, sources_json)
                   VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)
                   ON CONFLICT(entity_id) DO UPDATE SET summary=excluded.summary, synthesis=excluded.synthesis,
                     key_aspects_json=excluded.key_aspects_json, related_entities_json=excluded.related_entities_json,
                     input_digest=excluded.input_digest, source_article_count=excluded.source_article_count,
                     stale=0, version=kg_syntheses.version + 1, client=excluded.client,
                     compiled_at=excluded.compiled_at, sources_json=excluded.sources_json`,
        [
          entityId, pyStrip(summary!), pyStrip(text), dumps(keyAspects, { ensureAscii: false }),
          dumps(related, { ensureAscii: false }), inputDigest, sources.size, client, now(),
          dumps(sortedStrings(sources)),
        ],
      );
      conn.executemany(
        "INSERT OR IGNORE INTO kg_synthesis_mentions (entity_id, mention_id) VALUES (?, ?)",
        evidence.mentions.map((mention: any) => [entityId, mention.id]),
      );
      // Evidence beyond this context's limits is still uncovered: the page stays due.
      if (pendingOf(conn, entityId).new.length) conn.execute("UPDATE kg_syntheses SET stale=1 WHERE entity_id=?", [entityId]);
    });
    const page = await exportEntity(project, conn, entityId);
    const version = conn.execute("SELECT version FROM kg_syntheses WHERE entity_id=?", [entityId]).scalar();
    return { entity_id: entityId, mode: evidence.mode, version, page, warnings };
  });
}

/** Mark kg_complete articles complete once every eligible entity has a fresh synthesis. */
export async function finishArticles(runId: string): Promise<void> {
  const [project, dir] = locate(runId);
  const changed = await lockedRun(dir, manifest => database(project.db, conn => {
    const configured = get(manifest, "wiki_min_sources");
    const minSources = Math.trunc(Number(truthy(configured) ? configured : loadSettings(project.root).wiki.min_sources));
    const onlyFullText = fullTextOnly(project);
    // wiki.full_text_only: abstract-only articles are "skipped" for the wiki, and back to "pending"
    // once the setting is off or their full text arrives (fetching it sets "pending" itself).
    let scoped = false;
    const revision = get(manifest, "selection_revision");
    for (const item of Object.values<any>(need(manifest, "articles"))) {
      const leftOut = onlyFullText && isEligible(item, revision) && get(item, "fetch") === "abstract_only";
      if (leftOut && item.wiki !== "skipped") {
        item.wiki = "skipped";
        delete item.wiki_completed_at;
        scoped = true;
      } else if (!leftOut && item.wiki === "skipped") {
        item.wiki = "pending";
        scoped = true;
      }
    }
    let anyChanged = false;
    for (const uid of fetchedUids(manifest, onlyFullText)) {
      const item = manifest.articles[uid];
      if (item.wiki !== "kg_complete") continue;
      const waiting = conn.execute(
        `SELECT e.canonical_name FROM kg_mentions m JOIN kg_entities e ON e.id = m.entity_id
                   JOIN kg_entity_stats s ON s.entity_id = e.id LEFT JOIN kg_syntheses y ON y.entity_id = e.id
                   WHERE m.article_uid=? AND e.entity_type != 'PERSON' AND s.source_count >= ?
                     AND (y.entity_id IS NULL OR y.stale = 1)`,
        [uid, minSources],
      ).fetchall();
      if (!waiting.some(row => !isJunkName(row.canonical_name))) {
        item.wiki = "complete";
        item.wiki_completed_at = now();
        anyChanged = true;
      }
    }
    if (anyChanged || scoped) saveRun(dir, manifest);
    return anyChanged;
  }));
  if (changed) {
    const { writeLog } = await import("./wiki_export.ts");
    writeLog(project);
  }
}

export const SYNTHESIS_BATCH = 5;

function scope(kind: string): string {
  return "Use only these med-lit tools: " + [...TASK_TOOLS[kind]].join(", ") + "; do not change project settings or other stages.";
}

/**
 * Self-contained tasks for the current wiki step, each small enough for one fresh subagent.
 *
 * max_syntheses caps the entity pages handed out in this plan (a bot run's allowance).
 */
export function workPlan(runId: string, maxSyntheses: number | null = null, compact = false): Record<string, any> {
  const [project] = locate(runId);
  const manifest = loadManifest(runId);
  const projectSettings = loadSettings(project.root);
  const settings = projectSettings.wiki;
  const onlyFullText = settings.full_text_only === true;
  const uids = fetchedUids(manifest, onlyFullText);
  if (!uids.length) throw new ValueError(noArticles(onlyFullText));
  // In a review research_next leads: after the wiki, the report.
  const review = project.mode !== "bot" && truthy(projectSettings.research?.mode);
  const configured = get(manifest, "wiki_min_sources");
  const minSources = Math.trunc(Number(truthy(configured) ? configured : settings.min_sources));
  const [articles, pendingDuplicates, queue] = database(project.db, conn => {
    if (onlyFullText) leaveOutAbstracts(conn, minSources);
    const found: [string, string, number][] = [];
    for (const uid of uids) {
      const row = conn.execute("SELECT * FROM articles WHERE uid=?", [uid]).fetchone();
      if (row === null || row.kg_sha256 === row.content_sha256) continue;
      // The same allowance the reader and record_extraction enforce.
      const pages = allowance(row, settings.max_pages);
      const recorded = recordedPages(conn, uid, row.content_sha256);
      let done = 0;
      for (let i = 0; i < pages; i++) if (recorded.has(i)) done++;
      found.push([uid, truthy(row.title) ? row.title : uid, pages - done]);
    }
    const duplicates = conn.execute(
      "SELECT COUNT(*) FROM kg_duplicate_candidates WHERE status='pending'",
    ).scalar();
    const [due] = synthesisQueue(conn, uids, minSources);
    return [found, duplicates, due] as const;
  });
  const name = repr(project.name);
  const common = (
    "Use only the text the tools return: quote mentions and evidence verbatim, never add outside "
    + "knowledge, and never extract publication metadata. When finished, reply with one line only."
  );
  let tasks: string[];
  let step: string;
  if (articles.length) {
    tasks = articles.map(([uid, title, left]) => compact
      ? `next_wiki_article uid=${uid}, ${left} pages. Record with article_only=true.`
      : (
      `med-lit wiki extraction, project ${name}, run ${runId}, article ${uid} (${pySlice(str(title), 0, 120)}; ${left} page(s) left). `
      + `Repeat: call next_wiki_article(run_id='${runId}', uid='${uid}'), extract 5-18 substantive `
      + "entities and their relationships from that page, and call record_extraction with the "
      + "header's uid, content_sha256 and page. Reuse known_entities names or ids, and give each "
      + "entity its PICO/PCC role in this article's study when it has one. Stop when "
      + "next_wiki_article reports done. " + common + " Reply format: 'uid: N entities, M relationships, K rejected'. "
      + scope("extract")
      + "\n\nExtraction contract (the same as guide('extraction')):\n"
      + extractionContract()
    ));
    step = "extract";
  } else if (truthy(pendingDuplicates)) {
    tasks = compact ? ["list_duplicate_candidates then resolve_duplicates until done."] : [
      `med-lit duplicate review, project ${name}. Call `
      + `list_duplicate_candidates(project=${name}, run_id='${runId}') `
      + `and decide every pair with resolve_duplicates(project=${name}, ...): merge only acronym or spelling variants of `
      + "the same thing; keep generic and specific terms distinct. Repeat until none are pending. "
      + common
      + " "
      + scope("duplicates")
      + "\n\nDuplicates contract (the same as guide('duplicates')):\n"
      + DUPLICATES_CONTRACT,
    ];
    step = "duplicates";
  } else if (queue.length && maxSyntheses !== 0) {
    const total = maxSyntheses === null || maxSyntheses === undefined ? queue.length : Math.min(queue.length, maxSyntheses);
    const sizes: number[] = [];
    for (let start = 0; start < total; start += SYNTHESIS_BATCH) sizes.push(Math.min(SYNTHESIS_BATCH, total - start));
    tasks = sizes.map(size => compact
      ? `next_synthesis min_sources=${minSources}. Record up to ${size} pages.`
      : (
      `med-lit wiki synthesis, project ${name}, run ${runId}. Up to ${size} times: `
      + `call next_synthesis(project=${name}, run_id='${runId}', min_sources=${minSources}); `
      + "stop if it reports done. "
      + "Follow its instructions: for mode 'new', write a neutral page describing how the gathered "
      + "sources depict the entity; for mode 'update', change only the sections the new evidence "
      + "affects and send just those as `sections`. Cite sources inline as [uid], link entities as "
      + `[[Name]], and call record_synthesis(project=${name}, ...) with the same entity_id `
      + "and input_digest. " + common + " " + scope("synthesize")
      + "\n\nSynthesis contract (the same as guide('synthesis')):\n"
      + SYNTHESIS_CONTRACT
    ));
    step = "synthesize";
  } else {
    const leftOut = onlyFullText ? fetchedUids(manifest).length - uids.length : 0;
    return {
      step: "export",
      tasks: [],
      next: `Call export_wiki(project=${name}); the wiki is the folder ${project.root}.`
        + (leftOut ? ` ${leftOut} included article(s) with only an abstract are left out of it (wiki.full_text_only); say so.` : "")
        + (review ? ` The review is not finished: then call research_next(run_id='${runId}'), which leads to the report.` : ""),
    };
  }
  let plan: Record<string, any> = {
    step,
    kind: step,
    tools: [...TASK_TOOLS[step]],
    tasks: [],
    total_tasks: tasks.length,
    how: (
      "Give each task, verbatim, to its own fresh subagent, one after another (not in parallel), with "
      + "only the server tools listed in `tools`. "
      + `If you cannot delegate, carry out at most ${settings.tasks_per_conversation} tasks yourself in `
      + "order, then stop and tell the researcher to continue in a new conversation (the work is saved) "
      + `by asking it to continue med-lit run ${runId}; there, `
      + (review ? `research_next(run_id='${runId}')` : `wiki_tasks(run_id='${runId}')`)
      + " picks up where this stopped. "
      + "Call wiki_tasks again when they are finished: it returns the rest of this step "
      + "(remaining_tasks), then the next step."
    ),
  };
  if (compact) {
    if (step === "synthesize") plan.min_sources = minSources;
    plan.project = project.name;
    plan.run_id = runId;
    plan.contract = { extract: extractionContract(), duplicates: DUPLICATES_CONTRACT, synthesize: SYNTHESIS_CONTRACT }[step];
    plan.how = `Give each fresh subagent one task in order with project, run_id and contract. Filter MCP tools by tools. Allow only actions listed in actions. Call NAME(...) with {action:NAME,args:{...}}. `
      + `Without delegation, stop after ${settings.tasks_per_conversation} tasks and continue in a new chat with run ${runId}. `
      + "Repeat wiki_tasks for the next step.";
    delete plan.kind;
  }
  // Tasks carry their whole contract, so a long step comes in portions within one tool result.
  let taken: number;
  [plan, taken] = fill<string>(plan, "tasks", tasks, task => task as unknown as Record<string, any>);
  plan.remaining_tasks = tasks.length - taken;
  return plan;
}
