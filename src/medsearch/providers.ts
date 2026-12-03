import { XmlError } from "../compat/etree.ts";
import { ValueError, errorText, pySlice, repr, truthy } from "../compat/py.ts";
import { Credentials } from "./config.ts";
import { HttpSession, SourceError } from "./http.ts";
import { Question, SourceStrategy } from "./models.ts";
import { normalizeExternalId, parsePmcXml, parsePubmedXml, reconstructAbstract } from "./parsers.ts";
import { casefold, isDict, pyInt, pyStr } from "./semantics.ts";

export const NCBI_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
export const OPENALEX_URL = "https://api.openalex.org/works";
export const S2_BULK_URL = "https://api.semanticscholar.org/graph/v1/paper/search/bulk";
export const S2_RELEVANCE_URL = "https://api.semanticscholar.org/graph/v1/paper/search";
export const SCOPUS_URL = "https://api.elsevier.com/content/search/scopus";
export const MESH_MATCH_THRESHOLD = 0.34;
export const SCOPUS_MAX_START = 5000;
export type Cursor = string | number | null;

export class Page {
  constructor(public records: Record<string, any>[], public next_cursor: Cursor, public total: number | null) {}
}

export interface SearchProvider {
  page_size: number;
  count(strategy: SourceStrategy): Promise<number>;
  fetchPage(strategy: SourceStrategy, cursor: Cursor, pageSize: number): Promise<Page>;
}

export abstract class Provider implements SearchProvider {
  abstract source: string;
  page_size = 100;
  constructor(public session: HttpSession, public credentials: Credentials) {}
  abstract count(strategy: SourceStrategy): Promise<number>;
  abstract fetchPage(strategy: SourceStrategy, cursor: Cursor, pageSize: number): Promise<Page>;
}

export class NCBIProvider extends Provider {
  override page_size = 200;
  source: string;
  database: string;

  constructor(session: HttpSession, credentials: Credentials, { database }: { database: string }) {
    super(session, credentials);
    this.database = database;
    this.source = database;
  }

  params(values: Record<string, any>): Record<string, any> {
    if (!this.credentials.ncbi_email) throw new SourceError(`${this.source} requires NCBI_EMAIL`);
    const params: Record<string, any> = { db: this.database, retmode: "json", tool: "med-lit-mcp", email: this.credentials.ncbi_email, ...values };
    if (this.credentials.ncbi_api_key) params.api_key = this.credentials.ncbi_api_key;
    return params;
  }

  async count(strategy: SourceStrategy): Promise<number> {
    const data = await this.session.json("ncbi", `${NCBI_BASE}/esearch.fcgi`, { params: this.params({ term: strategy.selectedQuery, retmax: 0 }) });
    try { return pyInt(data.esearchresult.count); } catch { throw new SourceError(`${this.source} returned an invalid count response`); }
  }

  async fetchPage(strategy: SourceStrategy, cursor: Cursor, pageSize: number): Promise<Page> {
    const start = pyInt(cursor || 0);
    const size = Math.min(pageSize, this.page_size);
    const data = await this.session.json("ncbi", `${NCBI_BASE}/esearch.fcgi`, { params: this.params({ term: strategy.selectedQuery, retstart: start, retmax: size }) });
    const result = data.esearchresult || {};
    const ids = (result.idlist || []).map(pyStr);
    let total: number | null;
    try { total = pyInt(Object.hasOwn(result, "count") ? result.count : 0); } catch { total = null; }
    if (!ids.length) return new Page([], null, total);
    const xml = await this.session.text("ncbi", `${NCBI_BASE}/efetch.fcgi`, { params: this.params({ id: ids.join(","), retmode: "xml" }) });
    let records: Record<string, any>[];
    try {
      records = this.database === "pubmed" ? parsePubmedXml(xml, { startRank: start + 1 }) : parsePmcXml(xml, { startRank: start + 1 });
    } catch (error) {
      if (!(error instanceof XmlError)) throw error;
      throw new SourceError(`${this.source} returned invalid XML`);
    }
    const nextStart = start + ids.length;
    return new Page(records, total === null || nextStart < total ? nextStart : null, total);
  }
}

export class OpenAlexProvider extends Provider {
  source = "openalex";
  override page_size = 200;

  params(strategy: SourceStrategy, { cursor, perPage }: { cursor: string; perPage: number }): Record<string, any> {
    const params: Record<string, any> = { ...strategy.request_parameters, search: strategy.selectedQuery, cursor, "per-page": perPage };
    if (this.credentials.openalex_api_key) params.api_key = this.credentials.openalex_api_key;
    else if (this.credentials.ncbi_email) params.mailto = this.credentials.ncbi_email;
    return params;
  }

