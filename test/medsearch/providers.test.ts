import assert from "node:assert/strict";
import { test } from "node:test";
import { Credentials } from "../../src/medsearch/config.ts";
import { HttpSession, SourceError } from "../../src/medsearch/http.ts";
import { Question } from "../../src/medsearch/models.ts";
import { MeshResolver, NCBIProvider, OpenAlexProvider, ScopusProvider, SemanticScholarProvider } from "../../src/medsearch/providers.ts";
import { compileStrategy } from "../../src/medsearch/query.ts";
import { repr } from "../../src/compat/py.ts";
import { pyCall } from "../oracle.ts";
import { pyExpression, response, useSearchCase } from "./helpers.ts";

useSearchCase();
function strategyFor(source: string) {
  const question = Question.fromDict({ schema_version: "1", framework: "PICO", question: "A question", components: { population: { text: "adults" }, intervention: { text: "treatment" } } });
  return compileStrategy(question, { mode: "quick", limitPerSource: 1, sources: [source] }).strategies[source];
}

test("test_ncbi_count_fetch_and_mesh_resolution", async () => {
  const session = new HttpSession({ intervals: { ncbi: 0 }, transport: request => {
    const url = new URL(request.url);
    const database = url.searchParams.get("db");
    if (url.pathname.endsWith("esearch.fcgi") && database === "mesh") return response({ esearchresult: { idlist: ["1"] } });
    if (url.pathname.endsWith("esummary.fcgi") && database === "mesh") return response({ result: { uids: ["1"], "1": { uid: "1", ds_meshterms: ["Diabetes Mellitus, Type 2", "Diabetes Mellitus, Type II", "NIDDM"] } } });
    if (url.pathname.endsWith("efetch.fcgi") && database === "mesh") assert.fail("MeSH resolution must not call efetch; it returns plain text");
    if (url.pathname.endsWith("esearch.fcgi") && url.searchParams.get("retmax") === "0") return response({ esearchresult: { count: "1", idlist: [] } });
    if (url.pathname.endsWith("esearch.fcgi")) return response({ esearchresult: { count: "1", idlist: ["123"] } });
    return new Response("<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Title</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>");
  } });
  const credentials = new Credentials({ ncbi_email: "person@example.org" });
  const provider = new NCBIProvider(session, credentials, { database: "pubmed" });
  const strategy = strategyFor("pubmed");
  assert.equal(await provider.count(strategy), 1);
  const page = await provider.fetchPage(strategy, null, 20);
  assert.equal(page.records[0].pmid, "123");
  assert.equal(page.next_cursor, null);
  const resolver = new MeshResolver(session, credentials);
  assert.equal(await resolver.resolve("type 2 diabetes"), "Diabetes Mellitus, Type 2");
  assert.equal(await resolver.resolve("NIDDM"), "Diabetes Mellitus, Type 2");
  assert.equal(await resolver.resolve("photosynthesis in ferns"), null);
});
test("test_a_near_miss_heading_resolves_through_a_plain_search", async () => {
  const session = new HttpSession({ intervals: { ncbi: 0 }, transport: request => {
    const url = new URL(request.url);
    if (url.pathname.endsWith("esearch.fcgi")) return response({ esearchresult: { idlist: url.searchParams.get("term")!.includes("[MeSH Terms]") ? [] : ["7"] } });
    return response({ result: { uids: ["7"], "7": { ds_meshterms: ["Medical History Taking", "History Taking, Medical", "Anamnesis"] } } });
  } });
  const resolver = new MeshResolver(session, new Credentials({ ncbi_email: "person@example.org" }));
  assert.equal(await resolver.resolve("History Taking"), "Medical History Taking");
  assert.equal(await resolver.resolve("photosynthesis in ferns"), null);
});
test("test_ncbi_requires_contact_email", async () => {
  const session = new HttpSession({ transport: () => response({}, 500) });
  await assert.rejects(new NCBIProvider(session, new Credentials(), { database: "pubmed" }).count(strategyFor("pubmed")), { name: "SourceError", message: /NCBI_EMAIL/ });
});
test("test_openalex_semantic_scholar_and_scopus_normalization", async () => {
  const session = new HttpSession({ intervals: { openalex: 0, "semantic-scholar": 0, scopus: 0 }, transport: request => {
    const host = new URL(request.url).hostname;
    if (host === "api.openalex.org") return response({ meta: { count: 1, next_cursor: null }, results: [{ id: "https://openalex.org/W1", display_name: "OpenAlex title", publication_year: 2025, ids: { doi: "https://doi.org/10.1/test" }, authorships: [{ author: { display_name: "A Author" } }], abstract_inverted_index: { Abstract: [0], text: [1] }, cited_by_count: 4 }] });
    if (host === "api.semanticscholar.org") {
      assert.equal(request.headers.get("x-api-key"), "s2-key");
      return response({ total: 1, next: 1, data: [{ paperId: "S1", title: "S2 title", externalIds: { PubMed: "222" }, authors: [], citationCount: 3 }] });
    }
    assert.equal(request.headers.get("x-els-apikey"), "scopus-key");
    return response({ "search-results": { "opensearch:totalResults": "1", entry: [{ "dc:identifier": "SCOPUS_ID:3", "dc:title": "Scopus title", "prism:doi": "10.2/test", "citedby-count": "2" }] } });
  } });
  const credentials = new Credentials({ semantic_scholar_api_key: "s2-key", scopus_api_key: "scopus-key" });
  const openalex = await new OpenAlexProvider(session, credentials).fetchPage(strategyFor("openalex"), null, 10);
  assert.equal(openalex.records[0].source_id, "W1");
  assert.equal(openalex.records[0].abstract, "Abstract text");
  const semantic = await new SemanticScholarProvider(session, credentials).fetchPage(strategyFor("semantic-scholar"), null, 10);
  assert.equal(semantic.records[0].pmid, "222");
  assert.equal(semantic.next_cursor, 1);
  const scopus = await new ScopusProvider(session, credentials).fetchPage(strategyFor("scopus"), null, 10);
  assert.equal(scopus.records[0].source_id, "3");
});
test("test_scopus_complete_view_falls_back_to_standard", async () => {
  const views: string[] = [];
  const session = new HttpSession({ intervals: { scopus: 0 }, transport: request => {
    const view = new URL(request.url).searchParams.get("view")!;
    views.push(view);
    if (view === "COMPLETE" && !request.headers.get("x-els-apikey")?.includes("entitled")) return response({ "service-error": { status: { statusText: "view not authorized" } } }, 401);
    return response({ "search-results": { "opensearch:totalResults": "1", entry: [{ "dc:identifier": "SCOPUS_ID:9", "dc:title": "Scopus title", "dc:creator": "First A.", author: [{ authname: "First A." }, { authname: "Second B." }], "pubmed-id": "4242" }] } });
  } });
  const strategy = strategyFor("scopus");
  assert.equal(strategy.request_parameters.view, "COMPLETE");
  const entitled = new ScopusProvider(session, new Credentials({ scopus_api_key: "entitled-key" }));
  const page = await entitled.fetchPage(strategy, null, 10);
  assert.deepEqual(page.records[0].authors, ["First A.", "Second B."]);
  assert.equal(page.records[0].pmid, "4242");
  assert.deepEqual(views, ["COMPLETE"]);
  views.length = 0;
  const basic = new ScopusProvider(session, new Credentials({ scopus_api_key: "basic-key" }));
  await basic.fetchPage(strategy, null, 10);
  await basic.fetchPage(strategy, 1, 10);
  assert.deepEqual(views, ["COMPLETE", "STANDARD", "STANDARD"]);
});

