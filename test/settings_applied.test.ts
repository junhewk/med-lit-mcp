/** tests/test_settings.py: SettingsAppliedTests */
import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";
import * as fetch from "../src/fetch.ts";
import { runDir } from "../src/projects.ts";
import { loadManifest } from "../src/runs.ts";
import * as search from "../src/search.ts";
import * as settings from "../src/settings.ts";
import { RUN_FILE, atomicJson, database, readJson } from "../src/store.ts";
import * as wiki from "../src/wiki.ts";
import { QUESTION, addText, makeRun, patch, record, useCase } from "./helpers.ts";
import { FakeProcess, writeResults } from "./search-fakes.ts";

const c = useCase();

const LONG = Array.from({ length: 10 }, () => "word ".repeat(2400)).join("\n\n");

function change(changes: Record<string, unknown>): void {
  settings.writeSettings(c.project.root, settings.applyChanges(settings.loadSettings(c.project.root), changes));
}

const setMaxPages = (value: number) => change({ "wiki.max_pages": value });

describe("SettingsAppliedTests", () => {
  test("test_search_uses_the_project_years_filters_and_limit", async () => {
    change({ "search.years": "2015-", "search.per_source": 7, "search.languages": ["english"] });
    const checked = await search.validateQuestion(QUESTION, null, c.project);
    assert.deepEqual(checked.normalized_question.filters, { from_date: "2015-01-01", languages: ["english"], exclude_preprints: true });
    assert.equal(checked.settings.per_source, 7);
    assert.ok(!checked.warnings.some((w: string) => w.includes("three-year default")));
    const dated = { ...QUESTION, filters: { from_date: "2022-06-01" } };
    assert.equal((await search.validateQuestion(dated, null, c.project)).normalized_question.filters.from_date, "2022-06-01");
    const calls: string[][] = [];
    patch(c, search.hooks, "spawn", (argv: string[], options: any) => { calls.push(argv); return new FakeProcess(argv, options); });
    await search.startSearch(c.project, QUESTION, ["pubmed"], { waitSeconds: 0 });
    const argv = calls[calls.length - 1];
    assert.equal(argv[argv.indexOf("--limit-per-source") + 1], "7");
  });

  test("test_preprints_are_skipped_at_import_unless_allowed", async () => {
    const records = [record(1), record(2, { journal: "medRxiv", title: "A preprint" }), record(3, { publication_types: ["preprint"] })];
    const launch = (argv: string[], options: any) => {
      writeResults(argv[argv.indexOf("--output") + 1], records);
      return new FakeProcess(argv, options, { write: false });
    };
    patch(c, search.hooks, "spawn", launch);
    const result = await search.startSearch(c.project, QUESTION, ["pubmed"], { waitSeconds: 0 });
    const manifest = readJson(path.join(runDir(result.run_id), RUN_FILE));
    assert.deepEqual([result.candidates, manifest.skipped_preprints.length], [1, 2]);
    change({ "search.preprint_allow": true });
    const allowed = await search.startSearch(c.project, QUESTION, ["pubmed"], { waitSeconds: 0 });
    // The preprints are new to the project; record 1 was found by the first search.
    assert.deepEqual([allowed.candidates, allowed.already_known], [2, 1]);
    const question = readJson(path.join(runDir(allowed.run_id), "question.json"));
    assert.ok(!("exclude_preprints" in question.filters));
  });

  test("test_fetch_follows_ranking_and_skips_beyond_the_limit", async () => {
    const runId = makeRun(c, [1, 2, 3, 4].map(n => record(n)));
    const dir = runDir(runId);
    const manifest = readJson(path.join(dir, RUN_FILE));
    const uids = Object.keys(manifest.articles).sort();
    [4, 1, 3, 2].forEach((rank, i) => { manifest.articles[uids[i]].rank = rank; });
    atomicJson(path.join(dir, RUN_FILE), manifest);
    change({ "fetch.limit": 2, "fetch.mode": "abstract_only" });
    // Python wrapped fetch_content to see abstract_only=True on every call. Each record has a DOI and
    // no PMCID, so any call without abstract_only would ask Unpaywall: it must never be asked.
    const asked: string[] = [];
    patch(c, fetch.hooks, "unpaywallLocations", async (doi: string) => { asked.push(doi); return []; });
    const result = await fetch.fetchBatch(runId, null, { maxItems: 10 });
    assert.deepEqual(result.processed.map((p: any) => p.uid), ["pubmed:2", "pubmed:4"]); // ranks 1 and 2
    assert.deepEqual([...result.skipped_over_limit].sort(), ["pubmed:1", "pubmed:3"]);
    assert.deepEqual(asked, []);
    assert.deepEqual([result.remaining, result.fetch.skipped], [0, 2]);
  });

  test("test_fetch_takes_the_researchers_inclusions_first_and_a_raised_limit_fetches_the_rest", async () => {
    const runId = makeRun(c, [1, 2, 3].map(n => record(n)));
    const dir = runDir(runId);
    const manifest = readJson(path.join(dir, RUN_FILE));
    [1, 2, 3].forEach(rank => { manifest.articles[`pubmed:${rank}`].rank = rank; });
    manifest.articles["pubmed:3"].screening.method = "manual"; // the researcher included the lowest-ranked
    atomicJson(path.join(dir, RUN_FILE), manifest);
    change({ "fetch.limit": 1, "fetch.mode": "abstract_only" });
    patch(c, fetch.hooks, "unpaywallLocations", async () => []);
    const uidsOf = (result: any) => result.processed.map((p: any) => p.uid);
    let result = await fetch.fetchBatch(runId, null, { maxItems: 10 });
    assert.deepEqual([uidsOf(result), result.skipped_over_limit], [["pubmed:3"], ["pubmed:1", "pubmed:2"]]);
    change({ "fetch.limit": 2 });
    result = await fetch.fetchBatch(runId, null, { maxItems: 10 });
    assert.deepEqual([uidsOf(result), result.skipped_over_limit, result.fetch.skipped], [["pubmed:1"], [], 1]);
    change({ "fetch.limit": null });
    result = await fetch.fetchBatch(runId, null, { maxItems: 10 });
    assert.deepEqual([uidsOf(result), result.fetch.skipped], [["pubmed:2"], 0]);
    assert.ok(!("error" in loadManifest(runId).articles["pubmed:2"]));
  });

  test("test_wiki_reads_the_default_page_count", async () => {
    const runId = makeRun(c);
    await addText(c, runId, "pubmed:123", LONG);
    const header = (await wiki.nextArticle(runId)).header;
    assert.equal(header.page_count, 3); // wiki.max_pages default
    const plan = wiki.workPlan(runId);
    assert.ok(plan.how.includes("at most 5 tasks"));
  });

  test("test_the_page_allowance_follows_the_setting_on_every_route", async () => {
    const runId = makeRun(c);
    const digest = await addText(c, runId, "pubmed:123", LONG);
    setMaxPages(1);
    assert.ok(wiki.workPlan(runId).tasks[0].includes("1 page(s) left"));
    assert.equal((await wiki.nextArticle(runId)).header.page_count, 1);
    // A per-call override cannot raise the allowance above the project setting...
    assert.equal((await wiki.nextArticle(runId, 5)).header.page_count, 1);
    // ...and the page beyond it can be neither read nor recorded.
    assert.throws(() => wiki.getPage(runId, "pubmed:123", 1), /outside this article's extraction allowance.*project_settings/s);
    await assert.rejects(wiki.recordExtraction(runId, "pubmed:123", digest, 1, [], []), /outside this article's extraction allowance/);
    assert.equal(wiki.getPage(runId, "pubmed:123", 0).header.page, 0);
    // The researcher's route: raise the setting; an explicit request may then extend the article.
    setMaxPages(2);
    assert.equal((await wiki.nextArticle(runId, 2)).header.page_count, 2);
    assert.ok(wiki.workPlan(runId).tasks[0].includes("2 page(s) left"));
    assert.equal(wiki.getPage(runId, "pubmed:123", 1).header.page, 1);
  });

  test("test_an_explicit_lower_limit_persists", async () => {
    const runId = makeRun(c);
    await addText(c, runId, "pubmed:123", LONG);
    assert.equal((await wiki.nextArticle(runId, 1)).header.page_count, 1);
    assert.equal((await wiki.nextArticle(runId)).header.page_count, 1);
    assert.throws(() => wiki.getPage(runId, "pubmed:123", 2), /allowance/);
  });

  test("test_pages_recorded_beyond_a_later_allowance_are_kept_and_the_article_completes", async () => {
    const runId = makeRun(c);
    const digest = await addText(c, runId, "pubmed:123", LONG);
    setMaxPages(4);
    for (let page = 0; page < 4; page++) {
      await wiki.nextArticle(runId);
      await wiki.recordExtraction(runId, "pubmed:123", digest, page, [], []);
    }
    setMaxPages(2);
    assert.equal((await wiki.nextArticle(runId, null, "pubmed:123")).done, true);
    const kept = database(c.project.db, conn => conn.execute("SELECT COUNT(*) FROM kg_extraction_pages WHERE article_uid='pubmed:123'").scalar());
    assert.equal(kept, 4);
  });

  test("test_an_article_whose_lowered_allowance_is_recorded_is_complete", async () => {
    // A worker recorded page 0 of two, then asked for one page: the article must not stay pending.
    const runId = makeRun(c);
    const digest = await addText(c, runId, "pubmed:123", LONG);
    setMaxPages(2);
    await wiki.nextArticle(runId, null, "pubmed:123");
    await wiki.recordExtraction(runId, "pubmed:123", digest, 0, [], []);
    assert.ok(wiki.workPlan(runId).tasks[0].includes("1 page(s) left"));
    assert.equal((await wiki.nextArticle(runId, 1, "pubmed:123")).done, true);
    assert.notEqual(wiki.workPlan(runId).step, "extract");
    assert.equal(loadManifest(runId).articles["pubmed:123"].wiki, "no_entities");
  });
});

