/** tests/test_search.py */
import { htmlUnescape } from "../src/compat/html.ts";
import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ValueError } from "../src/compat/py.ts";
import { SourceError } from "../src/medsearch/http.ts";
import { runDir } from "../src/projects.ts";
import * as search from "../src/search.ts";
import { RUN_FILE, atomicJson, readJson, saveRun } from "../src/store.ts";
import { type Case, QUESTION, RECORD, makeRun, patch, record, useCase } from "./helpers.ts";
import { type PyCase, pyCall } from "./oracle.ts";
import { FakeProcess, option, writeResults, writeStderr } from "./search-fakes.ts";

// useCase clears MED_LIT_* variables before each test, the oracle's too: keep it for pyCall.
const ORACLE_PYTHON = process.env.MED_LIT_ORACLE_PYTHON;
const c = useCase();

function py(cases: PyCase[]) {
  if (ORACLE_PYTHON) process.env.MED_LIT_ORACLE_PYTHON = ORACLE_PYTHON;
  try {
    return pyCall(cases);
  } finally {
    delete process.env.MED_LIT_ORACLE_PYTHON;
  }
}

/** patch.dict(os.environ, values) for the duration of body. */
async function withEnv<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type Launch = (argv: string[], options: SpawnOptions) => FakeProcess;

/** patch.object(search.subprocess, "Popen", side_effect=launch): the calls are kept, as mock.call_args. */
function popen(c: Case, launch: Launch = (argv, options) => new FakeProcess(argv, options)): [string[], SpawnOptions][] {
  const calls: [string[], SpawnOptions][] = [];
  patch(c, search.hooks, "spawn", (argv: string[], options: SpawnOptions) => {
    calls.push([argv, options]);
    return launch(argv, options);
  });
  return calls;
}

const last = <T>(calls: T[]): T => calls[calls.length - 1];

// SearchTests

test("test_normalizes_model_drafted_component_list", () => {
  const drafted = {
    framework: "pcc",
    question: "How are LLMs used in shared decision making?",
    components: [
      { id: "population", groups: [{ text: "patients" }] },
      { id: "concept", groups: [{ text: "LLM" }, { label: "LLM", text: "language models" }] },
    ],
  };
  const question = search.normalizeQuestion(drafted);
  assert.deepEqual([question.schema_version, question.framework], ["2", "PCC"]);
  const labels = question.components.concept.groups.map((group: any) => group.label);
  assert.deepEqual(labels, ["LLM", "LLM 2"]);
  assert.throws(() => search.normalizeQuestion({ ...drafted, components: drafted.components.slice(0, 1) }),
    (e: unknown) => e instanceof ValueError && /components\.concept is required for PCC/.test(String((e as Error).message)));
});

test("test_validate_question_uses_search_package_and_warns_without_email", async () => {
  const warnings = async (...args: any[]): Promise<string> => (await (search.validateQuestion as any)(...args)).warnings.join("\n");

  const result = await search.validateQuestion(QUESTION);
  assert.deepEqual(result.sources, ["pubmed", "pmc", "openalex"]);
  const draft = search.loadDraft(result.question_id);
  assert.deepEqual([draft.question, draft.sources], [result.normalized_question, result.sources]);
  assert.throws(() => search.loadDraft("f".repeat(32)), (e: unknown) => e instanceof ValueError && /Unknown question_id/.test((e as Error).message));
  assert.ok(result.warnings[0].includes("three-year default"));
  assert.ok((await warnings(QUESTION)).includes("skipped by default"));
  const dated = { ...QUESTION, filters: { from_date: "2015-01-01" } };
  const keyed = await withEnv({ S2_API_KEY: "key" }, () => search.validateQuestion(dated));
  assert.equal(keyed.sources[keyed.sources.length - 1], "semantic-scholar");
  assert.deepEqual(keyed.warnings.filter((w: string) => w.includes("semantic-scholar") || w.includes("from_date")), []);
  assert.ok((await warnings(QUESTION, ["semantic-scholar"])).includes("429"));
  assert.ok((await warnings(QUESTION, ["scopus"])).includes("SCOPUS_API_KEY"));
  await withEnv({ SCOPUS_API_KEY: "key" }, async () => {
    const sources = (await search.validateQuestion(QUESTION)).sources;
    assert.equal(sources[sources.length - 1], "scopus");
  });
  await withEnv({ NCBI_EMAIL: "" }, async () => assert.ok((await warnings(QUESTION)).includes("NCBI_EMAIL")));
  await assert.rejects(search.validateQuestion(QUESTION, ["pubmed", "europepmc"]),
    (e: unknown) => e instanceof ValueError && /europepmc runs on its own/.test((e as Error).message));
  assert.deepEqual(search.normalizeSources(["semantic_scholar"]), ["semantic-scholar"]);
  const bad = { ...QUESTION, filters: { from_date: "2026-01-01", to_date: "2020-01-01" } };
  await assert.rejects(search.validateQuestion(bad), (e: unknown) => e instanceof ValueError && /Question rejected/.test((e as Error).message));
});

