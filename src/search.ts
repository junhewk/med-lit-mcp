/**
 * Structured literature search: question validation, background retrieval, result import (search.py).
 *
 * The search itself runs as a separate, detached process (`med-lit-mcp medsearch …`, the
 * engine in src/medsearch/cli.ts) writing into the run's folder; resume_search and poll import
 * its results once it has finished. Under Claude Desktop's built-in Node it runs in a worker
 * thread instead (see `searchInThread`). Functions that tests replace (the child process, network
 * lookups, MeSH checks) are called through `hooks`.
 */
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { htmlUnescape } from "./compat/html.ts";
import { JSONDecodeError, cpCompare, dumps, loads } from "./compat/json.ts";
import { globChildFiles, isFile } from "./compat/paths.ts";
import {
  IndexError, KeyError, TypeError_, ValueError, errorText, fromisoformat, isOSError, pySlice, pyStrip, repr, squash, todayIso, truthy,
} from "./compat/py.ts";
import { urlencode } from "./compat/url.ts";
import { COMMAND, ncbiApiKey, ncbiEmail, stateDir } from "./config.ts";
import { selfCommand } from "./entry.ts";
import * as fetching from "./fetch.ts";
import { safeHttp } from "./fetch.ts";
import { yearsAgo } from "./medsearch/cli.ts";
import { Credentials } from "./medsearch/config.ts";
import { HTTPError, HttpSession, SourceError } from "./medsearch/http.ts";
import { Question, ValidationError as QuestionError } from "./medsearch/models.ts";
import { isPreprint } from "./medsearch/preprints.ts";
import { MeshResolver } from "./medsearch/providers.ts";
import { MAX_TERM_WORDS, isGeneric, mentionsAge, repairQuestion, unsearchable } from "./medsearch/repair.ts";
import { casefold, isDict, pyInt, pyStr } from "./medsearch/semantics.ts";
import { processAlive, stopProcessTree } from "./platforms.ts";
import { type Project, newRunDir, runDir } from "./projects.ts";
import { summary } from "./runs.ts";
import { loadSettings, searchDefaults, yearFilters } from "./settings.ts";
import { MANIFEST_VERSION, RUN_FILE, RUN_ID, atomicJson, atomicText, lockedRun, now, readJson, saveRun } from "./store.ts";

export const SOURCES = ["pubmed", "pmc", "openalex", "semantic-scholar", "scopus", "europepmc"];
export const NCBI_SOURCES = new Set(["pubmed", "pmc"]);
export const RETRYABLE = ["pubmed", "pmc", "openalex", "semantic-scholar", "scopus"];
export const SEARCH_TIMEOUT = 30 * 60;
export const QUESTION_COMPONENTS: Record<string, [string[], string[]]> = {
  PICO: [["population", "intervention"], ["comparison", "outcome"]],
  PCC: [["population", "concept"], ["context"]],
};

/** What _ACTIVE keeps of a started search process (a ChildProcess, a worker thread, or a test's stand-in). */
export interface SearchProcess {
  pid?: number;
  exitCode: number | null;
  signalCode?: NodeJS.Signals | string | null;
  unref?: () => void;
  /** Stops a search that has no process of its own (a worker thread). */
  stop?: () => void;
}
const ACTIVE = new Map<string, SearchProcess>();
export { ACTIVE as _ACTIVE };


// ---------------------------------------------------------------------------------------------
// Small Python semantics

/** d.get(key, fallback) for decoded JSON. */
const get = (d: any, key: string, fallback: any = null): any => (isDict(d) && Object.hasOwn(d, key) ? d[key] : fallback);
/** d[key]: KeyError when missing. */
function need(d: any, key: string): any {
  if (!isDict(d) || !Object.hasOwn(d, key)) throw new KeyError(key);
  return d[key];
}
/** d.pop(key, None) */
function pop(d: any, key: string): any {
  if (!Object.hasOwn(d, key)) return null;
  const value = d[key];
  delete d[key];
  return value;
}
/** d.setdefault(key, fallback) */
function setdefault(d: any, key: string, fallback: any): any {
  if (!Object.hasOwn(d, key)) d[key] = fallback;
  return d[key];
}
/** list(dict.fromkeys(values)) */
const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];
/** Python's `except ValueError` also catches json.JSONDecodeError, a ValueError subclass there. */
const isValueError = (e: unknown): boolean => e instanceof ValueError || e instanceof JSONDecodeError;
const monotonic = (): number => performance.now() / 1000;
const sleep = (seconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, seconds * 1000));
/** str.isdigit() for the year prefixes compared here. */
const isDigits = (s: string): boolean => /^\p{Nd}+$/u.test(s);
/** json.loads(bytes): UTF-8, with a byte order mark skipped. */
function loadsBytes(data: unknown): any {
  const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
  return loads(text.startsWith("﻿") ? text.slice(1) : text);
}

/** _years_ago(date.today(), 3).isoformat() */
function threeYearsAgo(): string {
  return yearsAgo(todayIso(), 3);
}

// ---------------------------------------------------------------------------------------------
// Questions

/** Coerce a drafted question into the version 2 PICO/PCC shape. */
export function normalizeQuestion(question: any): Record<string, any> {
  if (!isDict(question) || !truthy(get(question, "question"))) {
    throw new ValueError("Provide a structured PICO/PCC question with a question field");
  }
  const framework = pyStr(get(question, "framework", "")).toUpperCase();
  if (!Object.hasOwn(QUESTION_COMPONENTS, framework)) throw new ValueError("framework must be PICO or PCC");
  const [required, optional] = QUESTION_COMPONENTS[framework];
  let raw = get(question, "components");
  // Models often return components as a list of {id|name, groups}.
  if (Array.isArray(raw)) {
    const keyed: Record<string, any> = {};
    for (const item of raw) {
      if (!isDict(item)) continue;
      const id = get(item, "id");
      const name = get(item, "name");
      keyed[pyStr(truthy(id) ? id : truthy(name) ? name : "")] = item;
    }
    raw = keyed;
  }
  if (!isDict(raw)) throw new ValueError("components must be an object keyed by component name");
  const lowered: Record<string, any> = {};
  for (const [key, value] of Object.entries(raw)) lowered[pyStrip(key).toLowerCase()] = value;
  const components: Record<string, any> = {};
  for (const name of [...required, ...optional]) {
    const block = get(lowered, name);
    if (!truthy(block)) {
      if (required.includes(name)) throw new ValueError(`components.${name} is required for ${framework}`);
      continue;
    }
    const groups = isDict(block) ? get(block, "groups") : null;
    if (!Array.isArray(groups) || !groups.length) throw new ValueError(`components.${name}.groups must be a non-empty array`);
    const normalized: Record<string, any>[] = [];
    const labels = new Set<string>();
    for (const group of groups) {
      if (!isDict(group) || !pyStrip(pyStr(get(group, "text", "")))) throw new ValueError(`components.${name} groups need text`);
      const label = squash(pyStr(truthy(get(group, "label")) ? group.label : need(group, "text")));
      let unique_ = label, suffix = 2;
      while (labels.has(casefold(unique_))) {
        unique_ = `${label} ${suffix}`;
        suffix += 1;
      }
      labels.add(casefold(unique_));
      const kept = Object.fromEntries(Object.entries(group).filter(([, v]) => v !== null && v !== undefined));
      normalized.push({ ...kept, label: unique_ });
    }
    components[name] = { groups: normalized };
  }
  const rawFilters = get(question, "filters");
  const filters = isDict(rawFilters)
    ? Object.fromEntries(Object.entries(rawFilters).filter(([, v]) => !(v === null || v === undefined || (Array.isArray(v) && !v.length))))
    : {};
  return {
    schema_version: "2",
    framework,
    question: squash(pyStr(question.question)),
    components,
    filters,
  };
}