  async count(strategy: SourceStrategy): Promise<number> {
    const data = await this.session.json(this.source, OPENALEX_URL, { params: this.params(strategy, { cursor: "*", perPage: 1 }) });
    try { return pyInt((data.meta || {}).count); } catch { throw new SourceError("openalex returned an invalid count response"); }
  }

  async fetchPage(strategy: SourceStrategy, cursor: Cursor, pageSize: number): Promise<Page> {
    const token = pyStr(cursor || "*");
    const data = await this.session.json(this.source, OPENALEX_URL, { params: this.params(strategy, { cursor: token, perPage: Math.min(pageSize, this.page_size) }) });
    const meta = data.meta || {};
    let total: number | null;
    try { total = pyInt(Object.hasOwn(meta, "count") ? meta.count : 0); } catch { total = null; }
    const records = (data.results || []).filter(isDict).map(OpenAlexProvider.record);
    return new Page(records, records.length ? meta.next_cursor ?? null : null, total);
  }

  static record(item: Record<string, any>): Record<string, any> {
    const ids = item.ids || {};
    const primary = item.primary_location || {};
    const source = primary.source || {};
    const authors = (item.authorships || []).filter((entry: any) => truthy((entry.author || {}).display_name)).map((entry: any) => pyStr(entry.author.display_name));
    return {
      source: "openalex",
      source_id: normalizeExternalId(item.id, "openalex") || "",
      title: item.display_name || item.title || "",
      abstract: reconstructAbstract(item.abstract_inverted_index),
      authors,
      journal: source.display_name ?? null,
      publication_date: item.publication_date ?? null,
      year: truthy(item.publication_year) ? pyStr(item.publication_year) : null,
      doi: normalizeExternalId(ids.doi || item.doi, "doi"),
      pmid: normalizeExternalId(ids.pmid, "pubmed"),
      pmcid: normalizeExternalId(ids.pmcid, "pmc"),
      citation_count: pyInt(item.cited_by_count || 0),
      url: primary.landing_page_url || item.id || null,
      publication_types: truthy(item.type) ? [pyStr(item.type)] : [],
      mesh_terms: [],
      language: item.language ?? null,
    };
  }
}

export class SemanticScholarProvider extends Provider {
  source = "semantic-scholar";
  override page_size = 1000;
  static readonly fields = "paperId,title,abstract,authors,venue,year,publicationDate,externalIds,citationCount,url,publicationTypes,journal";
  readonly fields = SemanticScholarProvider.fields;

  headers(): Record<string, string> { return this.credentials.semantic_scholar_api_key ? { "x-api-key": this.credentials.semantic_scholar_api_key } : {}; }
  params(strategy: SourceStrategy, { limit, cursor = null }: { limit: number; cursor?: Cursor }): Record<string, any> {
    const params = { ...strategy.request_parameters };
    const endpoint = Object.hasOwn(params, "endpoint") ? params.endpoint : "relevance";
    delete params.endpoint;
    Object.assign(params, { query: strategy.selectedQuery, limit, fields: this.fields });
    if (cursor !== null) params[endpoint === "bulk" ? "token" : "offset"] = cursor;
    return params;
  }
  static url(strategy: SourceStrategy): string { return strategy.request_parameters.endpoint === "bulk" ? S2_BULK_URL : S2_RELEVANCE_URL; }

  async count(strategy: SourceStrategy): Promise<number> {
    const data = await this.session.json(this.source, SemanticScholarProvider.url(strategy), { params: this.params(strategy, { limit: 1 }), headers: this.headers() });
    try { return pyInt(Object.hasOwn(data, "total") ? data.total : 0); } catch { throw new SourceError("semantic-scholar returned an invalid count response"); }
  }

  async fetchPage(strategy: SourceStrategy, cursor: Cursor, pageSize: number): Promise<Page> {
    const bulk = strategy.request_parameters.endpoint === "bulk";
    const limit = Math.min(pageSize, bulk ? this.page_size : 100);
    const data = await this.session.json(this.source, SemanticScholarProvider.url(strategy), { params: this.params(strategy, { limit, cursor }), headers: this.headers() });
    let total: number | null;
    try { total = pyInt(Object.hasOwn(data, "total") ? data.total : 0); } catch { total = null; }
    const records = (data.data || []).filter(isDict).map(SemanticScholarProvider.record);
    return new Page(records, records.length ? (bulk ? data.token : data.next) ?? null : null, total);
  }

