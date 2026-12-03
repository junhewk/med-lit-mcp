import { cpCompare, pyFloat } from "../compat/json.ts";
import { deepcopy, pyLen, pyRound, pyStrip, squash, truthy } from "../compat/py.ts";
import { ConceptBlock, ConceptGroup, Question } from "./models.ts";
import { casefold, pyInt, pyStr, utcDate } from "./semantics.ts";

export const RANKING_VERSION = "mdr-v2-grouped";
export const STOP_WORDS = new Set(["about", "adult", "adults", "among", "and", "are", "care", "clinical", "effect", "effects", "for", "from", "health", "medical", "patient", "patients", "people", "study", "that", "the", "their", "this", "using", "versus", "with"]);
type RecordData = Record<string, any>;

export function deduplicate(records: RecordData[]): RecordData[] {
  const prepared = records.map(prepare);
  const parents = prepared.map((_, index) => index);
  function find(index: number): number {
    while (parents[index] !== index) { parents[index] = parents[parents[index]]; index = parents[index]; }
    return index;
  }
  function union(left: number, right: number): void {
    const a = find(left);
    const b = find(right);
    if (a !== b) parents[Math.max(a, b)] = Math.min(a, b);
  }
  const owners = new Map<string, number>();
  for (const [index, record] of prepared.entries()) {
    for (const key of strongKeys(record)) {
      if (owners.has(key)) union(index, owners.get(key)!);
      else owners.set(key, index);
    }
  }
  const titles = new Map<string, number[]>();
  for (const [index, record] of prepared.entries()) {
    const key = titleYearKey(record);
    if (key) { if (!titles.has(key)) titles.set(key, []); titles.get(key)!.push(index); }
  }
  for (const indices of titles.values()) {
    const roots = [...new Set(indices.map(find))];
    const strongRoots = roots.filter(root => indices.some(index => find(index) === root && strongKeys(prepared[index]).length));
    const weakRoots = roots.filter(root => !strongRoots.includes(root));
    if (strongRoots.length === 1) for (const root of weakRoots) union(strongRoots[0], root);
    else if (!strongRoots.length && weakRoots.length) for (const root of weakRoots.slice(1)) union(weakRoots[0], root);
  }
  const grouped = new Map<number, number[]>();
  for (let index = 0; index < prepared.length; index++) {
    const root = find(index);
    if (!grouped.has(root)) grouped.set(root, []);
    grouped.get(root)!.push(index);
  }
  const canonical: RecordData[] = [];
  for (const indices of [...grouped.values()].sort((a, b) => a[0] - b[0])) {
    let merged = prepared[indices[0]];
    for (const index of indices.slice(1)) merged = merge(merged, prepared[index]);
    canonical.push(merged);
  }
  for (const [offset, record] of canonical.entries()) {
    record.canonical_id = canonicalId(record, offset + 1);
    record.native_merge_order = offset + 1;
  }
  return canonical;
}

export function rankRecords(records: RecordData[], question: Question, { today = null }: { today?: string | Date | null } = {}): RecordData[] {
  const asOf = today === null ? new Date().toISOString().slice(0, 10) : today instanceof Date ? today.toISOString().slice(0, 10) : today;
  const ranked: RecordData[] = [];
  for (const record of records) {
    const [evidenceLevel, evidence] = evidenceScore(record);
    const citation = citationScore(record.citation_count);
    const halfLife = question.framework === "PICO" ? 3 : 5;
    const recency = recencyScore(record.publication_date || record.year, { halfLifeYears: halfLife, today: asOf });
    const [relevance, groupRelevance] = relevanceDetails(record, question);
    let base: number;
    let profile: string;
    if (question.framework === "PICO") {
      base = evidence * (0.30 / 0.85) + citation * (0.15 / 0.85) + recency * (0.40 / 0.85);
      profile = "pico-clinical-no-journal-bonus";
    } else {
      base = evidence * 0.40 + citation * 0.30 + recency * 0.30;
      profile = "pcc-general";
    }
    const composite = base * 0.55 + relevance * 0.45;
    const item = deepcopy(record);
    item.ranking = {
      version: RANKING_VERSION,
      profile,
      ranked_as_of: asOf,
      evidence_category: evidenceLevel,
      evidence_score: pyRound(evidence, 6),
      citation_score: pyRound(citation, 6),
      recency_score: pyRound(recency, 6),
      relevance_score: pyRound(relevance, 6),
      group_relevance: Object.fromEntries(Object.entries(groupRelevance).map(([key, value]) => [key, pyRound(value, 6)])),
      base_score: pyRound(base, 6),
      composite_score: pyRound(composite, 6),
      disclaimer: "Prioritization heuristic only; not GRADE, risk-of-bias, evidence quality, or a systematic-review conclusion.",
    };
    ranked.push(item);
  }
  ranked.sort((a, b) => Number(b.ranking.composite_score) - Number(a.ranking.composite_score) || cpCompare(casefold(pyStr(a.title || "")), casefold(pyStr(b.title || ""))) || cpCompare(pyStr(a.canonical_id || ""), pyStr(b.canonical_id || "")));
  for (const [index, item] of ranked.entries()) item.ranking.rank = index + 1;
  return ranked;
}