test("test_validate_question_rejects_sentences_and_repairs_misplaced_ages", async () => {
  const withPopulation = (...groups: Record<string, any>[]) => ({
    ...QUESTION, components: { ...QUESTION.components, population: { groups } },
  });

  const sentence = withPopulation({ text: "medical or health-professions students and trainees" });
  await assert.rejects(search.validateQuestion(sentence),
    (e: unknown) => e instanceof ValueError && /Sentence-like: population\/.*medical or health-professions/.test((e as Error).message));
  const mixed = await search.validateQuestion(withPopulation(
    { text: "type 2 diabetes", synonyms: ["T2DM"], candidate_mesh: ["Diabetes Mellitus, Type 2", "Adult"] },
  ));
  const groups = mixed.normalized_question.components.population.groups;
  assert.deepEqual(groups.map((g: any) => g.text), ["type 2 diabetes", "adults"]);
  assert.deepEqual([groups[0].candidate_mesh, groups[1].candidate_mesh], [["Diabetes Mellitus, Type 2"], ["Adult"]]);
  const warnings = mixed.warnings.join("\n");
  assert.ok(warnings.includes("Repaired population/"));
  assert.ok(warnings.includes("population/age is an age group"));
  assert.deepEqual(search.loadDraft(mixed.question_id).question, mixed.normalized_question);
  assert.ok((await search.validateQuestion(QUESTION)).warnings.join("\n").includes("patients appears in nearly every clinical study"));
});

test("test_validate_question_corrects_and_removes_mesh_headings", async () => {
  const drafted = {
    ...QUESTION, components: { ...QUESTION.components, concept: { groups: [
      { text: "history-taking", candidate_mesh: ["History Taking", "Standardized Patients"] },
    ] } },
  };
  const headings = { "History Taking": "Medical History Taking", "Standardized Patients": null };
  patch(c, search.hooks, "resolveMesh", async () => headings);
  const result = await search.validateQuestion(drafted);
  const concept = result.normalized_question.components.concept.groups[0];
  assert.deepEqual(concept.candidate_mesh, ["Medical History Taking"]);
  const warnings = result.warnings.join("\n");
  assert.ok(warnings.includes("'History Taking' is 'Medical History Taking' and was corrected"));
  assert.ok(warnings.includes("'Standardized Patients' is not a MeSH heading and was removed"));
  patch(c, search.hooks, "resolveMesh", async () => { throw new SourceError("NCBI returned 503"); });
  const offline = await search.validateQuestion(drafted);
  assert.deepEqual(offline.normalized_question.components.concept.groups[0].candidate_mesh, ["History Taking", "Standardized Patients"]);
  assert.ok(offline.warnings.join("\n").includes("could not be checked now (NCBI returned 503)"));
});

test("test_background_search_imports_deduplicated_results", async () => {
  const calls = popen(c);
  const result = await search.startSearch(c.project, QUESTION, ["pubmed"], { limitPerSource: 5, waitSeconds: 0 });
  const [argv, options] = last(calls);
  const command = search.searchCommand();
  assert.deepEqual(argv.slice(0, command.length + 1), [...command, "run"]);
  assert.equal(command[command.length - 1], "medsearch");
  assert.deepEqual(argv.slice(-2), ["--sources", "pubmed"]);
  const stdio = options.stdio as unknown[];
  assert.equal(stdio[0], "ignore");
  assert.equal(typeof stdio[1], "number"); // a log file, never the MCP pipe
  assert.equal(options.detached, true);
  assert.deepEqual([result.search_status, result.candidates], ["complete", 1]);
  assert.deepEqual(result.source_failures, { openalex: "unavailable" });
  const manifest = readJson(path.join(runDir(result.run_id), RUN_FILE));
  assert.equal(manifest.schema_version, 1);
  assert.equal(result.project, "Test review");
  assert.ok(!("search_pid" in manifest));
});