test("test_provider_normalization_python_comparisons", () => {
  const providers = [
    ["OpenAlexProvider", OpenAlexProvider, [{}, { id: "https://openalex.org/W1", display_name: "Title", publication_date: "2026-02-03", publication_year: 2026, primary_location: { source: { display_name: "Journal" }, landing_page_url: "https://example.org" }, ids: { doi: "https://doi.org/10.1/ABC", pmid: "https://pubmed.ncbi.nlm.nih.gov/123/", pmcid: "42" }, type: "article", language: "en", cited_by_count: 12, authorships: [{ author: { display_name: "A Author" } }, { author: {} }], abstract_inverted_index: { text: [1], Abstract: [0] } }]],
    ["SemanticScholarProvider", SemanticScholarProvider, [{}, { paperId: "S1", title: "S2", authors: [{ name: "Author" }, null, {}], journal: { name: "Venue" }, year: 2020, publicationTypes: ["Review"], citationCount: "9", externalIds: { DOI: "DOI:10.1/ABC", PubMed: 123, PubMedCentral: "PMC42" } }]],
    ["ScopusProvider", ScopusProvider, [{}, { "dc:identifier": "SCOPUS_ID:9", "dc:title": "Scopus", "dc:creator": "Creator", "prism:coverDate": "2025-12-01", "prism:doi": "10.1/ABC", "citedby-count": "7", subtypeDescription: "Article", link: [{ "@ref": "scopus", "@href": "https://example.org" }], "pubmed-id": 123 }, { eid: "eid1", "prism:coverDate": null }]],
  ] as const;
  for (const [name, provider, records] of providers) for (const item of records) assert.deepEqual({ value: provider.record(item) }, pyCall([pyExpression(`__import__('med_lit_mcp.medsearch.providers', fromlist=[${repr(name)}]).${name}._record(${repr(item)})`)])[0]);
});
test("test_scopus_stops_at_the_api_ceiling", async () => {
  let called = false;
  const session = new HttpSession({ transport: () => { called = true; return response({}); } });
  const page = await new ScopusProvider(session, new Credentials({ scopus_api_key: "key" })).fetchPage(strategyFor("scopus"), 5000, 100);
  assert.deepEqual([page.records, page.next_cursor, page.total], [[], null, null]);
  assert.equal(called, false);
});
test("test_provider_invalid_counts_and_xml", async () => {
  const credentials = new Credentials({ ncbi_email: "person@example.org", scopus_api_key: "key" });
  const invalid = new HttpSession({ intervals: { ncbi: 0, openalex: 0, "semantic-scholar": 0, scopus: 0 }, transport: () => response({ esearchresult: { count: "bad" }, meta: { count: "bad" }, total: "bad", "search-results": { "opensearch:totalResults": "bad" } }) });
  for (const provider of [new NCBIProvider(invalid, credentials, { database: "pubmed" }), new OpenAlexProvider(invalid, credentials), new SemanticScholarProvider(invalid, credentials), new ScopusProvider(invalid, credentials)]) await assert.rejects(provider.count(strategyFor(provider.source)), SourceError);
  const xmlSession = new HttpSession({ intervals: { ncbi: 0 }, transport: request => new URL(request.url).pathname.endsWith("esearch.fcgi") ? response({ esearchresult: { count: "1", idlist: ["123"] } }) : new Response("<broken>") });
  await assert.rejects(new NCBIProvider(xmlSession, credentials, { database: "pubmed" }).fetchPage(strategyFor("pubmed"), null, 10), new SourceError("pubmed returned invalid XML"));
});