export function evidenceScore(record: RecordData): [string, number] {
  const text = casefold([...(record.publication_types || []).map(pyStr), pyStr(record.title || ""), pyStr(record.abstract || "")].join(" "));
  const patterns: [string, number, string[]][] = [
    ["I", 1.0, ["systematic review", "meta-analysis", "meta analysis"]],
    ["II", 0.8, ["randomized controlled trial", "randomised controlled trial", "randomized trial", "randomised trial", "clinical trial"]],
    ["III", 0.6, ["cohort", "case-control", "case control", "prospective", "retrospective"]],
    ["IV", 0.4, ["case report", "case series", "cross-sectional", "cross sectional"]],
    ["V", 0.2, ["editorial", "expert opinion", "commentary", "letter"]],
  ];
  for (const [label, score, needles] of patterns) if (needles.some(needle => text.includes(needle))) return [label, pyFloat(score)];
  return ["unknown", 0.3];
}

export function citationScore(value: any): number {
  let count: number;
  try { count = pyInt(truthy(value) ? value : 0); } catch { count = 0; }
  return pyFloat(count > 0 ? Math.min(Math.log(count + 1) / Math.log(1000), 1.0) : 0.0);
}

export function recencyScore(value: any, { halfLifeYears, today = null }: { halfLifeYears: number; today?: string | Date | null }): number {
  const parsed = parseDate(value);
  if (parsed === null) return 0.5;
  const current = today === null ? new Date().toISOString().slice(0, 10) : today instanceof Date ? today.toISOString().slice(0, 10) : today;
  const yearsOld = Math.max((Date.parse(current) - parsed.getTime()) / 86400000 / 365.25, 0.0);
  return pyFloat(Math.max(0.5 ** (yearsOld / halfLifeYears), 0.1));
}

export function relevanceScore(record: RecordData, question: Question): number { return pyFloat(relevanceDetails(record, question)[0]); }

function relevanceDetails(record: RecordData, question: Question): [number, Record<string, number>] {
  const haystack = casefold([pyStr(record.title || ""), pyStr(record.abstract || ""), pyStr(record.journal || ""), ...(record.mesh_terms || []).map(pyStr), ...(record.publication_types || []).map(pyStr)].join(" "));
  const recordTokens = tokens(haystack);
  const allTerms = Object.values(question.components).flatMap(blockTerms);
  const queryScore = termsScore(allTerms, haystack, recordTokens);
  const componentTokens = Object.fromEntries(Object.entries(question.components).map(([name, block]) => [name, new Set(blockTerms(block).flatMap(term => [...tokens(term)]))]));
  const groupScores: Record<string, number> = {};
  for (const [component, block] of Object.entries(question.components)) {
    const ignore = new Set(Object.entries(componentTokens).filter(([name]) => name !== component).flatMap(([, words]) => [...words]));
    for (const group of block.groups) groupScores[`${component}.${group.label}`] = termsScore(groupTerms(group), haystack, recordTokens, { ignore });
  }
  const population = componentScore(question.components.population, "population", groupScores);
  let relevance: number;
  if (question.framework === "PICO") {
    const focus = componentScore(question.components.intervention, "intervention", groupScores);
    const optionalScores = ["comparison", "outcome"].filter(name => Object.hasOwn(question.components, name)).map(name => componentScore(question.components[name], name, groupScores));
    const optional = optionalScores.length ? Math.max(...optionalScores) : 0.5;
    relevance = focus * 0.50 + population * 0.20 + optional * 0.10 + queryScore * 0.20;
    if (focus === 0.0) relevance = Math.min(relevance, 0.28);
  } else {
    const focus = componentScore(question.components.concept, "concept", groupScores);
    const context = Object.hasOwn(question.components, "context") ? componentScore(question.components.context, "context", groupScores) : 0.5;
    relevance = focus * 0.40 + context * 0.35 + population * 0.10 + queryScore * 0.15;
    if (focus === 0.0) relevance = Math.min(relevance, 0.28);
  }
  if (population === 0.0) relevance = Math.min(relevance, 0.60);
  return [Math.max(0.0, Math.min(relevance, 1.0)), groupScores];
}