test("test_running_search_is_resumed_until_complete", async () => {
  const holder: { process?: FakeProcess } = {};
  popen(c, (argv, options) => {
    holder.process = new FakeProcess(argv, options, { finish: false, write: false });
    return holder.process;
  });
  const result = await search.startSearch(c.project, QUESTION, null, { waitSeconds: 0 });
  assert.equal(result.search_status, "running");
  assert.ok(result.note.includes("resume_search"));
  writeResults(path.join(runDir(result.run_id), "search"), [record(1), record(2)]);
  holder.process!.exitCode = 0;
  const resumed = await search.resumeSearch(result.run_id, 0);
  assert.deepEqual([resumed.search_status, resumed.candidates], ["complete", 2]);
});

test("test_dead_search_fails_with_stderr_and_retries_from_checkpoint", async () => {
  popen(c, (argv, options) => {
    writeStderr(options, "Resolving\nerror: components must be an object\n");
    const process = new FakeProcess(argv, options, { write: false });
    process.exitCode = 2;
    return process;
  });
  const result = await search.startSearch(c.project, QUESTION, null, { waitSeconds: 0 });
  assert.equal(result.search_status, "failed");
  assert.equal(result.search_error, "search process exited with status 2: error: components must be an object");
  const dir = runDir(result.run_id);
  writeResults(path.join(dir, "search"));
  const calls = popen(c, (argv, options) => new FakeProcess(argv, options, { write: false }));
  const resumed = await search.resumeSearch(result.run_id, 0);
  assert.deepEqual(last(calls)[0].slice(-2), ["search", path.join(dir, "search")]);
  assert.equal(resumed.search_status, "complete");
});

test("test_failed_sources_are_retried_and_merged_into_the_run", async () => {
  popen(c, (argv, options) => {
    const output = option(argv, "--output");
    writeResults(output, [record(1)]);
    const summary = readJson(path.join(output, "summary.json"));
    Object.assign(summary, {
      source_failures: { pmc: "HTTP 500", "semantic-scholar": "HTTP 429" },
      records_by_source: { pubmed: 1, pmc: 0, openalex: 0 },
    });
    atomicJson(path.join(output, "summary.json"), summary);
    return new FakeProcess(argv, options, { write: false });
  });
  const result = await search.startSearch(c.project, QUESTION, ["pubmed", "pmc", "openalex", "semantic-scholar"], { waitSeconds: 0 });
  assert.ok(result.note.includes("retry_failed_sources=true"));
  const runId = result.run_id;
  assert.equal((await search.resumeSearch(runId, 0)).candidates, 1); // no retry unless asked

  popen(c, (argv, options) => {
    writeStderr(options, "error: still down\n");
    const process = new FakeProcess(argv, options, { write: false });
    process.exitCode = 1;
    return process;
  });
  const failed = await search.resumeSearch(runId, 0, { retryFailedSources: true });
  assert.equal(failed.search_status, "complete"); // earlier results stay usable
  assert.ok(failed.last_retry.error.includes("still down"));

  const calls = popen(c, (argv, options) => {
    const output = option(argv, "--output");
    writeResults(output, [record(1), record(2, { pmcid: "PMC2" })]);
    atomicJson(path.join(output, "summary.json"), { source_failures: { "semantic-scholar": "HTTP 429" }, records_by_source: { pmc: 2 } });
    return new FakeProcess(argv, options, { write: false });
  });
  const retried = await search.resumeSearch(runId, 0, { retryFailedSources: true });
  const [argv] = last(calls);
  assert.equal(option(argv, "--sources"), "pmc,semantic-scholar");
  assert.ok(option(argv, "--output").endsWith("search-retry-2"));
  assert.deepEqual([retried.candidates, retried.last_retry.new_articles], [2, 1]);
  assert.deepEqual(retried.source_failures, { "semantic-scholar": "HTTP 429" });
  assert.deepEqual(retried.records_by_source, { pubmed: 1, pmc: 2, openalex: 0 });
});

