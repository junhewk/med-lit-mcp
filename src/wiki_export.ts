/**
 * Markdown export of a project's knowledge graph (SQLite owns the data; Markdown is a view)
 * (wiki_export.py).
 *
 * Pages get human-readable file names ("entities/Shared decision making.md",
 * "sources/Guirgus 2026 - Assessing Artificial Intelligence in Patient Education.md"). A name is
 * assigned once and stored, so it stays stable between exports; the entity or article id lives in
 * the front matter.
 */
import fs from "node:fs";
import path from "node:path";
import { JSONDecodeError, cpCompare, dumps, isPyFloat, loads } from "./compat/json.ts";
import { exists, globChildFiles } from "./compat/paths.ts";
import {
  KeyError, PY_WS, PyException, TypeError_, ValueError, isOSError, pyLen, pySlice, pySplit, pyStrip, pyTypeName, repr, same,
  squash, stripChars, truthy,
} from "./compat/py.ts";
import { quote } from "./compat/url.ts";
import { nameKey } from "./matching.ts";
import { ONTOLOGY_VERSION, graphType } from "./ontology.ts";
import type { Project } from "./projects.ts";
import { loadSettings } from "./settings.ts";
import { type Connection, RUN_FILE, atomicJson, atomicText, database, now, readJson, transaction } from "./store.ts";
import { VERSION } from "./version.ts";

/**
 * The stored articles the wiki shows: all of them, or with wiki.full_text_only those read in full
 * (a WHERE clause for the articles table).
 */
function shownArticles(project: Project): string {
  return loadSettings(project.root).wiki.full_text_only === true ? " WHERE content_type='full_text'" : "";
}

export const GENERATOR = "generator: med-lit-mcp";
export const GRAPH_FILE = "sgb-export.json";
export const GRAPH_FORMAT = "med-lit-sgb/1";
export const CITATION = /\[([a-z][a-z0-9_-]*:[A-Za-z0-9._/-]+)\](?!\()/g;
export const WIKI_LINK = /\[\[([^[\]|]+)(?:\|([^[\]]*))?\]\]/g;
export const UNSAFE = /[\\/:*?"<>|#^[\]]+/g;

// ---------------------------------------------------------------------------------------------
// Python helpers

class AttributeError_ extends PyException { override readonly pyType: string = "AttributeError"; }
const isDict = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v) && !isPyFloat(v);
/** d.get(k) */
const get = (d: any, key: string, fallback: any = null): any => (isDict(d) && Object.hasOwn(d, key) ? d[key] : fallback);
/** d[k]: KeyError when missing. */
function need(d: any, key: string): any {
  if (!isDict(d) || !Object.hasOwn(d, key)) throw new KeyError(key);
  return d[key];
}
/** str(x) of a database or JSON value. */
const str = (v: unknown): string => (typeof v === "string" ? v : repr(v));
/** except ValueError: json.JSONDecodeError and UnicodeDecodeError are ones in Python. */
const isValueError = (e: unknown): boolean => e instanceof ValueError || e instanceof JSONDecodeError;
/** str.rstrip() */
const rstrip = (s: string): string => s.replace(new RegExp(`[${PY_WS}]+$`, "u"), "");
/** str.rstrip(chars) */
function rstripChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1])) end--;
  return s.slice(0, end);
}
/** sorted(strings) */
const sortedStrings = (values: Iterable<string>): string[] => [...values].sort(cpCompare);
/** str.title(): a cased character after an uncased one is upper case, the others lower. */
function title(s: string): string {
  let out = "";
  let previousCased = false;
  for (const ch of s) {
    const cased = ch.toLowerCase() !== ch.toUpperCase();
    out += cased ? (previousCased ? ch.toLowerCase() : ch.toUpperCase()) : ch;
    previousCased = cased;
  }
  return out;
}

