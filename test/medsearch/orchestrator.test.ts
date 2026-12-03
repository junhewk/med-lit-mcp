import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { RunStore, confirmationToken } from "../../src/medsearch/artifacts.ts";
import { Credentials } from "../../src/medsearch/config.ts";
import { HttpSession } from "../../src/medsearch/http.ts";
import { Question, SourceStrategy } from "../../src/medsearch/models.ts";
import { executeSearch, hooks, preflight } from "../../src/medsearch/orchestrator.ts";
import { Cursor, Page } from "../../src/medsearch/providers.ts";
import { compileStrategy } from "../../src/medsearch/query.ts";
import { useSearchCase } from "./helpers.ts";

const c = useSearchCase();
function question(): Question {
  return Question.fromDict({ schema_version: "1", framework: "PCC", question: "LLMs in medical education", components: { population: { text: "medical students" }, concept: { text: "large language models", synonyms: ["LLM"] } } });
}
function article(source: string, sourceId: string, rank: number): Record<string, any> {
  return { source, source_id: sourceId, source_rank: rank, title: `Large language models in medical students ${sourceId}`, abstract: "LLM education", authors: [], journal: null, publication_date: "2025-01-01", year: "2025", doi: `10.1/${sourceId}`, pmid: null, pmcid: null, citation_count: 0, url: null, publication_types: [], mesh_terms: [], language: null };
}
class FakeProvider {
  page_size = 1;
  constructor(public source: string, public fail = false) {}
  async count(_strategy: SourceStrategy): Promise<number> { if (this.fail) throw new Error("not available"); return 2; }
  async fetchPage(_strategy: SourceStrategy, cursor: Cursor, _pageSize: number): Promise<Page> {
    const position = Number(cursor || 0);
    if (position >= 2) return new Page([], null, 2);
    return new Page([article(this.source, `${this.source}-${position + 1}`, position + 1)], position + 1 < 2 ? position + 1 : null, 2);
  }
}
function availablePreflight(source = "pubmed", count = 2): Record<string, any> {
  return { ready: true, sources: { [source]: { status: "available", count, error: null } } };
}
function filteredQuestion(): Question {
  return Question.fromDict({ schema_version: "2", framework: "PCC", question: "LLMs in medical education", components: { population: { groups: [{ label: "p", text: "medical students" }] }, concept: { groups: [{ label: "c", text: "large language models" }] } }, filters: { languages: ["english"] } });
}
class LanguageProvider extends FakeProvider {
  constructor(source: string, public language: string) { super(source); }
  override async fetchPage(strategy: SourceStrategy, cursor: Cursor, pageSize: number): Promise<Page> {
    const page = await super.fetchPage(strategy, cursor, pageSize);
    for (const item of page.records) item.language = this.language;
    return page;
  }
}