test("test_search_process_lost_after_restart_is_detected_by_pid", async () => {
  const runId = makeRun(c, null, { include: false });
  const dir = runDir(runId);
  const manifest = readJson(path.join(dir, RUN_FILE));
  Object.assign(manifest, { search_status: "running", search_pid: 2 ** 22 + 12345, search_started_at: manifest.created_at });
  saveRun(dir, manifest);
  patch(c, search.hooks, "processAlive", () => false); // os.kill raises ProcessLookupError
  popen(c);
  const result = await search.resumeSearch(runId, 0);
  assert.equal(result.search_status, "complete");
});

/** Waits for a started search to stop, as poll would see it. */
async function stopped(thread: search.SearchProcess): Promise<number | null> {
  for (let waited = 0; thread.exitCode === null && waited < 60_000; waited += 50) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return thread.exitCode;
}

test("test_search_engine_runs_in_a_worker_thread_with_its_output_in_the_run_logs", async (t) => {
  // Claude Desktop's built-in Node refuses to start its own executable: the engine runs in a thread.
  const dir = runDir(makeRun(c, null, { include: false }));
  const version = await search.startSearchThread([...search.searchCommand(), "--version"], { cwd: dir });
  assert.equal(version.pid, undefined);
  const code = await stopped(version);
  // Older Node 22 releases (22.13.0 and 22.20.0 here) do not apply the tests' TypeScript loader
  // in a worker thread. Node 22.18+ enables its own type stripping instead, which rejects the
  // sources' TypeScript syntax before any loader runs: 22.22.0 fails on the first parameter
  // property, exactly as main does on this machine. Only these two known environmental errors
  // skip; anything else must fail. The published bundle needs no loader; it runs in a thread on
  // 22.13.0, and Claude Desktop's built-in Node is 24.
  const stderr = fs.readFileSync(path.join(dir, "search.stderr.log"), "utf8");
  if (code !== 0 && (stderr.includes('Unknown file extension ".ts"')
    || stderr.includes("TypeScript parameter property is not supported in strip-only mode"))) {
    return t.skip("this Node does not apply --import loaders in worker threads; the bundle needs none");
  }
  assert.equal(code, 0);
  assert.match(fs.readFileSync(path.join(dir, "search.stdout.log"), "utf8"), /^med-lit-search \d/);
  const missing = path.join(dir, "missing.json");
  const failed = await search.startSearchThread(
    [...search.searchCommand(), "run", missing, "--output", path.join(dir, "search"), "--limit-per-source", "5"], { cwd: dir },
  );
  assert.equal(await stopped(failed), 2);
  assert.match(fs.readFileSync(path.join(dir, "search.stderr.log"), "utf8"), /error: \[Errno 2\] No such file or directory/);
});

test("test_a_search_thread_past_the_time_limit_is_stopped", async () => {
  const runId = makeRun(c, null, { include: false });
  const dir = runDir(runId);
  const manifest = readJson(path.join(dir, RUN_FILE));
  const started = new Date(Date.now() - (search.SEARCH_TIMEOUT + 60) * 1000).toISOString().replace("Z", "+00:00");
  Object.assign(manifest, { search_status: "running", search_pid: null, search_started_at: started });
  saveRun(dir, manifest);
  let stops = 0;
  search._ACTIVE.set(runId, { exitCode: null, stop: () => { stops += 1; } });
  await search.poll(dir, manifest);
  assert.equal(stops, 1);
  assert.equal(search._ACTIVE.has(runId), false);
  assert.equal(manifest.search_status, "failed");
  assert.match(manifest.search_error, /exceeded 30 minutes/);
});

test("test_europepmc_search_maps_record_and_provenance", async () => {
  const payload = {
    hitCount: 1,
    resultList: { result: [{
      id: "123", source: "MED", pmid: "123", pmcid: "PMC123", title: "Study",
      abstractText: "<p>Training &amp; evaluation.</p>",
    }] },
  };
  const requests: string[] = [];
  patch(c, search.hooks, "safeHttp", async (url: string) => {
    requests.push(url);
    return Buffer.from(JSON.stringify(payload));
  });
  const result = await search.startSearch(c.project, QUESTION, ["europepmc"], { limitPerSource: 3, waitSeconds: 0 });
  assert.equal(result.candidates, 1);
  const url = last(requests);
  assert.ok(url.includes("TITLE_ABS"));
  assert.ok(url.includes("NOT+SRC%3APPR")); // preprints are excluded by default
  assert.ok(url.includes("FIRST_PDATE%3A%5B")); // the three-year default applies here too
  const item = readJson(path.join(runDir(result.run_id), RUN_FILE)).articles["pmc:PMC123"];
  assert.equal(item.record.abstract, "Training & evaluation.");
});