  static record(item: Record<string, any>): Record<string, any> {
    const ids = item.externalIds || {};
    const journal = item.journal || {};
    return {
      source: "semantic-scholar",
      source_id: pyStr(item.paperId || ""),
      title: item.title || "",
      abstract: item.abstract ?? null,
      authors: (item.authors || []).filter((author: any) => isDict(author) && truthy(author.name)).map((author: any) => pyStr(author.name)),
      journal: journal.name || item.venue || null,
      publication_date: item.publicationDate ?? null,
      year: truthy(item.year) ? pyStr(item.year) : null,
      doi: normalizeExternalId(ids.DOI, "doi"),
      pmid: normalizeExternalId(ids.PubMed, "pubmed"),
      pmcid: normalizeExternalId(ids.PubMedCentral, "pmc"),
      citation_count: pyInt(item.citationCount || 0),
      url: item.url ?? null,
      publication_types: (item.publicationTypes || []).map(pyStr),
      mesh_terms: [],
      language: null,
    };
  }
}

export class ScopusProvider extends Provider {
  source = "scopus";
  override page_size = 25;
  fallback_view: string | null = null;

  async search(strategy: SourceStrategy, params: Record<string, any>): Promise<Record<string, any>> {
    const view = this.fallback_view || (Object.hasOwn(strategy.request_parameters, "view") ? strategy.request_parameters.view : "STANDARD");
    const query = { query: strategy.selectedQuery, view, ...params };
    try { return await this.session.json(this.source, SCOPUS_URL, { params: query, headers: this.headers() }); }
    catch (error) {
      if (!(error instanceof SourceError) || view === "STANDARD" || !/HTTP 40[13](?![\p{L}\p{N}_])/u.test(errorText(error))) throw error;
      this.fallback_view = "STANDARD";
      return this.session.json(this.source, SCOPUS_URL, { params: { ...query, view: "STANDARD" }, headers: this.headers() });
    }
  }

  headers(): Record<string, string> {
    if (!this.credentials.scopus_api_key) throw new SourceError("scopus requires SCOPUS_API_KEY");
    const headers: Record<string, string> = { "X-ELS-APIKey": this.credentials.scopus_api_key, Accept: "application/json" };
    if (this.credentials.scopus_insttoken) headers["X-ELS-Insttoken"] = this.credentials.scopus_insttoken;
    return headers;
  }

  async count(strategy: SourceStrategy): Promise<number> {
    const data = await this.search(strategy, { count: 1, start: 0 });
    try { return pyInt((data["search-results"] || {})["opensearch:totalResults"]); } catch { throw new SourceError("scopus returned an invalid count response"); }
  }

  async fetchPage(strategy: SourceStrategy, cursor: Cursor, pageSize: number): Promise<Page> {
    const start = pyInt(cursor || 0);
    if (start >= SCOPUS_MAX_START) return new Page([], null, null);
    const count = Math.min(pageSize, this.page_size, SCOPUS_MAX_START - start);
    const data = await this.search(strategy, { count, start });
    const result = data["search-results"] || {};
    let total: number | null;
    try { total = pyInt(Object.hasOwn(result, "opensearch:totalResults") ? result["opensearch:totalResults"] : 0); } catch { total = null; }
    const entries = (result.entry || []).filter(isDict);
    const records = entries.map(ScopusProvider.record);
    const nextStart = start + entries.length;
    const exhausted = !entries.length || nextStart >= SCOPUS_MAX_START || total !== null && nextStart >= total;
    return new Page(records, exhausted ? null : nextStart, total);
  }

  static record(item: Record<string, any>): Record<string, any> {
    const link = (item.link || []).find((link: any) => isDict(link) && link["@ref"] === "scopus");
    const identifier = pyStr(item["dc:identifier"] || item.eid || "");
    let authors = (item.author || []).filter((author: any) => isDict(author) && truthy(author.authname)).map((author: any) => pyStr(author.authname));
    if (!authors.length && truthy(item["dc:creator"])) authors = [pyStr(item["dc:creator"])];
    return {
      source: "scopus",
      source_id: identifier.replace(/^SCOPUS_ID:/, ""),
      title: item["dc:title"] || "",
      abstract: item["dc:description"] ?? null,
      authors,
      journal: item["prism:publicationName"] ?? null,
      publication_date: item["prism:coverDate"] ?? null,
      year: pySlice(pyStr(Object.hasOwn(item, "prism:coverDate") ? item["prism:coverDate"] : ""), 0, 4) || null,
      doi: normalizeExternalId(item["prism:doi"], "doi"),
      pmid: truthy(item["pubmed-id"]) ? pyStr(item["pubmed-id"]) : null,
      pmcid: null,
      citation_count: pyInt(item["citedby-count"] || 0),
      url: link?.["@href"] ?? null,
      publication_types: truthy(item.subtypeDescription) ? [pyStr(item.subtypeDescription)] : [],
      mesh_terms: [],
      language: null,
    };
  }
}