function prepare(record: RecordData): RecordData {
  const item = deepcopy(record);
  item.doi = doi(item.doi);
  item.pmid = digits(item.pmid);
  item.pmcid = pmcid(item.pmcid);
  item.source_records = [{ source: item.source ?? null, source_id: item.source_id ?? null, source_rank: item.source_rank ?? null, url: item.url ?? null }];
  item.sources = [item.source ?? null];
  return item;
}

function merge(left: RecordData, right: RecordData): RecordData {
  const result = deepcopy(left);
  result.source_records = [...(left.source_records ?? []), ...(right.source_records ?? [])];
  result.sources = [...new Set([...(left.sources ?? []), ...(right.sources ?? [])])];
  for (const name of ["doi", "pmid", "pmcid", "publication_date", "year", "journal", "url", "language"]) {
    if (!truthy(result[name]) && truthy(right[name])) result[name] = right[name];
  }
  for (const name of ["abstract", "title"]) {
    if (pyLen(pyStr(right[name] || "")) > pyLen(pyStr(result[name] || ""))) result[name] = right[name];
  }
  if ((right.authors || []).length > (result.authors || []).length) result.authors = right.authors;
  result.citation_count = Math.max(pyInt(result.citation_count || 0), pyInt(right.citation_count || 0));
  for (const name of ["publication_types", "mesh_terms"]) result[name] = [...new Set([...(result[name] || []), ...(right[name] || [])])];
  return result;
}

function strongKeys(record: RecordData): string[] {
  return ["doi", "pmid", "pmcid"].filter(key => truthy(record[key])).map(key => `${key}:${pyStr(record[key])}`);
}
function titleYearKey(record: RecordData): string {
  const title = casefold(pyStr(record.title || "")).replace(/[^a-z0-9]+/g, " ").trim();
  return title ? `${title}:${pyStr(record.year || "")}` : "";
}
function canonicalId(record: RecordData, index: number): string {
  if (truthy(record.doi)) return `doi:${pyStr(record.doi)}`;
  if (truthy(record.pmid)) return `pmid:${pyStr(record.pmid)}`;
  if (truthy(record.pmcid)) return `pmcid:${pyStr(record.pmcid)}`;
  return `record:${index}:${titleYearKey(record)}`;
}
function doi(value: any): string | null { return truthy(value) ? pyStrip(pyStr(value)).replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "").toLowerCase() : null; }
function digits(value: any): string | null { return /\p{Nd}+/u.exec(pyStr(truthy(value) ? value : ""))?.[0] ?? null; }
function pmcid(value: any): string | null {
  if (!truthy(value)) return null;
  const match = /(?:PMC)?(\p{Nd}+)/iu.exec(pyStr(value));
  return match ? `PMC${match[1]}` : null;
}
function tokens(value: string): Set<string> { return new Set((casefold(value).match(/[a-z0-9]+/g) ?? []).filter(token => token.length >= 3 && !STOP_WORDS.has(token))); }
function blockTerms(block: ConceptBlock): string[] { return [...new Set(block.groups.flatMap(groupTerms))]; }
function groupTerms(group: ConceptGroup): string[] { return [...new Set(group.allTerms())]; }
function componentScore(block: ConceptBlock, component: string, groupScores: Record<string, number>): number { return Math.min(...block.groups.map(group => groupScores[`${component}.${group.label}`])); }

function termsScore(terms: string[], haystack: string, haystackTokens: Set<string>, { ignore = null }: { ignore?: Set<string> | null } = {}): number {
  if (!terms.length) return 0.5;
  const scores: number[] = [];
  for (const term of terms) {
    const normalized = squash(casefold(term));
    const termTokens = new Set([...tokens(normalized)].filter(word => !ignore?.has(word)));
    if (normalized && haystack.includes(normalized)) scores.push(1.0);
    else if (termTokens.size) scores.push([...termTokens].filter(word => haystackTokens.has(word)).length / termTokens.size);
  }
  return scores.length ? Math.max(...scores) : 0.0;
}

function parseDate(value: any): Date | null {
  const text = pyStrip(pyStr(truthy(value) ? value : ""));
  const match = /^(\p{Nd}{4})(?:-([0-9]{1,2})(?:-([0-9]{1,2}))?)?$/u.exec(text);
  if (!match) return null;
  const year = pyInt(match[1]);
  const month = Number(match[2] ?? "1");
  const day = Number(match[3] ?? "1");
  const parsed = utcDate(year, month, day);
  return year >= 1 && year <= 9999 && parsed.getUTCFullYear() === year && parsed.getUTCMonth() + 1 === month && parsed.getUTCDate() === day ? parsed : null;
}