test("test_legacy_runs_are_read_only", async () => {
  const runId = makeRun(c);
  const dir = runDir(runId);
  const manifest = readJson(path.join(dir, RUN_FILE));
  manifest.schema_version = 0;
  atomicJson(path.join(dir, RUN_FILE), manifest);
  await assert.rejects(search.resumeSearch(runId, 0), (e: unknown) => e instanceof ValueError && /read-only/.test((e as Error).message));
});

// KnownArticleTests

async function searchWith(records: Record<string, any>[], sources: string[] | null = null): Promise<Record<string, any>> {
  popen(c, (argv, options) => {
    writeResults(option(argv, "--output"), records);
    return new FakeProcess(argv, options, { write: false });
  });
  return search.startSearch(c.project, QUESTION, sources ?? ["pubmed", "openalex"], { waitSeconds: 0 });
}

test("test_a_later_search_imports_only_articles_new_to_the_project", async () => {
  const first = await searchWith([record(1), record(2, { pmcid: "PMC2" })]);
  assert.equal(first.candidates, 2);
  // The same article found again under other identifiers: by DOI, by PMCID, and by uid.
  const byDoi = { source: "openalex", source_id: "W1", doi: "https://doi.org/10.1/EXAMPLE.1", title: "Same" };
  const byPmcid = { source: "openalex", source_id: "W2", pmcid: "2", title: "Same" };
  const second = await searchWith([byDoi, byPmcid, record(1), record(3)]);
  assert.deepEqual([second.candidates, second.already_known], [1, 3]);
  const manifest = readJson(path.join(runDir(second.run_id), RUN_FILE));
  assert.deepEqual(Object.keys(manifest.articles), ["pubmed:3"]);
  assert.deepEqual(manifest.already_known["openalex:W1"], { run_id: first.run_id, uid: "pubmed:1" });
});

test("test_one_article_from_two_sources_in_one_search_is_imported_once", async () => {
  const twin = { source: "openalex", source_id: "W9", doi: "10.1/example.9", title: "Twin" };
  const result = await searchWith([record(9), twin]);
  assert.deepEqual([result.candidates, result.already_known], [1, 0]);
});

test("test_an_identical_long_abstract_marks_one_article", async () => {
  const abstract = "Introduction: medical students practised history taking with a virtual patient. ".repeat(5);
  const version = { source: "openalex", source_id: "W1", doi: "10.5281/zenodo.11", title: "Dataset", abstract };
  const concept = { ...version, source_id: "W2", doi: "10.5281/zenodo.12" };
  const first = await searchWith([version, concept]);
  assert.equal(first.candidates, 1); // two repository DOIs, one deposit
  // An index copy found later under a shorter title, with the abstract's spacing changed.
  const indexCopy = { source: "openalex", source_id: "W3", doi: "10.9/doaj.3", title: "Index copy",
    abstract: abstract.replaceAll(". ", ".  ").toUpperCase() };
  const boilerplate = { source: "openalex", source_id: "W4", doi: "10.9/other.4", title: "Other",
    abstract: "An abstract is not available for this content." };
  const second = await searchWith([indexCopy, boilerplate, { ...boilerplate, source_id: "W5", doi: "10.9/other.5" }]);
  assert.deepEqual([second.candidates, second.already_known], [2, 1]); // short abstracts never match
  const manifest = readJson(path.join(runDir(second.run_id), RUN_FILE));
  assert.equal(manifest.already_known["openalex:W3"].uid, "openalex:W1");
});

// IdentifierTests

test("test_records_without_doi_or_pmid_are_looked_up_or_skipped", async () => {
  const indexCopy = { source: "openalex", source_id: "W1", title: "The Impact of AI-Based Educational Interventions on Learning" };
  const journalCopy = { ...indexCopy, source_id: "W2", title: indexCopy.title + ": A Meta-Analysis" };
  const thesis = { source: "openalex", source_id: "W3", title: "A thesis nobody indexed" };
  let calls = 0;
  patch(c, search.hooks, "findIdentifiers", async (value: any) => {
    calls += 1;
    if (value.title.includes("Impact")) return [{ doi: "10.5195/ijms.4894" }, "Crossref title match"];
    return [null, "no DOI or PMID found in PubMed or Crossref"];
  });
  const first = await searchWith([indexCopy, journalCopy, thesis, record(7)]);
  assert.equal(calls, 3); // record 7 has a PMID
  const manifest = readJson(path.join(runDir(first.run_id), RUN_FILE));
  assert.deepEqual(Object.keys(manifest.articles).sort(), ["openalex:W1", "pubmed:7"]); // the two copies became one
  assert.equal(manifest.articles["openalex:W1"].record.identifier_lookup, "Crossref title match");
  assert.deepEqual(manifest.skipped_no_identifier.map((e: any) => e.uid), ["openalex:W3"]);
  assert.equal(first.skipped_no_identifier, 1);
});