export function normalizeSources(sources: string[] | null | undefined): string[] | null {
  if (!truthy(sources)) return null;
  const cleaned = unique(sources!.filter(s => pyStrip(s)).map(s => pyStrip(s).toLowerCase().replaceAll("_", "-")));
  const unknown = cleaned.filter(s => !SOURCES.includes(s));
  if (unknown.length) throw new ValueError(`Unknown sources: ${unknown.join(", ")}; use ${SOURCES.join(", ")}`);
  if (cleaned.includes("europepmc") && cleaned.length > 1) throw new ValueError("europepmc runs on its own; search it separately");
  return cleaned;
}

export function semanticScholarKey(): boolean {
  return Boolean(process.env.SEMANTIC_SCHOLAR_API_KEY || process.env.S2_API_KEY);
}

export function scopusKey(): boolean {
  return Boolean(process.env.SCOPUS_API_KEY);
}

/** Keyless Semantic Scholar shares one public rate limit and mostly answers 429; Scopus needs a key. */
export function defaultSources(): string[] {
  return [
    "pubmed", "pmc", "openalex",
    ...(semanticScholarKey() ? ["semantic-scholar"] : []),
    ...(scopusKey() ? ["scopus"] : []),
  ];
}

/** Each suggested MeSH heading as NCBI names it, or null when NCBI knows no such heading. */
async function resolveMesh(candidates: string[]): Promise<Record<string, string | null>> {
  const credentials = Credentials.fromEnv();
  const session = new HttpSession({ intervals: { ncbi: credentials.ncbi_api_key ? 0.1 : 0.34 } });
  try {
    const resolver = new MeshResolver(session, credentials);
    const headings: Record<string, string | null> = {};
    for (const candidate of candidates) headings[candidate] = await resolver.resolve(candidate);
    return headings;
  } finally {
    await session.aclose();
  }
}

/** The failures _check_mesh reports instead of raising (SourceError, httpx.HTTPError, OSError). */
const isLookupFailure = (e: unknown): boolean => e instanceof SourceError || e instanceof HTTPError || isOSError(e);

/** Replace suggested MeSH headings with NCBI's own, drop unknown ones; returns notes for the researcher. */
async function checkMesh(question: Question): Promise<string[]> {
  const candidates = unique(Object.values(question.components).flatMap(block => block.groups.flatMap(g => g.candidate_mesh))).sort(cpCompare);
  if (!candidates.length) return [];
  if (!ncbiEmail()) return ["MeSH headings were not checked because NCBI_EMAIL is not set."];
  let headings: Record<string, string | null>;
  try {
    headings = await hooks.resolveMesh(candidates);
  } catch (error) {
    if (!isLookupFailure(error)) throw error;
    return [`MeSH headings could not be checked now (${errorText(error)}); the search checks them again when it starts.`];
  }
  const notes: string[] = [];
  for (const [name, block] of Object.entries(question.components)) {
    for (const group of block.groups) {
      const kept: string[] = [];
      for (const candidate of group.candidate_mesh) {
        const heading = Object.hasOwn(headings, candidate) ? headings[candidate] ?? null : null;
        if (heading === null) {
          notes.push(`${name}/${group.label}: ${repr(candidate)} is not a MeSH heading and was removed.`);
          continue;
        }
        if (heading !== candidate) notes.push(`${name}/${group.label}: MeSH heading ${repr(candidate)} is ${repr(heading)} and was corrected.`);
        kept.push(heading);
      }
      group.candidate_mesh = unique(kept);
    }
  }
  return notes;
}

/** What a repair cannot settle, for the researcher to see before approving. */
function questionWarnings(question: Question, sources: string[]): string[] {
  const warnings: string[] = [];
  for (const [name, block] of Object.entries(question.components)) {
    for (const group of block.groups) {
      const where = `${name}/${group.label}`;
      const terms = group.freeTerms();
      const generic = terms.filter(term => isGeneric(term));
      if ([...terms, ...group.candidate_mesh].every(term => mentionsAge(term))) {
        warnings.push(
          `${where} is an age group: studies whose title and abstract do not state the age, and recent `
          + "ones PubMed has not indexed yet, are missed. If age only rules out other ages, leave it to "
          + "the screening criteria instead.",
        );
      } else if (generic.length) {
        warnings.push(
          `${where}: ${generic.join(", ")} appears in nearly every clinical study, so this group barely `
          + "narrows the search; name the population more precisely if possible.",
        );
      }
      if (sources.some(s => NCBI_SOURCES.has(s)) && !group.candidate_mesh.length) {
        warnings.push(
          `${where} has no MeSH heading suggested; unless its text is one, PubMed and PMC match it by `
          + "words only.",
        );
      }
    }
  }
  return warnings;
}

/**
 * Validate a question; with a project, fill in its settings (years, filters, sources).
 *
 * A drafted question with sentence-like terms is rejected so the agent redrafts it; a question
 * copied from a search already run (repairSentences, for bots) has those terms dropped instead.
 */