export class MeshResolver {
  constructor(public session: HttpSession, public credentials: Credentials) {}

  async resolveQuestion(question: Question): Promise<string[]> {
    const warnings: string[] = [];
    if (!this.credentials.ncbi_email) return ["MeSH resolution skipped because NCBI_EMAIL is not configured."];
    for (const [name, block] of Object.entries(question.components)) {
      for (const group of block.groups) {
        const candidates = [...new Set([...group.candidate_mesh, group.text])].slice(0, 6);
        for (const candidate of candidates) {
          let heading: string | null;
          try { heading = await this.resolve(candidate); }
          catch (error) {
            if (!(error instanceof SourceError)) throw error;
            warnings.push(`MeSH resolution failed for ${name}/${group.label}/${candidate}: ${errorText(error)}`);
            continue;
          }
          if (heading && !new Set(group.resolved_mesh.map(casefold)).has(casefold(heading))) {
            group.resolved_mesh.push(heading);
            if (!group.candidate_mesh.includes(candidate)) warnings.push(`MeSH heading ${repr(heading)} was derived from the canonical text of ${name}/${group.label} and added to the query; remove it by re-planning with --no-mesh if it is too broad.`);
          } else if (!heading && group.candidate_mesh.includes(candidate)) {
            warnings.push(`Candidate MeSH heading was not validated for ${name}/${group.label}: ${candidate}`);
          }
        }
      }
    }
    return warnings;
  }

  async resolve(candidate: string): Promise<string | null> {
    return await this.resolveTerm(candidate, `"${candidate}"[MeSH Terms]`) || await this.resolveTerm(candidate, candidate);
  }

  private async resolveTerm(candidate: string, term: string): Promise<string | null> {
    const params: Record<string, any> = { db: "mesh", term, retmode: "json", retmax: 3, tool: "med-lit-mcp", email: this.credentials.ncbi_email };
    if (this.credentials.ncbi_api_key) params.api_key = this.credentials.ncbi_api_key;
    const data = await this.session.json("ncbi", `${NCBI_BASE}/esearch.fcgi`, { params });
    const ids = [...((data.esearchresult || {}).idlist || [])];
    if (!ids.length) return null;
    const summaryParams = { ...params };
    delete summaryParams.term;
    delete summaryParams.retmax;
    summaryParams.id = ids.map(pyStr).join(",");
    const summary = await this.session.json("ncbi", `${NCBI_BASE}/esummary.fcgi`, { params: summaryParams });
    const result = summary.result || {};
    const normalized = tokens(candidate);
    let bestHeading: string | null = null;
    let bestScore = 0;
    for (const uid of result.uids || []) {
      const entry = result[pyStr(uid)];
      if (!isDict(entry)) continue;
      const terms = (entry.ds_meshterms || []).filter(truthy).map(pyStr);
      if (!terms.length) continue;
      const score = Math.max(...terms.map((value: string) => overlap(normalized, tokens(value))));
      if (score > bestScore) { bestHeading = terms[0]; bestScore = score; }
    }
    return bestScore >= MESH_MATCH_THRESHOLD ? bestHeading : null;
  }
}

export function providerFor(source: string, session: HttpSession, credentials: Credentials): Provider {
  if (["pubmed", "pmc"].includes(source)) return new NCBIProvider(session, credentials, { database: source });
  if (source === "openalex") return new OpenAlexProvider(session, credentials);
  if (source === "semantic-scholar") return new SemanticScholarProvider(session, credentials);
  if (source === "scopus") return new ScopusProvider(session, credentials);
  throw new ValueError(`unsupported source ${source}`);
}

function tokens(value: string): Set<string> { return new Set(casefold(value).match(/[a-z0-9]+/g) ?? []); }
function overlap(left: Set<string>, right: Set<string>): number { return [...left].filter(word => right.has(word)).length / Math.max(new Set([...left, ...right]).size, 1); }