test("test_skipped_articles_are_added_only_on_request", async () => {
  const thesis = { source: "openalex", source_id: "W3", title: "A thesis nobody indexed", abstract: "About chatbots." };
  const twin = { source: "openalex", source_id: "W4", title: record(7).title };
  const runId = (await searchWith([thesis, twin, record(7)])).run_id;
  let manifest = readJson(path.join(runDir(runId), RUN_FILE));
  assert.deepEqual(manifest.skipped_no_identifier.map((e: any) => e.uid).sort(), ["openalex:W3", "openalex:W4"]);
  const result = await search.addSkipped(runId, ["openalex:W3", "openalex:W4", "openalex:W9"]);
  assert.deepEqual(result.added, ["openalex:W3"]);
  assert.deepEqual(result.probable_duplicates, [{ uid: "openalex:W4", same_title_as: "pubmed:7" }]);
  assert.deepEqual(result.not_skipped, ["openalex:W9"]);
  manifest = readJson(path.join(runDir(runId), RUN_FILE));
  assert.ok(!("screening" in manifest.articles["openalex:W3"])); // waits for screening
  assert.deepEqual(manifest.skipped_no_identifier.map((e: any) => e.uid), ["openalex:W4"]);
});

test("test_title_matching_is_strict", () => {
  const title = "The Impact of AI-Based Educational Interventions on Academic Performance";
  assert.ok(search.titlesMatch(title, title.toUpperCase() + "."));
  assert.ok(search.titlesMatch(title, title + ": A Meta-Analysis"));
  assert.ok(!search.titlesMatch("Chatbots in education", "Chatbots in education: a review")); // too short for a prefix
  assert.ok(!search.titlesMatch(title, "Impact of Team-Based Learning on Medical Students Academic Performance"));
});

test("test_pubmed_and_crossref_lookups_read_their_answers", async () => {
  const title = "Effect of Large Language Model-Powered Virtual Standardized Patients on History-Taking";
  const answers = [
    Buffer.from(JSON.stringify({ esearchresult: { idlist: ["42"] } })),
    Buffer.from(JSON.stringify({ result: { 42: { title: title + ".", pubdate: "2026 Aug",
      articleids: [{ idtype: "doi", value: "10.2196/X" }] } } })),
  ];
  patch(c, search.hooks, "safeHttp", async () => answers.shift()!);
  patch(c, search.hooks, "ncbiPause", () => undefined);
  assert.deepEqual(await search.pubmedByTitle(title, "2026"), { pmid: "42", doi: "10.2196/x", pmcid: null });
  const crossref = { message: { items: [
    { DOI: "10.1/other", title: ["Something else entirely about students"], issued: { "date-parts": [[2026]] } },
    { DOI: "10.1/MATCH", title: [title], issued: { "date-parts": [[2025]] } },
  ] } };
  patch(c, search.hooks, "safeHttp", async () => Buffer.from(JSON.stringify(crossref)));
  assert.deepEqual(await search.crossrefByTitle(title, "2026"), { doi: "10.1/match" });
  assert.equal(await search.crossrefByTitle(title, "2020"), null); // years too far apart
});

// Comparisons with Python 0.4.0 for the pure functions.

const answer = (f: () => unknown): Record<string, any> => {
  try {
    return { value: JSON.parse(JSON.stringify(f())) };
  } catch (error) {
    return { error: (error as { pyType?: string }).pyType ?? (error as Error).name, message: (error as Error).message };
  }
};