export async function validateQuestion(
  question: any, sources: string[] | null = null, project: Project | null = null,
  { repairSentences = false }: { repairSentences?: boolean } = {},
): Promise<Record<string, any>> {
  const config = project ? loadSettings(project.root).search : searchDefaults();
  const normalized = normalizeQuestion(question);
  const filters = normalized.filters;
  if (!truthy(get(filters, "from_date")) && !truthy(get(filters, "to_date"))) Object.assign(filters, yearFilters(config.years));
  for (const key of ["languages", "publication_types"] as const) {
    if (!truthy(get(filters, key)) && truthy(config[key])) filters[key] = [...config[key]];
  }
  // The project setting decides; the engine then filters preprints in each source's own query.
  delete filters.exclude_preprints;
  if (!config.preprint_allow) filters.exclude_preprints = true;
  const given = normalizeSources(sources);
  const chosen = truthy(given) ? given : normalizeSources(config.sources);
  let parsed: Question;
  try {
    parsed = Question.fromDict(normalized);
  } catch (error) {
    if (error instanceof QuestionError) throw new ValueError(`Question rejected: ${errorText(error)}`);
    throw error;
  }
  const sentences: string[] = [];
  for (const [name, block] of Object.entries(parsed.components)) {
    for (const group of block.groups) {
      for (const term of group.freeTerms()) if (unsearchable(term)) sentences.push(`${name}/${group.label}: ${repr(term)}`);
    }
  }
  if (sentences.length && !repairSentences) {
    throw new ValueError(
      "Question rejected: text and synonyms are searched as exact phrases, so each must be a term as titles "
      + `and abstracts write it (at most ${MAX_TERM_WORDS} words, no 'or', brackets or semicolons). Put `
      + "alternatives in synonyms, give each separately required facet its own group, and keep the "
      + "researcher's wording in `question`. Sentence-like: " + sentences.join("; "),
    );
  }
  const mesh = await checkMesh(parsed);
  const [repaired, unrepairable] = repairQuestion(parsed);
  if (unrepairable.length) {
    throw new ValueError(
      `Question rejected: ${unrepairable.join(", ")} has no term short enough to match as a phrase; `
      + "give it a short search term",
    );
  }
  normalized.components = parsed.toDict().components;
  const warnings: string[] = [];
  if (!truthy(get(normalized.filters, "from_date"))) {
    const start = threeYearsAgo();
    warnings.push(
      `No from_date: the search covers publications from ${start} (three-year default). `
      + "Set filters.from_date to search earlier.",
    );
  }
  const effective: string[] = truthy(chosen) ? chosen! : defaultSources();
  if (!ncbiEmail() && effective.some(s => NCBI_SOURCES.has(s))) {
    warnings.push("NCBI_EMAIL is not set, so pubmed and pmc will be skipped");
  }
  if (effective.includes("semantic-scholar") && !semanticScholarKey()) {
    warnings.push(
      "semantic-scholar without SEMANTIC_SCHOLAR_API_KEY uses a shared public rate limit and usually fails with HTTP 429",
    );
  } else if (!truthy(chosen) && !semanticScholarKey()) {
    warnings.push("semantic-scholar is skipped by default until SEMANTIC_SCHOLAR_API_KEY is set");
  }
  if (effective.includes("scopus") && !scopusKey()) {
    // 2.2 exception: was "scopus needs SCOPUS_API_KEY (uvx med-lit-mcp keys set scopus), so it will fail"
    warnings.push(`scopus needs SCOPUS_API_KEY (${COMMAND} keys set scopus), so it will fail`);
  }
  warnings.push(...mesh, ...repaired.map(note => `Repaired ${note}.`), ...questionWarnings(parsed, effective));
  const questionId = randomUUID().replace(/-/g, "");
  const applied = {
    years: config.years || "last three years (default)",
    per_source: config.per_source,
    preprint_allow: config.preprint_allow,
  };
  atomicJson(draftPath(questionId), {
    question: normalized, sources: effective, warnings, created_at: now(),
    project: project ? project.name : null, per_source: config.per_source,
    preprint_allow: config.preprint_allow,
  });
  return {
    question_id: questionId,
    normalized_question: normalized,
    sources: effective,
    settings: applied,
    europepmc_query: europepmcQuery(normalized),
    warnings,
    next: "Show this to the researcher; after approval call start_search(question_id).",
  };
}

function draftPath(questionId: string): string {
  if (typeof questionId !== "string" || !RUN_ID.test(questionId)) throw new ValueError("Invalid question_id");
  return path.join(stateDir(), "questions", `${questionId}.json`);
}

/** The question and sources exactly as validate_question showed them. */
export function loadDraft(questionId: string): any {
  const file = draftPath(questionId);
  if (!isFile(file)) throw new ValueError("Unknown question_id; call validate_question first");
  return readJson(file);
}

export function recordUid(record: any): string {
  if (truthy(get(record, "pmcid"))) {
    const value = pyStr(record.pmcid).toUpperCase();
    return `pmc:${value.startsWith("PMC") ? value : "PMC" + value}`;
  }
  if (truthy(get(record, "pmid"))) return `pubmed:${pyStr(record.pmid)}`;
  const source = pyStr(truthy(get(record, "source")) ? record.source : "unknown");
  const sourceId = pyStrip(pyStr(truthy(get(record, "source_id")) ? record.source_id : ""));
  if (!sourceId) throw new ValueError("Search record is missing source_id");
  return `${source}:${sourceId}`;
}

export const TITLE_MATCH_MIN = 40; // a title shorter than this must match exactly, not as a prefix
export const ABSTRACT_KEY_MIN = 300; // a shorter abstract may be boilerplate that unrelated records share

function titleKey(title: unknown): string {
  return squash(casefold(htmlUnescape(truthy(title) ? pyStr(title) : "")).replace(/[^a-z0-9]+/gu, " "));
}

/** Same title, or one is the other plus a subtitle (for example ': A Meta-Analysis'). */
export function titlesMatch(first: unknown, second: unknown): boolean {
  const a = titleKey(first), b = titleKey(second);
  if (!a || !b) return false;
  const [short, long] = b.length < a.length ? [b, a] : [a, b];
  return short === long || (short.length >= TITLE_MATCH_MIN && long.startsWith(short + " "));
}

function yearsClose(first: unknown, second: unknown): boolean {
  const a = pySlice(truthy(first) ? pyStr(first) : "", 0, 4), b = pySlice(truthy(second) ? pyStr(second) : "", 0, 4);
  return !(isDigits(a) && isDigits(b)) || Math.abs(pyInt(a) - pyInt(b)) <= 1;
}