/** The UnicodeDecodeError message Python gives for the first undecodable byte of `bytes`. */
function utf8Problem(bytes: Uint8Array): string {
  const hex = (b: number) => b.toString(16).padStart(2, "0");
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    const more = b < 0x80 ? 0 : b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : -1;
    if (more < 0) return `'utf-8' codec can't decode byte 0x${hex(b)} in position ${i}: invalid start byte`;
    for (let k = 1; k <= more; k++) {
      const c = bytes[i + k];
      if (c === undefined) return `'utf-8' codec can't decode byte${k > 1 ? "s in position " + i + "-" + (i + k - 1) : " 0x" + hex(b) + " in position " + i}: unexpected end of data`;
      const low = k === 1 && b === 0xe0 ? 0xa0 : k === 1 && b === 0xf0 ? 0x90 : 0x80;
      const high = k === 1 && b === 0xed ? 0x9f : k === 1 && b === 0xf4 ? 0x8f : 0xbf;
      if (c < low || c > high) {
        return k === 1
          ? `'utf-8' codec can't decode byte 0x${hex(b)} in position ${i}: invalid continuation byte`
          : `'utf-8' codec can't decode bytes in position ${i}-${i + k - 1}: invalid continuation byte`;
      }
    }
    i += more + 1;
  }
  return "'utf-8' codec can't decode bytes";
}

/** Text as Python's open(encoding="utf-8") reads it: undecodable bytes raise; \r\n and \r become \n. */
function decodeText(bytes: Uint8Array, final = true, decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })): string {
  try {
    return decoder.decode(bytes, { stream: !final });
  } catch {
    throw new ValueError(utf8Problem(bytes));
  }
}

/** Path.read_text(encoding="utf-8") */
const readText = (file: string): string => decodeText(fs.readFileSync(file)).replace(/\r\n?/g, "\n");

/** The first two lines of a file as Python's readline() gives them in text mode (8 KB chunks). */
function firstTwoLines(file: string): [string, string] {
  const fd = fs.openSync(file, "r");
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const chunk = Buffer.alloc(8192);
    let text = "";
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      text += decodeText(chunk.subarray(0, n), n === 0, decoder);
      const lines = text.split(/\r\n|\r|\n/);
      if (lines.length > 2 || n === 0) return [lines[0] ?? "", lines[1] ?? ""];
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------------------------
// Page names

/** A file name that is valid on every platform and inside Obsidian links. */
export function fileName(text: string, limit = 100): string {
  let cleaned = stripChars(squash(text.replace(UNSAFE, " ")), " .");
  if (pyLen(cleaned) > limit) {
    cleaned = pySlice(cleaned, 0, limit);
    const space = cleaned.lastIndexOf(" ");
    if (space >= 0) cleaned = cleaned.slice(0, space);
    cleaned = rstripChars(cleaned, " .,;-");
  }
  return cleaned;
}

function assign(conn: Connection, table: string, key: string, value: string | number, candidates: string[]): string {
  const row = conn.execute(`SELECT page_name FROM ${table} WHERE ${key}=?`, [value]).fetchone();
  if (row && truthy(row.page_name)) return row.page_name;
  for (const candidate of candidates.filter(c => c)) {
    const taken = conn.execute(
      `SELECT 1 FROM ${table} WHERE page_name=? COLLATE NOCASE AND ${key}!=?`,
      [candidate, value],
    ).fetchone();
    if (!taken) {
      conn.execute(`UPDATE ${table} SET page_name=? WHERE ${key}=?`, [candidate, value]);
      return candidate;
    }
  }
  throw new ValueError(`No free page name for ${value}`);
}

const relative = (folder: string, pageName: string): string => `${folder}/${pageName}.md`;

export function entityFile(conn: Connection, entityId: number): string {
  const entity = conn.execute("SELECT canonical_name, entity_type FROM kg_entities WHERE id=?", [entityId]).fetchone();
  if (entity === null) throw new TypeError_("'NoneType' object is not subscriptable");
  const base = fileName(entity.canonical_name) || `Entity ${entityId}`;
  const kind = entity.entity_type.toLowerCase();
  const name = assign(conn, "kg_entities", "id", entityId, [base, `${base} (${kind})`, `${base} (${entityId})`]);
  return relative("entities", name);
}

export function sourceFile(conn: Connection, uid: string): string {
  const article = conn.execute("SELECT first_author, pub_date, title FROM articles WHERE uid=?", [uid]).fetchone();
  const fallback = fileName(uid.replace(/:/g, " "));
  if (article === null) return relative("sources", fallback);
  const surname = pySplit(str(article.first_author || "")).slice(-1);
  const year = pySlice(str(truthy(article.pub_date) ? article.pub_date : ""), 0, 4);
  const prefix = [surname.length ? surname[0] : "", year].filter(part => part).join(" ");
  const heading = fileName(str(article.title || ""), 70);
  const base = fileName(prefix && heading ? `${prefix} - ${heading}` : prefix || heading) || fallback;
  const name = assign(conn, "articles", "uid", uid, [base, `${base} (${fallback})`]);
  return relative("sources", name);
}

function link(label: string, target: string, prefix: string): string {
  return `[${label}](${quote(prefix + target)})`;
}

function frontMatter(values: Record<string, unknown>): string {
  const lines = ["---", GENERATOR, ...Object.entries(values).map(([key, value]) => `${key}: ${dumps(value, { ensureAscii: false })}`)];
  return [...lines, "---", ""].join("\n");
}

const escape = (text: string): string => text.replaceAll("[", "\\[").replaceAll("]", "\\]").replaceAll("\n", " ");

function linkText(conn: Connection, text: string, prefix: string): string {
  text = text.replace(WIKI_LINK, (_match: string, name: string, label?: string) => {
    const shown = label || name;
    const row = conn.execute("SELECT entity_id FROM kg_aliases WHERE alias_key=?", [nameKey(name)]).fetchone();
    return row ? link(shown, entityFile(conn, row.entity_id), prefix) : shown;
  });
  return text.replace(CITATION, (_match: string, uid: string) => link(uid, sourceFile(conn, uid), prefix));
}

/**
 * A synthesis is written in '## ' sections (Overview, ..., Relationships); on the page they sit one
 * level down, under its '## Synthesis', apart from the page's own '## Relationships'.
 */
export function nestHeadings(markdown: string): string {
  let fence: string | null = null;
  return markdown.split("\n").map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (fence === null) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = null;
      return line;
    }
    return fence === null && /^ {0,3}#{1,5}(\s|$)/.test(line) ? line.replace("#", "##") : line;
  }).join("\n");
}