test("oracle: normalize_question, normalize_sources, record_uid and titles_match answer as Python", () => {
  const questions: unknown[] = [
    QUESTION,
    { framework: "pico", question: "  Does   exercise help?  ", components: {
      population: { groups: [{ text: " adults ", synonyms: ["grown-ups", ""] }] },
      intervention: { groups: [{ text: "exercise", candidate_mesh: ["Exercise"] }] },
      outcome: null,
    } },
    { framework: "PCC", question: "Q", components: [{ id: "population", groups: [{ text: "a" }, { text: "b", label: "a" }] }] },
    { framework: "XYZ", question: "Q", components: {} },
    { framework: "PCC", question: "Q", components: { population: { groups: [] } } },
    { question: "", components: { population: { groups: [{ text: "x" }] } } },
  ];
  const records: unknown[] = [
    RECORD,
    { source: "openalex", source_id: "W1" },
    { source: "pmc", source_id: "PMC9", pmcid: "PMC9" },
    { source: "openalex", source_id: "W2", doi: "10.1/x" },
    { source: "europepmc", source_id: "PPR1" },
  ];
  const titles: [string, string][] = [
    ["Chatbots in education", "chatbots in education."],
    ["The Impact of AI-Based Educational Interventions on Academic Performance", "The impact of AI based educational interventions on academic performance: a meta-analysis"],
    ["Short", "Short: and more"],
    ["", ""],
    ["Café au lait spots in children: a cohort", "CAFÉ AU LAIT SPOTS IN CHILDREN: A COHORT"],
  ];
  const sources: unknown[] = [["semantic_scholar", "PubMed"], ["pubmed", "pubmed"], null, [], ["bogus"]];
  const cases: PyCase[] = [
    ...questions.map(q => ({ call: "med_lit_mcp.search.normalize_question", args: [q] })),
    ...records.map(r => ({ call: "med_lit_mcp.search.record_uid", args: [r] })),
    ...titles.map(t => ({ call: "med_lit_mcp.search.titles_match", args: t })),
    ...sources.map(s => ({ call: "med_lit_mcp.search.normalize_sources", args: [s] })),
  ];
  const ours = [
    ...questions.map(q => answer(() => search.normalizeQuestion(q))),
    ...records.map(r => answer(() => search.recordUid(r))),
    ...titles.map(([a, b]) => answer(() => search.titlesMatch(a, b))),
    ...sources.map(s => answer(() => search.normalizeSources(s as string[] | null))),
  ];
  const theirs = py(cases);
  ours.forEach((value, index) => assert.deepEqual(value, theirs[index], JSON.stringify(cases[index])));
});

test("oracle: europepmc_query builds Python's query for dated questions", () => {
  const questions = [
    { ...QUESTION, filters: { from_date: "2020-01-01", to_date: "2024-12-31" } },
    { ...QUESTION, filters: { from_date: "2020-01-01", preprints: "allow", languages: ["eng"] } },
    { ...QUESTION, filters: { from_date: "2019-05-02", publication_types: ["review"] }, components: {
      ...QUESTION.components, concept: { groups: [{ text: "large \"language\" models", synonyms: ["LLM", "GPT-4"] }] },
    } },
  ];
  const theirs = py(questions.map(q => ({ call: "med_lit_mcp.search.europepmc_query", args: [q] })));
  questions.forEach((q, index) => assert.deepEqual(answer(() => search.europepmcQuery(q)), theirs[index], JSON.stringify(q)));
});

test("oracle: Europe PMC abstracts are unescaped as html.unescape does", () => {
  // HTML 4 names, numeric references (invalid ones too) and the legacy names without a semicolon.
  // HTML 5-only names (&checkmark;) are not in search.ts's table: see port-notes/agent-a.md.
  const texts = [
    "<p>Training &amp; evaluation.</p>", "&lt;b&gt;bold&lt;/b&gt;", "it&#39;s &#x27;quoted&#X27; &quot;", "a&nbsp;b &copy 2026 &AMP",
    "&#0; &#128; &#x80; &#150; &#xD800; &#x110000; &#1114111; &#65;&#x42", "&ndash; &mdash; &hellip; &alpha;&Omega; &le;&ge; &plusmn;",
    "&amp;amp; &unknown; &ampx &notit; &notin; &not", "&lang;x&rang; &apos;", "& alone &# &#x; &#;", "&frac12;&frac34 &times;&divide",
  ];
  const theirs = py(texts.map(text => ({ call: "html.unescape", args: [text] })));
  texts.forEach((text, index) => assert.deepEqual({ value: htmlUnescape(text) }, theirs[index], text));
});