export async function pubmedByTitle(title: string, year: unknown): Promise<Record<string, string | null> | null> {
  const email = ncbiEmail();
  if (!email) return null;
  const base: Record<string, unknown> = { db: "pubmed", retmode: "json", tool: "med-lit-mcp", email };
  if (ncbiApiKey()) base.api_key = ncbiApiKey();
  const phrase = squash(title.replace(/["[\]]/g, " "));
  await hooks.ncbiPause();
  const found = loadsBytes(await hooks.safeHttp(
    "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?"
    + urlencode({ ...base, term: `"${phrase}"[Title]`, retmax: 3 }), 20,
  ));
  const result = get(found, "esearchresult");
  const ids: any[] = get(truthy(result) ? result : {}, "idlist") || [];
  if (!truthy(ids)) return null;
  await hooks.ncbiPause();
  const summaries = get(loadsBytes(await hooks.safeHttp(
    "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?"
    + urlencode({ ...base, id: ids.join(",") }), 20,
  )), "result") || {};
  for (const pmid of ids) {
    const item = get(summaries, pmid) || {};
    if (titlesMatch(get(item, "title"), title) && yearsClose(get(item, "pubdate"), year)) {
      const other = new Map<unknown, unknown>();
      for (const entry of get(item, "articleids") || []) other.set(get(entry, "idtype"), get(entry, "value"));
      const doi = pyStr(other.get("doi") || "").toLowerCase();
      return { pmid, doi: doi || null, pmcid: (other.get("pmc") ?? null) as string | null };
    }
  }
  return null;
}

export async function crossrefByTitle(title: string, year: unknown): Promise<Record<string, string> | null> {
  const params: Record<string, unknown> = { "query.bibliographic": title, rows: 5, select: "DOI,title,issued" };
  if (ncbiEmail()) params.mailto = ncbiEmail();
  const message = get(loadsBytes(await hooks.safeHttp("https://api.crossref.org/works?" + urlencode(params), 20)), "message");
  const items: any[] = get(truthy(message) ? message : {}, "items") || [];
  for (const item of items) {
    const issuedField = get(item, "issued");
    const dateParts = get(truthy(issuedField) ? issuedField : {}, "date-parts");
    const parts: any[] = truthy(dateParts) ? dateParts : [[null]];
    if (!parts.length || !Array.isArray(parts[0]) || !parts[0].length) throw new IndexError("list index out of range");
    const issued = parts[0][0];
    const titles: any[] = truthy(get(item, "title")) ? item.title : [""];
    if (!titles.length) throw new IndexError("list index out of range");
    if (titlesMatch(titles[0], title) && yearsClose(issued, year)) return { doi: pyStr(need(item, "DOI")).toLowerCase() };
  }
  return null;
}

/**
 * Failures a title lookup reports instead of raising: Python caught OSError, ValueError, URLError
 * and JSONDecodeError; fetch() fails with a TypeError ("fetch failed") or a timeout instead.
 */
function isRequestFailure(e: unknown): boolean {
  if (isOSError(e) || isValueError(e)) return true;
  if (!(e instanceof Error)) return false;
  return e.name === "TimeoutError" || e.name === "AbortError" || (e instanceof TypeError && /fetch failed/i.test(e.message));
}

/**
 * A DOI or PMID for a record that came without one: PubMed by title, then Crossref.
 *
 * Only a strict title match (same title, or the same plus a subtitle) within a year counts.
 */
async function findIdentifiers(record: any): Promise<[Record<string, string> | null, string]> {
  const title = pyStrip(pyStr(truthy(get(record, "title")) ? record.title : ""));
  if (titleKey(title).length < 20) return [null, "title too short to look up"];
  const year = truthy(get(record, "year")) ? record.year : pySlice(pyStr(truthy(get(record, "publication_date")) ? record.publication_date : ""), 0, 4);
  try {
    const lookups: [(title: string, year: unknown) => Promise<Record<string, any> | null>, string][] = [
      [hooks.pubmedByTitle, "PubMed title match"], [hooks.crossrefByTitle, "Crossref title match"],
    ];
    for (const [lookup, method] of lookups) {
      const found = await lookup(title, year);
      if (truthy(found)) return [Object.fromEntries(Object.entries(found!).filter(([, v]) => truthy(v))), method];
    }
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    return [null, `lookup failed: ${pySlice(errorText(error), 0, 120)}`];
  }
  return [null, "no DOI or PMID found in PubMed or Crossref"];
}

/**
 * Identifiers that mark two records, possibly from different sources, as one article.
 *
 * An identical long abstract counts too: repository versions (Zenodo, Figshare) carry a DOI each,
 * and an index copy (DOAJ) may sit beside the journal's own record under another title.
 */
function recordKeys(uid: string, record: any): string[] {
  const keys = [`uid:${uid}`];
  let doi = pyStrip(pyStr(truthy(get(record, "doi")) ? record.doi : "")).toLowerCase();
  if (doi.startsWith("https://doi.org/")) doi = doi.slice("https://doi.org/".length);
  if (doi) keys.push(`doi:${doi}`);
  if (truthy(get(record, "pmid"))) keys.push(`pmid:${pyStrip(pyStr(record.pmid))}`);
  if (truthy(get(record, "pmcid"))) {
    const pmcid = pyStrip(pyStr(record.pmcid)).toUpperCase();
    keys.push(`pmcid:${pmcid.startsWith("PMC") ? pmcid : "PMC" + pmcid}`);
  }
  const abstract = titleKey(get(record, "abstract"));
  if (abstract.length >= ABSTRACT_KEY_MIN) {
    keys.push(`abstract:${createHash("sha256").update(abstract, "utf8").digest("hex").slice(0, 32)}`);
  }
  return keys;
}

/** Every article already in one of the project's runs: identifier key -> [run_id, uid]. */
export function knownArticles(runs: string): Map<string, [string, string]> {
  const index = new Map<string, [string, string]>();
  for (const manifestPath of globChildFiles(runs, RUN_FILE).sort(cpCompare)) {
    let other: any;
    try {
      other = readJson(manifestPath);
    } catch (error) {
      if (isOSError(error) || isValueError(error)) continue;
      throw error;
    }
    const articles = get(other, "articles");
    for (const [uid, item] of Object.entries<any>(truthy(articles) ? articles : {})) {
      const record = get(item, "record");
      for (const key of recordKeys(uid, truthy(record) ? record : {})) {
        if (!index.has(key)) index.set(key, [need(other, "run_id"), uid]);
      }
    }
  }
  return index;
}

/** The lines of a JSON-lines file as Python iterates a text file (universal newlines). */
function jsonLines(file: string): string[] {
  return fs.readFileSync(file, "utf8").split(/\r\n|\r|\n/);
}

/** Import a finished search; a retry of failed sources merges into the earlier results. */
export async function importResults(dir: string, manifest: any): Promise<void> {
  const name = get(manifest, "search_output", "search");
  const output = path.join(dir, name);
  const searchManifest = readJson(path.join(output, "manifest.json"));
  if (get(searchManifest, "status") !== "complete") throw new ValueError(`Search is incomplete; inspect ${name}/manifest.json`);
  const results = path.join(output, "results.jsonl");
  if (!fs.existsSync(results)) throw new ValueError("Completed search has no results.jsonl");
  const report = readJson(path.join(output, "summary.json"));
  const retried = get(manifest, "retry_sources");
  const update = get(manifest, "update"); // a bot's scheduled search into its standing run
  if (truthy(update)) {
    // failures and counts belong to this update, recorded below
  } else if (truthy(retried)) {
    const failures = Object.fromEntries(Object.entries<any>(get(manifest, "source_failures", {})).filter(([k]) => !retried.includes(k)));
    manifest.source_failures = { ...failures, ...get(report, "source_failures", {}) };
    for (const key of ["records_by_source", "records_filtered_by_source"]) {
      manifest[key] = { ...get(manifest, key, {}), ...get(report, key, {}) };
    }
  } else {
    manifest.source_failures = get(report, "source_failures", {});
    manifest.records_by_source = get(report, "records_by_source", {});
    manifest.records_filtered_by_source = get(report, "records_filtered_by_source", {});
  }
  const articles = setdefault(manifest, "articles", {});
  const ranks = rankPositions(path.join(output, "ranked-results.jsonl"));
  const skipped: string[] = setdefault(manifest, "skipped_preprints", []);
  // Articles found by an earlier search of this project keep that search's decisions.
  const known = knownArticles(path.dirname(dir));
  const already = setdefault(manifest, "already_known", {});
  const noIdentifier: any[] = setdefault(manifest, "skipped_no_identifier", []);
  const unidentified = new Set(noIdentifier.map(entry => need(entry, "uid")));
  const newUnidentified: string[] = [];
  let added = 0;
  let fresh: [string, any][] = [];
  for (const line of jsonLines(results)) {
    if (!pyStrip(line)) continue;
    const record = loads(line);
    let uid = recordUid(record);
    if (Object.hasOwn(articles, uid) || skipped.includes(uid) || Object.hasOwn(already, uid)) continue;
    if (!get(manifest, "preprint_allow", false) && isPreprint(record)) {
      skipped.push(uid);
      continue;
    }
    if (!(truthy(get(record, "doi")) || truthy(get(record, "pmid")) || truthy(get(record, "pmcid")))) {
      // Every article needs a DOI, PMID or PMCID: it is how one article is recognised
      // across sources and searches, and how full text is found.
      // Looked up again whenever a search finds it, in case a DOI was registered since.
      const [found, how] = await hooks.findIdentifiers(record);
      if (!truthy(found)) {
        if (!unidentified.has(uid)) {
          noIdentifier.push({
            uid, title: pySlice(truthy(get(record, "title")) ? pyStr(record.title) : "", 0, 200), reason: how, record,
          });
          unidentified.add(uid);
          newUnidentified.push(uid);
        }
        continue;
      }
      for (const [k, v] of Object.entries(found!)) if (!truthy(get(record, k))) record[k] = v;
      record.identifier_lookup = how;
      uid = recordUid(record);
      if (Object.hasOwn(articles, uid) || Object.hasOwn(already, uid)) continue;
    }
    const keys = recordKeys(uid, record);
    const hit = keys.find(key => known.has(key));
    const match = hit === undefined ? null : known.get(hit)!;
    if (match && match[0] === manifest.run_id) continue; // the same article from another source in this run
    if (match) {
      already[uid] = { run_id: match[0], uid: match[1] };
      continue;
    }
    fresh.push([uid, record]);
    for (const key of recordKeys(uid, record)) if (!known.has(key)) known.set(key, [need(manifest, "run_id"), uid]);
  }
  const dropped: string[] = [];
  if (get(truthy(update) ? update : {}, "cap") !== null) {
    // A bot keeps its cap of these after the agent triages their titles (triage.select_candidates);
    // until then they wait as candidates, and the update records them as none new yet.
    const candidates = setdefault(manifest, "candidates", {});
    for (const [uid, record] of fresh) candidates[uid] = { record, rank: ranks.get(uid) ?? null, update: need(update, "number") };
    fresh = [];
  }
  for (const [uid, record] of fresh) {
    articles[uid] = { record, fetch: "pending", wiki: "pending", rank: ranks.get(uid) ?? null };
    if (truthy(update)) articles[uid].added_in_update = need(update, "number");
    added += 1;
  }
  if (truthy(update)) {
    const sources = get(readJson(path.join(output, "manifest.json")), "sources");
    const engine = truthy(sources) ? sources : {};
    setdefault(manifest, "updates", []).push({
      ...update,
      finished_at: now(),
      new_articles: added,
      dropped_over_cap: dropped,
      no_identifier: newUnidentified,
      source_failures: get(report, "source_failures", {}),
      records_by_source: get(report, "records_by_source", {}),
      truncated_sources: Object.entries<any>(engine).filter(([, v]) => isDict(v) && truthy(get(v, "truncated"))).map(([k]) => k).sort(cpCompare),
    });
  }
  if (truthy(retried)) manifest.last_retry = { sources: retried, new_articles: added, finished_at: now() };
  manifest.search_status = "complete";
  for (const key of ["search_error", "search_pid", "search_output", "search_question", "retry_sources", "update"]) delete manifest[key];
  saveRun(dir, manifest);
}

/** Position of each record in the engine's relevance ranking (1 = first). */
function rankPositions(file: string): Map<string, number> {
  const ranks = new Map<string, number>();
  if (!isFile(file)) return ranks;
  for (const line of jsonLines(file)) {
    if (!pyStrip(line)) continue;
    try {
      const uid = recordUid(loads(line));
      if (!ranks.has(uid)) ranks.set(uid, ranks.size + 1);
    } catch (error) {
      if (isValueError(error)) continue;
      throw error;
    }
  }
  return ranks;
}

export function europepmcQuery(question: any): string {
  const blocks: string[] = [];
  const components = get(question, "components");
  for (const component of Object.values<any>(truthy(components) ? components : {})) {
    for (const group of get(component, "groups", [])) {
      const quoted: string[] = [];
      const synonyms = get(group, "synonyms");
      for (const term of [get(group, "text", ""), ...(truthy(synonyms) ? synonyms : [])]) {
        const clean = squash(pyStr(term).replaceAll('"', " "));
        if (clean) quoted.push(`TITLE_ABS:"${clean}"`);
      }
      if (quoted.length) blocks.push("(" + quoted.join(" OR ") + ")");
    }
  }
  if (!blocks.length) throw new ValueError("Europe PMC search needs structured question component groups");
  const rawFilters = get(question, "filters");
  const filters = truthy(rawFilters) ? rawFilters : {};
  const start = get(filters, "from_date") || threeYearsAgo();
  blocks.push(`FIRST_PDATE:[${pyStr(start)} TO ${pyStr(get(filters, "to_date") || "*")}]`);
  const query = blocks.join(" AND ");
  return truthy(get(filters, "exclude_preprints")) ? `${query} NOT SRC:PPR` : query;
}

export async function searchEuropepmc(dir: string, question: any, limit: number): Promise<void> {
  const query = europepmcQuery(question);
  const url = "https://www.ebi.ac.uk/europepmc/webservices/rest/search?" + urlencode(
    { query, format: "json", resultType: "core", pageSize: limit },
  );
  const response = loadsBytes(await hooks.safeHttp(url, 45));
  const records: Record<string, any>[] = [];
  for (const item of get(get(response, "resultList", {}), "result", [])) {
    const sourceId = pyStrip(pyStr(truthy(get(item, "id")) ? item.id : ""));
    if (!sourceId) continue;
    const abstract = htmlUnescape(pyStr(truthy(get(item, "abstractText")) ? item.abstractText : "").replace(/<[^>]+>/gu, " "));
    records.push({
      source: "europepmc",
      source_id: sourceId,
      pmid: get(item, "pmid"),
      pmcid: get(item, "pmcid"),
      doi: get(item, "doi"),
      title: get(item, "title"),
      abstract: squash(abstract),
      authors: pyStr(truthy(get(item, "authorString")) ? item.authorString : "").split(",").filter(p => pyStrip(p)).map(p => pyStrip(p)),
      journal: get(item, "journalTitle"),
      publication_date: get(item, "firstPublicationDate") || get(item, "pubYear"),
      url: `https://europepmc.org/article/${pyStr(get(item, "source", "MED"))}/${sourceId}`,
    });
  }
  const output = path.join(dir, "search");
  fs.mkdirSync(output, { recursive: true });
  atomicJson(path.join(output, "strategy.json"), { source: "europepmc", query, url });
  atomicJson(path.join(output, "manifest.json"), { status: "complete", source: "europepmc" });
  atomicJson(path.join(output, "summary.json"), {
    source_failures: {},
    records_by_source: { europepmc: records.length },
    records_filtered_by_source: { europepmc: 0 },
    total_matches: get(response, "hitCount"),
  });
  atomicText(path.join(output, "results.jsonl"), records.map(r => dumps(r) + "\n").join(""));
}

/**
 * Add articles skipped for having no DOI, PMID or PMCID, because the researcher asked for them.
 *
 * They join the run as pending screening. One whose title matches an article already in the run
 * is left out as a probable duplicate.
 */
export async function addSkipped(runId: string, uids: string[]): Promise<Record<string, any>> {
  const dir = runDir(runId);
  const added: string[] = [], duplicates: Record<string, string>[] = [], unknown: string[] = [];
  return lockedRun(dir, manifest => {
    const skipped = new Map<string, any>();
    for (const entry of get(manifest, "skipped_no_identifier", [])) skipped.set(need(entry, "uid"), entry);
    for (const uid of unique(uids)) {
      const entry = skipped.get(uid);
      if (entry === undefined || entry === null || !Object.hasOwn(entry, "record")) {
        unknown.push(uid);
        continue;
      }
      const twin = Object.entries<any>(manifest.articles)
        .find(([, item]) => titlesMatch(get(need(item, "record"), "title"), get(entry.record, "title")));
      if (twin) {
        duplicates.push({ uid, same_title_as: twin[0] });
        continue;
      }
      manifest.articles[uid] = {
        record: entry.record, fetch: "pending", wiki: "pending", rank: null,
        added_on_request: now(),
      };
      added.push(uid);
    }
    manifest.skipped_no_identifier = get(manifest, "skipped_no_identifier", []).filter((e: any) => !added.includes(need(e, "uid")));
    if (added.length) saveRun(dir, manifest);
    return {
      run_id: runId,
      added,
      probable_duplicates: duplicates,
      not_skipped: unknown,
      note: added.length ? "Added articles are pending screening; without a DOI, PMID or PMCID only their abstract may be fetched." : null,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// The background search process

/** How the search engine is started: this program's `medsearch` command (Python: python -m med_lit_mcp.medsearch). */
export function searchCommand(): string[] {
  return selfCommand("medsearch");
}

export function searchArgv(dir: string, manifest: any): string[] {
  const command = searchCommand();
  const output = path.join(dir, get(manifest, "search_output", "search"));
  const retry = get(manifest, "retry_sources");
  const sources = truthy(retry) ? retry : get(manifest, "sources");
  if (isFile(path.join(output, "strategy.json")) && isFile(path.join(output, "manifest.json"))) {
    return [...command, "search", output];
  }
  const argv = [
    ...command, "run", path.join(dir, get(manifest, "search_question", "question.json")), "--output", output,
    "--limit-per-source", pyStr(need(manifest, "limit_per_source")),
  ];
  if (truthy(sources)) argv.push("--sources", sources.join(","));
  return argv;
}

/** Start the engine detached from this process (start_new_session), its output in log files. */
async function spawnSearch(argv: string[], options: SpawnOptions): Promise<SearchProcess> {
  const child: ChildProcess = spawn(argv[0], argv.slice(1), options);
  // Popen raises when the program cannot start; spawn reports that as an event.
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.on("error", () => undefined);
  child.unref();
  return child;
}

/**
 * Whether the engine runs in a worker thread of this process. Claude Desktop runs its extension
 * with its built-in Node, an Electron utility process whose executable is the app itself, and
 * refuses to start that executable as a child; elsewhere the engine is a detached process, which
 * outlives a restart of the server.
 */
export function searchInThread(): boolean {
  return process.versions.electron !== undefined;
}

/**
 * The engine in a worker thread, from the same argv as the process: [node, (loader,) entry, …args].
 * Its output goes to the run's log files (options.cwd), never to this process's stdout, the MCP pipe.
 * exitCode is set once the worker has stopped and its output is written.
 */
export async function startSearchThread(argv: string[], options: SpawnOptions): Promise<SearchProcess> {
  const prefix = selfCommand();
  const entry = prefix[prefix.length - 1];
  const dir = String(options.cwd);
  const out = fs.createWriteStream(path.join(dir, "search.stdout.log"), { flags: "a" });
  const err = fs.createWriteStream(path.join(dir, "search.stderr.log"), { flags: "a" });
  // A log file that cannot be written must not take the server down with it.
  for (const stream of [out, err]) stream.on("error", () => undefined);
  const written = Promise.all([out, err].map(stream => new Promise<void>(resolve => stream.once("close", () => resolve()))));
  const worker = new Worker(entry, {
    argv: argv.slice(prefix.length), execArgv: prefix.slice(1, -1), stdout: true, stderr: true,
  });
  worker.stdout.pipe(out);
  worker.stderr.pipe(err);
  const thread: SearchProcess = { exitCode: null, stop: () => void worker.terminate() };
  worker.on("error", error => {
    if (!err.writableEnded) err.write(`${errorText(error)}\n`);
  });
  worker.on("exit", code => void written.then(() => { thread.exitCode = code; }));
  await new Promise<void>((resolve, reject) => {
    worker.once("online", resolve);
    worker.once("error", reject);
  });
  worker.unref();
  return thread;
}

function startEngine(argv: string[], options: SpawnOptions): Promise<SearchProcess> {
  return searchInThread() ? startSearchThread(argv, options) : spawnSearch(argv, options);
}

async function launch(dir: string, manifest: any): Promise<void> {
  const argv = searchArgv(dir, manifest);
  // stdin/stdout must never touch the MCP stdio pipe.
  const out = fs.openSync(path.join(dir, "search.stdout.log"), "a");
  let child: SearchProcess;
  try {
    const err = fs.openSync(path.join(dir, "search.stderr.log"), "w");
    try {
      child = await hooks.spawn(argv, { cwd: dir, detached: true, stdio: ["ignore", out, err], windowsHide: true });
    } finally {
      fs.closeSync(err);
    }
  } finally {
    fs.closeSync(out);
  }
  ACTIVE.set(manifest.run_id, child);
  Object.assign(manifest, { search_status: "running", search_pid: child.pid ?? null, search_started_at: now() });
  delete manifest.search_error;
  saveRun(dir, manifest);
}

/** Popen.poll(): the exit code, a negative signal number, or null while running. */
function pollCode(child: SearchProcess): number | null {
  if (child.exitCode !== null && child.exitCode !== undefined) return child.exitCode;
  if (child.signalCode) return -((os.constants.signals as Record<string, number>)[child.signalCode] ?? 0);
  return null;
}

function alive(runId: string, pid: any): [boolean, number | null] {
  const child = ACTIVE.get(runId);
  if (child !== undefined) {
    const code = pollCode(child);
    return [code === null, code];
  }
  if (!truthy(pid)) return [false, null];
  return [hooks.processAlive(pid), null];
}

function stderrTail(dir: string): string | null {
  let lines: string[];
  try {
    lines = fs.readFileSync(path.join(dir, "search.stderr.log"), "utf8")
      .split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/).map(line => pyStrip(line));
  } catch (error) {
    if (isOSError(error)) return null;
    throw error;
  }
  lines = lines.filter(line => line);
  return lines.length ? pySlice(lines[lines.length - 1], 0, 400) : null;
}

/** Advance a running search: import results when done, fail it when the process died. */
export async function poll(dir: string, manifest: any): Promise<void> {
  if (need(manifest, "search_status") !== "running") return;
  const runId = need(manifest, "run_id");
  const [running, code] = alive(runId, get(manifest, "search_pid"));
  if (running) {
    const started = fromisoformat(get(manifest, "search_started_at") || now());
    if (!started.aware) throw new TypeError_("can't subtract offset-naive and offset-aware datetimes");
    if ((Date.now() - started.ms) / 1000 <= SEARCH_TIMEOUT) return;
    try {
      const thread = ACTIVE.get(runId)?.stop;
      if (thread) thread();
      else stopProcessTree(need(manifest, "search_pid"));
    } catch (error) {
      if (!(isOSError(error) || error instanceof KeyError || error instanceof TypeError_ || error instanceof TypeError)) throw error;
    }
    ACTIVE.delete(runId);
    fail(dir, manifest, `Search exceeded ${Math.floor(SEARCH_TIMEOUT / 60)} minutes and was stopped`);
    return;
  }
  ACTIVE.delete(runId);
  try {
    await importResults(dir, manifest);
  } catch (error) {
    if (!(isOSError(error) || isValueError(error))) throw error;
    const tail = stderrTail(dir);
    const status = code !== null ? ` with status ${code}` : "";
    fail(dir, manifest, tail ? `search process exited${status}: ${tail}` : errorText(error));
  }
}

/** A failed first search fails the run; a failed retry leaves the earlier results in place. */
function fail(dir: string, manifest: any, error: string): void {
  const retried = pop(manifest, "retry_sources");
  const update = pop(manifest, "update");
  pop(manifest, "search_question");
  if (truthy(update)) {
    manifest.search_status = "complete";
    setdefault(manifest, "updates", []).push({ ...update, error: pySlice(error, 0, 500), finished_at: now() });
  } else if (truthy(retried)) {
    manifest.search_status = "complete";
    manifest.last_retry = { sources: retried, error: pySlice(error, 0, 500), finished_at: now() };
  } else {
    manifest.search_status = "failed";
    manifest.search_error = pySlice(error, 0, 500);
  }
  pop(manifest, "search_pid");
  pop(manifest, "search_output");
  saveRun(dir, manifest);
}

function status(dir: string, manifest: any): Record<string, any> {
  const result = summary(manifest);
  const keys = [
    "run_id", "search_status", "search_error", "candidates", "already_known", "skipped_preprints",
    "skipped_no_identifier",
    "source_failures", "records_by_source", "records_filtered_by_source",
  ];
  const out: Record<string, any> = Object.fromEntries(keys.map(key => [key, result[key]]));
  out.run_dir = dir;
  if (truthy(get(manifest, "last_retry"))) out.last_retry = manifest.last_retry;
  const retryable = Object.keys(out.source_failures).filter(source => RETRYABLE.includes(source));
  if (need(manifest, "search_status") === "complete" && retryable.length) {
    out.note = `${retryable.join(", ")} failed; the other sources' results are usable. Retry later with `
      + "resume_search(run_id, retry_failed_sources=true); new records then need screening.";
  }
  return out;
}

/** Check on the search until it is no longer running or wait_seconds have passed (search._wait). */
export async function wait(dir: string, waitSeconds: number): Promise<Record<string, any>> {
  const deadline = monotonic() + waitSeconds;
  for (;;) {
    const result = await lockedRun(dir, async manifest => {
      await poll(dir, manifest);
      if (manifest.search_status !== "running" || monotonic() >= deadline) {
        const current = status(dir, manifest);
        if (current.search_status === "running") current.note = "Search is still running; call resume_search with this run_id";
        return current;
      }
      return null;
    });
    if (result !== null) return result;
    await sleep(1);
  }
}

async function runEuropepmc(dir: string, manifest: any, question: any): Promise<void> {
  try {
    await searchEuropepmc(dir, question, pyInt(need(manifest, "limit_per_source")));
    await importResults(dir, manifest);
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    manifest.search_status = "failed";
    manifest.search_error = pySlice(errorText(error), 0, 500);
    saveRun(dir, manifest);
  }
}

export async function startSearch(
  project: Project,
  question: any,
  sources: string[] | null = null,
  { limitPerSource = null, waitSeconds = 45 }: { limitPerSource?: number | null; waitSeconds?: number } = {},
): Promise<Record<string, any>> {
  const config = loadSettings(project.root).search;
  const checked = await validateQuestion(question, sources, project);
  const normalized = checked.normalized_question, chosen = checked.sources;
  const limit = truthy(limitPerSource) ? limitPerSource! : config.per_source;
  if (!(limit >= 1 && limit <= 200)) throw new ValueError("limit_per_source must be between 1 and 200");
  const [runId, dir] = newRunDir(project);
  atomicJson(path.join(dir, "question.json"), normalized);
  const initial = {
    schema_version: MANIFEST_VERSION,
    run_id: runId,
    created_at: now(),
    search_status: "running",
    sources: chosen,
    limit_per_source: limit,
    preprint_allow: config.preprint_allow,
    articles: {},
  };
  saveRun(dir, initial);
  await lockedRun(dir, async manifest => {
    if (chosen.length === 1 && chosen[0] === "europepmc") await runEuropepmc(dir, manifest, normalized);
    else await launch(dir, manifest);
  });
  const result = await wait(dir, waitSeconds);
  result.warnings = checked.warnings;
  return { ...project.summary(), ...result };
}

/**
 * Search again into an existing run, adding only new articles: a bot's update from fromDate on
 * (open-ended), or a deep review's next round with the question's own dates (fromDate null).
 */
export async function startUpdate(
  dir: string,
  question: any,
  sources: string[],
  { fromDate, perSource, cap, waitSeconds = 45, kind = "update" }: {
    fromDate: string | null; perSource: number; cap: number | null; waitSeconds?: number; kind?: string;
  },
): Promise<Record<string, any>> {
  await lockedRun(dir, async manifest => {
    await poll(dir, manifest);
    if (manifest.search_status === "running") throw new ValueError("A search is already running in this run");
    const number = get(manifest, "updates", []).length + 1;
    const windowed = normalizeQuestion(question);
    if (fromDate !== null && fromDate !== undefined) {
      windowed.filters.from_date = fromDate;
      delete windowed.filters.to_date;
    }
    const name = `question-update-${number}.json`;
    atomicJson(path.join(dir, name), windowed);
    Object.assign(manifest, {
      search_output: `search-update-${number}`, search_question: name, sources,
      limit_per_source: perSource,
      update: { number, kind, from_date: fromDate, cap, started_at: now() },
    });
    await launch(dir, manifest);
  });
  return wait(dir, waitSeconds);
}

export async function resumeSearch(
  runId: string, waitSeconds = 45, { retryFailedSources = false }: { retryFailedSources?: boolean } = {},
): Promise<Record<string, any>> {
  const dir = runDir(runId);
  const early = await lockedRun(dir, async manifest => {
    await poll(dir, manifest);
    if (manifest.search_status === "complete") {
      const failed = Object.keys(get(manifest, "source_failures", {})).filter(source => RETRYABLE.includes(source));
      if (!(retryFailedSources && failed.length)) return status(dir, manifest);
      manifest.search_retries = pyInt(get(manifest, "search_retries") || 0) + 1;
      manifest.search_output = `search-retry-${manifest.search_retries}`;
      manifest.retry_sources = failed;
      await launch(dir, manifest);
    }
    if (manifest.search_status === "failed") {
      const question = normalizeQuestion(readJson(path.join(dir, "question.json")));
      atomicJson(path.join(dir, "question.json"), question);
      const sources = get(manifest, "sources");
      if (Array.isArray(sources) && sources.length === 1 && sources[0] === "europepmc") await runEuropepmc(dir, manifest, question);
      else await launch(dir, manifest);
    }
    return null;
  });
  if (early !== null) return early;
  return wait(dir, waitSeconds);
}

let lastNcbiCall = 0;

/**
 * fetch._ncbi_pause, which search.py imports. fetch.ts keeps it private for now (see port-notes/agent-a.md,
 * Requests); until it is exported, the same pause runs here, with its own clock of the last NCBI call.
 */
async function ncbiPause(): Promise<void> {
  const shared = (fetching as Record<string, unknown>).ncbiPause;
  if (typeof shared === "function") return (shared as () => Promise<void>)();
  const interval = ncbiApiKey() ? 0.1 : 0.34;
  const delay = lastNcbiCall + interval - monotonic();
  if (delay > 0) await sleep(delay);
  lastNcbiCall = monotonic();
}

/** Functions tests replace (Python's unittest.mock.patch targets in med_lit_mcp.search). */
export const hooks = {
  /** subprocess.Popen (a worker thread under Claude Desktop's built-in Node) */
  spawn: startEngine as (argv: string[], options: SpawnOptions) => SearchProcess | Promise<SearchProcess>,
  /** platforms.process_alive (os.kill) */
  processAlive: (pid: number): boolean => processAlive(pid),
  safeHttp: (url: string, timeout?: number): Promise<unknown> => safeHttp(url, timeout),
  ncbiPause: (): Promise<void> | void => ncbiPause(),
  pubmedByTitle,
  crossrefByTitle,
  findIdentifiers,
  resolveMesh,
};