/**
 * An article's text as Markdown that reads as written: no line turns into a heading, quote, rule or
 * code block, and no bracket pair into a link to a page that does not exist.
 */
export function plainMarkdown(text: string): string {
  return text.split("\n").map(line => {
    const out = line.replace(/^[ \t]+/, "").replaceAll("[[", "[\\[");
    return /^(#|>|```|~~~|[-*_=+]{3,}\s*$)/.test(out) ? `\\${out}` : out;
  }).join("\n");
}

function generated(file: string): boolean {
  let lines: [string, string];
  try {
    lines = firstTwoLines(file);
  } catch (error) {
    if (isOSError(error)) return false;
    throw error;
  }
  return pyStrip(lines[0]) === "---" && pyStrip(lines[1]) === GENERATOR;
}

/** Write a generated page; a file med-lit-mcp did not generate is never overwritten. */
function write(file: string, content: string): string {
  if (exists(file)) {
    if (!generated(file)) return "protected";
    try {
      if (readText(file) === content) return "unchanged";
    } catch (error) {
      if (!isOSError(error)) throw error;
    }
  }
  atomicText(file, content);
  return "written";
}

// ---------------------------------------------------------------------------------------------
// Pages

export function renderEntity(conn: Connection, entityId: number): [string, string] {
  const entity = conn.execute("SELECT * FROM kg_entities WHERE id=?", [entityId]).fetchone()!;
  const aliases: string[] = conn.execute("SELECT alias FROM kg_aliases WHERE entity_id=? ORDER BY alias", [entityId]).fetchall().map(r => r.alias);
  const synthesis = conn.execute("SELECT * FROM kg_syntheses WHERE entity_id=?", [entityId]).fetchone();
  const sources = conn.execute(
    `SELECT a.uid, a.title, a.pub_date, a.content_type,
                  GROUP_CONCAT(DISTINCT m.role) AS roles
           FROM kg_mentions m JOIN articles a ON a.uid = m.article_uid WHERE m.entity_id=?
           GROUP BY a.uid ORDER BY a.pub_date DESC, a.uid`,
    [entityId],
  ).fetchall();
  const name = entity.canonical_name;
  const meta = {
    type: "entity",
    entity_id: entityId,
    entity_type: entity.entity_type,
    sgb_type: graphType(entity.entity_type),
    ontology: `med-lit/${ONTOLOGY_VERSION}`,
    aliases: aliases.filter(alias => alias !== name).slice(0, 12),
    sources: sources.length,
    version: synthesis ? synthesis.version : 0,
    stale: synthesis ? Boolean(synthesis.stale) : null,
    compiled_at: synthesis ? synthesis.compiled_at : null,
  };
  const lines: string[] = [frontMatter(meta), `# ${name}`, ""];
  if (synthesis) lines.push(linkText(conn, synthesis.summary, "../"), "");
  else if (truthy(entity.description)) lines.push(entity.description, "");
  lines.push(`- Type: ${entity.entity_type}`, `- Source articles: ${sources.length}`);
  if (meta.aliases.length) lines.push(`- Also known as: ${meta.aliases.join(", ")}`);
  lines.push("");
  if (synthesis) {
    if (synthesis.stale) lines.push("> New evidence has been added since this synthesis was written.", "");
    const aspects = loads(synthesis.key_aspects_json);
    if (truthy(aspects)) lines.push("## Key Aspects", "", ...aspects.map((aspect: unknown) => `- ${str(aspect)}`), "");
    lines.push("## Synthesis", "", linkText(conn, nestHeadings(synthesis.synthesis), "../"), "");
    const related = loads(synthesis.related_entities_json).filter((entry: any) => truthy(get(entry, "entity_id")));
    const links: string[] = [];
    for (const entry of related) {
      const row = conn.execute("SELECT id, canonical_name FROM kg_entities WHERE id=?", [entry.entity_id]).fetchone();
      if (row) links.push(`- ${link(row.canonical_name, entityFile(conn, row.id), "../")}`);
    }
    if (links.length) lines.push("## Related Entities", "", ...links, "");
  } else {
    const mentions = conn.execute(
      "SELECT article_uid, context FROM kg_mentions WHERE entity_id=? ORDER BY id LIMIT 5", [entityId],
    ).fetchall();
    lines.push("## Mentions", "");
    lines.push(...mentions.map(row => `- “${row.context}” (${link(row.article_uid, sourceFile(conn, row.article_uid), "../")})`));
    lines.push("", "_No synthesis yet: this entity has too few sources or is waiting for next_synthesis._", "");
  }
  lines.push(...relationshipLines(conn, entityId));
  lines.push("## Source Articles", "");
  for (const row of sources.slice(0, 100)) {
    const notes = truthy(row.roles) ? [`as ${sortedStrings(row.roles.split(",")).join(", ")}`] : [];
    if (row.content_type === "abstract_only") notes.push("abstract only");
    const suffix = notes.length ? ` (${notes.join("; ")})` : "";
    lines.push(`- ${link(escape(row.title || row.uid), sourceFile(conn, row.uid), "../")}${suffix}`);
  }
  return [entityFile(conn, entityId), rstrip(lines.join("\n")) + "\n"];
}

/** Evidence-backed relationships, strongest first, in Simple Graph Builder's '- verb [[Entity]]' shape. */
function relationshipLines(conn: Connection, entityId: number, limit = 30): string[] {
  const rows = conn.execute(
    `SELECT r.id, r.relationship_type, r.source_entity_id, r.target_entity_id,
                  COUNT(DISTINCT ev.article_uid) AS sources
           FROM kg_relationships r JOIN kg_relationship_evidence ev ON ev.relationship_id = r.id
           WHERE r.source_entity_id=? OR r.target_entity_id=?
           GROUP BY r.id ORDER BY sources DESC, r.id LIMIT ?`,
    [entityId, entityId, limit],
  ).fetchall();
  const outgoing: string[] = [], incoming: string[] = [];
  for (const row of rows) {
    const outward = row.source_entity_id === entityId;
    const other = conn.execute(
      "SELECT id, canonical_name FROM kg_entities WHERE id=?",
      [outward ? row.target_entity_id : row.source_entity_id],
    ).fetchone()!;
    const evidence = conn.execute(
      "SELECT article_uid, evidence FROM kg_relationship_evidence WHERE relationship_id=? ORDER BY article_uid LIMIT 1",
      [row.id],
    ).fetchone()!;
    const target = link(other.canonical_name, entityFile(conn, other.id), "../");
    const cite = link(evidence.article_uid, sourceFile(conn, evidence.article_uid), "../");
    const quoteText = ` — “${evidence.evidence}” (${cite})`;
    const count = row.sources > 1 ? ` · ${row.sources} sources` : "";
    if (outward) outgoing.push(`- ${row.relationship_type} ${target}${count}${quoteText}`);
    else incoming.push(`- ${target} ${row.relationship_type} this${count}${quoteText}`);
  }
  return rows.length ? ["## Relationships", "", ...outgoing, ...incoming, ""] : [];
}

export function renderSource(conn: Connection, uid: string): [string, string] {
  const article = conn.execute("SELECT * FROM articles WHERE uid=?", [uid]).fetchone()!;
  const authors = loads(article.authors_json || "[]");
  const meta = {
    type: "source",
    uid,
    title: article.title,
    authors: authors.slice(0, 20),
    journal: article.journal,
    published: article.pub_date,
    doi: article.doi,
    url: truthy(article.source_url) ? article.source_url : article.url,
    content_type: article.content_type,
    fetched_at: article.fetched_at,
  };
  const lines: string[] = [frontMatter(meta), `# ${truthy(article.title) ? article.title : uid}`, ""];
  if (article.content_type === "abstract_only") lines.push("> Only the abstract was available; this source was not read in full.", "");
  const byline = authors.slice(0, 6).join(", ") + (authors.length > 6 ? " et al." : "");
  const details = [byline, article.journal, article.pub_date].filter(part => truthy(part));
  if (details.length) lines.push(details.join(" · "), "");
  if (truthy(article.abstract)) lines.push("## Abstract", "", article.abstract, "");
  const entities = conn.execute(
    `SELECT e.id, e.canonical_name, e.entity_type, GROUP_CONCAT(DISTINCT m.role) AS roles
           FROM kg_mentions m JOIN kg_entities e ON e.id = m.entity_id WHERE m.article_uid=?
           GROUP BY e.id ORDER BY e.canonical_name`,
    [uid],
  ).fetchall();
  if (entities.length) {
    lines.push("## Entities", "");
    for (const row of entities) {
      const role = truthy(row.roles) ? ` · ${sortedStrings(row.roles.split(",")).join(", ")}` : "";
      lines.push(`- ${link(row.canonical_name, entityFile(conn, row.id), "../")} · ${row.entity_type}${role}`);
    }
    lines.push("");
  }
  // The text the wiki and the report quote, so every quotation can be checked on the page.
  if (article.content_type === "full_text" && truthy(article.full_text)) {
    const origin = truthy(meta.url) ? `Fetched from <${meta.url}>. ` : "";
    lines.push("## Full Text", "", `_${origin}Check the article's license before sharing this page._`, "", plainMarkdown(article.full_text));
  }
  return [sourceFile(conn, uid), rstrip(lines.join("\n")) + "\n"];
}

export function renderIndex(project: Project, conn: Connection): string {
  const rows = conn.execute(
    `SELECT e.id, e.canonical_name, e.entity_type, s.source_count, y.summary
           FROM kg_entities e JOIN kg_entity_stats s ON s.entity_id = e.id
           JOIN kg_syntheses y ON y.entity_id = e.id ORDER BY e.entity_type, s.source_count DESC, e.canonical_name`,
  ).fetchall();
  const stubs = conn.execute(
    "SELECT COUNT(*) FROM kg_entities e WHERE NOT EXISTS (SELECT 1 FROM kg_syntheses y WHERE y.entity_id = e.id)",
  ).scalar();
  const shown = shownArticles(project);
  const sources = conn.execute(`SELECT COUNT(*) FROM articles${shown}`).scalar();
  const lines: string[] = [
    frontMatter({ type: "index", project: project.name, ontology: `med-lit/${ONTOLOGY_VERSION}` }),
    `# ${project.name}`,
    "",
    `${rows.length} synthesized entities, ${stubs} entities without a synthesis, `
      + `${sources} source articles. See [the update log](log.md).`,
    "",
  ];
  if (shown) {
    const leftOut = conn.execute("SELECT COUNT(*) FROM articles WHERE content_type!='full_text'").scalar();
    lines.push(
      `Built from articles read in full only: ${leftOut} stored article(s) with only an abstract are left out.`,
      "",
    );
  }
  let current: string | null = null;
  for (const row of rows) {
    if (row.entity_type !== current) {
      current = row.entity_type as string;
      lines.push("", `## ${title(current.replaceAll("_", " "))}`, "");
    }
    const summary = squash(row.summary || "");
    lines.push(
      `- ${link(row.canonical_name, entityFile(conn, row.id), "")} · `
      + `${row.source_count} sources · ${pySlice(summary, 0, 200)}`,
    );
  }
  return rstrip(lines.join("\n")) + "\n";
}

/** Python's < on the (stamp, run_id, uid, title) tuples: item by item. */
function compareEntries(a: unknown[], b: unknown[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    const d = typeof x === "number" && typeof y === "number" ? x - y : cpCompare(str(x), str(y));
    if (d) return d;
  }
  return a.length - b.length;
}

export function renderLog(project: Project, conn: Connection): string {
  const entries: [unknown, unknown, string, string][] = [];
  for (const file of globChildFiles(project.runs, RUN_FILE)) {
    try {
      const run = readJson(file);
      for (const [uid, item] of Object.entries<any>(need(run, "articles"))) {
        if (get(item, "wiki") === "complete" && truthy(get(item, "wiki_completed_at"))) {
          const record = need(item, "record");
          const heading = str(truthy(get(record, "title")) ? record.title : uid);
          entries.push([item.wiki_completed_at, need(run, "run_id"), uid, heading]);
        }
      }
    } catch (error) {
      if (isOSError(error) || error instanceof KeyError || isValueError(error)) continue;
      throw error;
    }
  }
  entries.sort((a, b) => compareEntries(b, a));
  const lines: string[] = [frontMatter({ type: "log" }), `# ${project.name}: updates`, ""];
  lines.push(...entries.map(([stamp, runId, uid, heading]) =>
    `- ${str(stamp)} · Run \`${str(runId)}\` · ${link(escape(heading), sourceFile(conn, uid), "")} · \`${uid}\``));
  return rstrip(lines.join("\n")) + "\n";
}

export function writeLog(project: Project): void {
  database(project.db, conn => {
    write(path.join(project.root, "log.md"), renderLog(project, conn));
  });
}

// Entities with at least one mention: the ones the wiki shows (export_wiki deletes the rest).
export const LIVE_ENTITIES = "SELECT * FROM kg_entities e WHERE EXISTS (SELECT 1 FROM kg_mentions m WHERE m.entity_id = e.id) ORDER BY id";

export type EntityPages = Map<number, string | null>;
export type SourcePages = Map<string, string | null>;

/**
 * Write entity and source pages (every one, or only those without a generated page yet).
 *
 * Returns each entity's and article's page relative to the project root (None when a file of
 * the researcher's own holds its name) and the paths that were not overwritten.
 */
function writePages(project: Project, conn: Connection, options: { onlyMissing: boolean }): [EntityPages, SourcePages, string[]] {
  const root = project.root;
  type Render = (conn: Connection, key: any) => [string, string];
  const rows: [string, any, any, Render][] = conn.execute(LIVE_ENTITIES).fetchall().map(r => ["entities", r.id, r.page_name, renderEntity]);
  rows.push(...conn.execute(`SELECT uid, page_name FROM articles${shownArticles(project)} ORDER BY uid`).fetchall().map(r => ["sources", r.uid, r.page_name, renderSource] as [string, any, any, Render]));
  const pages: Record<string, Map<any, string | null>> = { entities: new Map(), sources: new Map() };
  const notOverwritten: string[] = [];
  for (const [folder, key, pageName, render] of rows) {
    let page: string | null = options.onlyMissing && truthy(pageName) ? relative(folder, pageName) : null;
    if (page === null || !generated(path.join(root, page))) {
      let content: string;
      [page, content] = render(conn, key);
      if (write(path.join(root, page), content) === "protected") {
        notOverwritten.push(path.normalize(page));
        page = null;
      }
    }
    pages[folder].set(key, page);
  }
  return [pages.entities, pages.sources, notOverwritten];
}

/**
 * The knowledge graph as Simple Graph Builder imports it (format: docs/ontology.md, "Graph export").
 * botUpdate is bot.latestUpdate(project), which the async callers read first.
 */
export function renderGraph(
  project: Project, conn: Connection, entityPages: EntityPages, sourcePages: SourcePages, botUpdate: number | null,
): Record<string, any> {
  const aliases = new Map<number, { alias: string; source: string }[]>();
  for (const row of conn.execute(
    `SELECT a.entity_id, a.alias, a.source FROM kg_aliases a JOIN kg_entities e ON e.id = a.entity_id
           WHERE a.alias != e.canonical_name ORDER BY a.entity_id, a.alias, a.alias_key`,
  )) {
    if (!aliases.has(row.entity_id)) aliases.set(row.entity_id, []);
    aliases.get(row.entity_id)!.push({ alias: row.alias, source: row.source });
  }
  const entities = conn.execute(LIVE_ENTITIES).fetchall().map(row => ({
    id: row.id,
    name: row.canonical_name,
    type: row.entity_type,
    sgb_type: graphType(row.entity_type),
    description: row.description,
    aliases: aliases.get(row.id) ?? [],
    page: entityPages.get(row.id) ?? null,
  }));
  const articles = conn.execute(`SELECT uid, title, doi, pub_date, content_type FROM articles${shownArticles(project)} ORDER BY uid`).fetchall().map(row => ({
    uid: row.uid,
    title: row.title,
    doi: row.doi,
    published: row.pub_date,
    content_type: row.content_type,
    page: sourcePages.get(row.uid) ?? null,
  }));
  const mentions = conn.execute(
    "SELECT DISTINCT article_uid, entity_id, role FROM kg_mentions ORDER BY article_uid, entity_id, role",
  ).fetchall().map(row => ({ article: row.article_uid, entity: row.entity_id, role: row.role }));
  const evidence = new Map<number, { article: string; quote: string }[]>();
  for (const row of conn.execute(
    `SELECT relationship_id, article_uid, evidence FROM kg_relationship_evidence
           ORDER BY relationship_id, article_uid, page_index`,
  )) {
    if (!evidence.has(row.relationship_id)) evidence.set(row.relationship_id, []);
    evidence.get(row.relationship_id)!.push({ article: row.article_uid, quote: row.evidence });
  }
  const relationships = conn.execute("SELECT * FROM kg_relationships ORDER BY id").fetchall().map(row => ({
    id: row.id,
    source: row.source_entity_id,
    target: row.target_entity_id,
    verb: row.relationship_type,
    detail: truthy(row.detail) ? row.detail : null,
    evidence: evidence.get(row.id) ?? [],
  }));
  const merges = conn.execute(
    "SELECT kept_id, merged_id, merged_name, merged_at FROM kg_merge_log ORDER BY id",
  ).fetchall().map(row => ({ kept: row.kept_id, merged: row.merged_id, name: row.merged_name, merged_at: row.merged_at }));
  const updated = conn.execute(
    `SELECT MAX(stamp) FROM (SELECT MAX(updated_at) AS stamp FROM articles
             UNION ALL SELECT MAX(updated_at) FROM kg_entities
             UNION ALL SELECT MAX(compiled_at) FROM kg_syntheses
             UNION ALL SELECT MAX(merged_at) FROM kg_merge_log)`,
  ).scalar();
  return {
    format: GRAPH_FORMAT,
    generator: `med-lit-mcp ${VERSION}`,
    generated_at: now(),
    project: { id: project.id, name: project.name, ontology: `med-lit/${ONTOLOGY_VERSION}` },
    data_updated_at: updated,
    bot_update: botUpdate,
    entities,
    articles,
    mentions,
    relationships,
    merges,
  };
}

/** Write .med-lit/sgb-export.json atomically; skipped (false) when only generated_at would change. */
export function writeGraph(
  project: Project, conn: Connection, entityPages: EntityPages, sourcePages: SourcePages, botUpdate: number | null,
): boolean {
  const file = path.join(project.work, GRAPH_FILE);
  const graph = renderGraph(project, conn, entityPages, sourcePages, botUpdate);
  try {
    const old = readJson(file);
    if (!isDict(old)) throw new TypeError_(`unsupported operand type(s) for |: '${pyTypeName(old)}' and 'dict'`);
    if (same({ ...old, generated_at: null }, { ...graph, generated_at: null })) return false;
  } catch (error) {
    if (!(isOSError(error) || isValueError(error))) throw error;
  }
  atomicJson(file, graph);
  return true;
}

/** bot.latest_update(project): the newest bot update the wiki may include (None outside bot projects). */
async function latestUpdateOf(project: Project): Promise<number | null> {
  const { latestUpdate } = await import("./bot.ts");
  return (await latestUpdate(project)) ?? null;
}

/** Write one entity's page and its sources, pages still missing, the index, log and graph export. */
export async function exportEntity(project: Project, conn: Connection, entityId: number): Promise<string> {
  const botUpdate = await latestUpdateOf(project);
  const root = project.root;
  // One transaction: the pages and the graph export come from the same state of the database.
  const page = transaction(conn, () => {
    const [entityPage, content] = renderEntity(conn, entityId);
    write(path.join(root, entityPage), content);
    for (const { article_uid: uid } of conn.execute(
      "SELECT DISTINCT article_uid FROM kg_mentions WHERE entity_id=?", [entityId],
    ).fetchall()) {
      const [sourcePage, sourceContent] = renderSource(conn, uid);
      write(path.join(root, sourcePage), sourceContent);
    }
    const [entityPages, sourcePages] = writePages(project, conn, { onlyMissing: true });
    write(path.join(root, "index.md"), renderIndex(project, conn));
    write(path.join(root, "log.md"), renderLog(project, conn));
    writeGraph(project, conn, entityPages, sourcePages, botUpdate);
    return entityPage;
  });
  return path.join(root, page);
}

/** dir.glob("*.md"): every entry whose name ends in .md, hidden ones and folders included. */
function globMarkdown(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter(name => name.endsWith(".md")).map(name => path.join(dir, name));
}

export async function exportWiki(project: Project): Promise<Record<string, any>> {
  const { finishArticles, leaveOutAbstracts } = await import("./wiki.ts");
  const wikiSettings = loadSettings(project.root).wiki;
  // Before the runs are finished, so entity pages that cited an abstract are due for an update.
  if (wikiSettings.full_text_only === true) database(project.db, conn => leaveOutAbstracts(conn, wikiSettings.min_sources));
  for (const file of globChildFiles(project.runs, RUN_FILE)) {
    try {
      const manifest = readJson(file);
      if (!isDict(manifest)) throw new AttributeError_(`'${pyTypeName(manifest)}' object has no attribute 'get'`);
      if (same(get(manifest, "schema_version"), 1)) await finishArticles(path.basename(path.dirname(file)));
    } catch (error) {
      if (isOSError(error) || isValueError(error)) continue;
      throw error;
    }
  }
  const botUpdate = await latestUpdateOf(project);
  const root = project.root;
  // One transaction: the pages and the graph export come from the same state of the database.
  const [entityPages, sourcePages, notOverwritten, graphWritten, synthesized, orphans] = database(project.db, conn => transaction(conn, () => {
    const deleted = conn.execute(
      "DELETE FROM kg_entities WHERE id NOT IN (SELECT DISTINCT entity_id FROM kg_mentions) RETURNING id",
    ).fetchall();
    const [entities, sources, kept] = writePages(project, conn, { onlyMissing: false });
    for (const [name, content] of [["index.md", renderIndex(project, conn)], ["log.md", renderLog(project, conn)]]) {
      if (write(path.join(root, name), content) === "protected") kept.push(name);
    }
    // Before stale pages are removed, so the graph export never lists a missing page.
    const graph = writeGraph(project, conn, entities, sources, botUpdate);
    const count = conn.execute("SELECT COUNT(*) FROM kg_syntheses").scalar();
    return [entities, sources, kept, graph, count, deleted] as const;
  }));
  const written = new Set([...entityPages.values(), ...sourcePages.values()].filter(page => page).map(page => path.join(root, page!)));
  let removed = 0;
  for (const folder of ["entities", "sources"]) {
    for (const file of globMarkdown(path.join(root, folder))) {
      if (!written.has(file) && generated(file)) {
        fs.unlinkSync(file);
        removed += 1;
      }
    }
  }
  return {
    ...project.summary(),
    entity_pages: entityPages.size,
    synthesized_entities: synthesized,
    source_pages: sourcePages.size,
    removed_files: removed,
    removed_orphan_entities: orphans.length,
    index: path.join(root, "index.md"),
    graph: path.join(project.work, GRAPH_FILE),
    graph_written: graphWritten,
    not_overwritten: notOverwritten,
  };
}