test("test_quick_mode_records_omitted_source", async () => {
  const strategy = compileStrategy(question(), { mode: "quick", limitPerSource: 2, sources: ["pubmed", "openalex"] });
  hooks.providerFor = source => new FakeProvider(source, source === "openalex");
  const credentials = new Credentials();
  const session = new HttpSession({ intervals: { ncbi: 0 } });
  const checked = await preflight(strategy, session, credentials);
  assert.equal(checked.ready, false);
  const store = new RunStore(path.join(c.root, "run"));
  const summary = await executeSearch(strategy, store, session, credentials, checked);
  assert.equal(summary.records_before_deduplication, 2);
  assert.ok(Object.hasOwn(summary.source_failures, "openalex"));
  const manifest = store.readJson("manifest.json");
  assert.equal(manifest.status, "complete");
  assert.equal(manifest.sources.pubmed.truncated, false);
});
test("test_resume_uses_checkpoint", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: 2, sources: ["pubmed"] });
  hooks.providerFor = source => new FakeProvider(source);
  const credentials = new Credentials();
  const store = new RunStore(path.join(c.root, "run"));
  const manifest = store.initialize(strategy.question, strategy, credentials);
  store.appendSource("pubmed", [article("pubmed", "pubmed-1", 1)]);
  Object.assign(manifest.sources.pubmed, { status: "running", cursor: 1, retrieved: 1, retained: 1, reported_total: 2 });
  store.writeManifest(manifest);
  const summary = await executeSearch(strategy, store, new HttpSession({ intervals: { ncbi: 0 } }), credentials, availablePreflight());
  assert.equal(summary.records_before_deduplication, 2);
  assert.deepEqual(store.readSource("pubmed").map(item => item.source_rank), [1, 2]);
  assert.equal(store.readJson("manifest.json").sources.pubmed.truncated, false);
});
test("test_bounded_search_records_provider_truncation", async () => {
  const strategy = compileStrategy(question(), { mode: "quick", limitPerSource: 1, sources: ["pubmed"] });
  hooks.providerFor = source => new FakeProvider(source);
  const store = new RunStore(path.join(c.root, "bounded"));
  await executeSearch(strategy, store, new HttpSession(), new Credentials(), availablePreflight());
  assert.equal(store.readJson("manifest.json").sources.pubmed.truncated, true);
});
test("test_full_retrieval_confirmation_token_is_stable", () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: "all", sources: ["pubmed"] });
  assert.equal(confirmationToken(strategy, { pubmed: 42 }), confirmationToken(strategy, { pubmed: 42 }));
  assert.notEqual(confirmationToken(strategy, { pubmed: 42 }), confirmationToken(strategy, { pubmed: 43 }));
});
test("test_pubmed_language_records_survive_a_language_filter", async () => {
  const strategy = compileStrategy(filteredQuestion(), { mode: "quick", limitPerSource: 2, sources: ["pubmed"] });
  hooks.providerFor = source => new LanguageProvider(source, "eng");
  const store = new RunStore(path.join(c.root, "run"));
  const summary = await executeSearch(strategy, store, new HttpSession(), new Credentials(), availablePreflight());
  assert.equal(summary.records_by_source.pubmed, 2);
  assert.equal(summary.records_filtered_by_source.pubmed, 0);
});
test("test_filtered_out_records_are_counted", async () => {
  const strategy = compileStrategy(filteredQuestion(), { mode: "quick", limitPerSource: 2, sources: ["pubmed"] });
  hooks.providerFor = source => new LanguageProvider(source, "ger");
  const store = new RunStore(path.join(c.root, "run"));
  const summary = await executeSearch(strategy, store, new HttpSession(), new Credentials(), availablePreflight());
  assert.equal(summary.records_by_source.pubmed, 0);
  assert.equal(summary.records_filtered_by_source.pubmed, 2);
  assert.equal(store.readJson("manifest.json").sources.pubmed.filtered_out, 2);
});
test("test_ranking_is_anchored_to_the_strategy_not_the_wall_clock", async () => {
  const strategy = compileStrategy(question(), { mode: "quick", limitPerSource: 2, sources: ["pubmed"] });
  strategy.created_at = "2024-03-05T12:00:00+00:00";
  hooks.providerFor = source => new FakeProvider(source);
  const store = new RunStore(path.join(c.root, "run"));
  const session = new HttpSession();
  const summary = await executeSearch(strategy, store, session, new Credentials(), availablePreflight());
  const first = fs.readFileSync(path.join(store.path, "ranked-results.jsonl"), "utf8");
  await executeSearch(strategy, store, session, new Credentials(), availablePreflight());
  assert.equal(summary.ranked_as_of, "2024-03-05");
  assert.ok(first.trim().split("\n").every(line => JSON.parse(line).ranking.ranked_as_of === "2024-03-05"));
  assert.equal(first, fs.readFileSync(path.join(store.path, "ranked-results.jsonl"), "utf8"));
});
test("test_resume_discards_records_written_past_the_checkpoint", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: 2, sources: ["pubmed"] });
  hooks.providerFor = source => new FakeProvider(source);
  const store = new RunStore(path.join(c.root, "run"));
  const manifest = store.initialize(strategy.question, strategy, new Credentials());
  store.appendSource("pubmed", [article("pubmed", "pubmed-1", 1)]);
  Object.assign(manifest.sources.pubmed, { status: "running", cursor: null, retrieved: 0, retained: 0, reported_total: 2 });
  store.writeManifest(manifest);
  const summary = await executeSearch(strategy, store, new HttpSession(), new Credentials(), availablePreflight());
  assert.deepEqual(store.readSource("pubmed").map(item => item.source_id), ["pubmed-1", "pubmed-2"]);
  assert.equal(summary.records_by_source.pubmed, 2);
});

test("test_resume_repeated_cursor_and_errors_are_recorded", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: "all", sources: ["pubmed"] });
  const provider = new FakeProvider("pubmed");
  provider.fetchPage = async () => new Page([article("pubmed", "1", 1)], "same", 10);
  hooks.providerFor = () => provider;
  const store = new RunStore(path.join(c.root, "run"));
  const manifest = store.initialize(strategy.question, strategy, new Credentials());
  manifest.sources.pubmed.cursor = "same";
  store.writeManifest(manifest);
  const summary = await executeSearch(strategy, store, new HttpSession(), new Credentials(), availablePreflight());
  assert.equal(summary.source_failures.pubmed, "pubmed returned a repeated pagination cursor");
  assert.equal(store.readJson("manifest.json").status, "failed");
});
test("test_preflight_all_results_and_errors_redact_credentials", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: "all", sources: ["pubmed"] });
  hooks.providerFor = source => new FakeProvider(source);
  const credentials = new Credentials({ ncbi_api_key: "secret-long-key" });
  const checked = await preflight(strategy, new HttpSession(), credentials);
  assert.equal(checked.confirmation_token, confirmationToken(strategy, { pubmed: 2 }));
  assert.equal(checked.expected_total, 2);
  assert.equal(checked.confirmation_required, true);
  const provider = new FakeProvider("pubmed");
  provider.count = async () => { throw new Error("echo secret-long-key"); };
  hooks.providerFor = () => provider;
  const unavailable = await preflight(strategy, new HttpSession(), credentials);
  assert.equal(unavailable.sources.pubmed.error, "echo [redacted]");
});
