/** tests/test_research.py */
import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { dumps } from "../src/compat/json.ts";
import { ValueError } from "../src/compat/py.ts";
import { runDir } from "../src/projects.ts";
import * as fetch from "../src/fetch.ts";
import * as research from "../src/research.ts";
import { nextSteps } from "../src/runs.ts";
import * as screening from "../src/screening.ts";
import * as search from "../src/search.ts";
import * as settings from "../src/settings.ts";
import { RUN_FILE, atomicJson, database, lockedRun, readJson, saveRun } from "../src/store.ts";
import * as triage from "../src/triage.ts";
import * as wiki from "../src/wiki.ts";
import { QUESTION, addText, makeRun, patch, record, useCase } from "./helpers.ts";
import { type PyCase, pyCall } from "./oracle.ts";
import { FakeProcess, option, writeResults } from "./search-fakes.ts";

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

const CRITERIA = { include: ["language models in decisions"], exclude: ["technical benchmarks"] };
const REASONS = { I1: "The question asks how LLMs are used in decisions", E1: "Benchmarks do not involve patients" };

const abstract = (number: number): string => `Study ${number}: clinicians used a language model to support shared decisions with patients.`;

/** assertRaisesRegex(ValueError, pattern) */
const valueError = (pattern: RegExp) => (e: unknown) => e instanceof ValueError && pattern.test((e as Error).message);

// ResearchCase

function setMode(mode: string, changes: Record<string, unknown> = {}): void {
  const current = settings.loadSettings(c.project.root);
  const values = { "research.mode": mode, ...Object.fromEntries(Object.entries(changes).map(([k, v]) => [`research.${k}`, v])) };
  settings.writeSettings(c.project.root, settings.applyChanges(current, values));
}

async function runWith(count: number): Promise<string> {
  const records = Array.from({ length: count }, (_, i) => record(i + 1, { title: `Language models in decisions ${i + 1}`, abstract: abstract(i + 1) }));
  const runId = makeRun(c, records, { include: false });
  await lockedRun(runDir(runId), manifest => {
    Object.keys(manifest.articles).forEach((uid, rank) => { manifest.articles[uid].rank = rank; });
    saveRun(runDir(runId), manifest);
  });
  return runId;
}

const manifestOf = (runId: string): any => readJson(path.join(runDir(runId), RUN_FILE));

type Decide = (uid: string) => [string, string];

/** Screen the open session (or, with newRound, the next one); decide(uid) returns [decision, criterion]. */
async function screenSession(runId: string, decide: Decide | null = null, { newRound = false }: { newRound?: boolean } = {}): Promise<void> {
  for (;;) {
    const batch = await screening.nextBatch(runId, 25, { newRound });
    newRound = false;
    if (!batch.items.length) return;
    const entries = batch.items.map((item: any) => {
      const [decision, criterion] = decide ? decide(item.uid) : ["include", ""];
      return {
        uid: item.uid, decision, criterion,
        reason: decision === "uncertain" ? "Clinicians used a language model with patients" : "per criteria",
        evidence: decision !== "uncertain" ? item.title : "",
      };
    });
    await screening.recordDecisions(runId, batch.revision, entries);
  }
}

async function triageAll(runId: string): Promise<void> {
  for (;;) {
    const batch = await triage.nextBatch(runId);
    if (!batch.items.length) return;
    await triage.recordScores(runId, batch.revision, batch.items.map((i: any) => ({ uid: i.uid, score: 2 })));
  }
}

/** patch.object(wiki, "work_plan", return_value={"step": "export", "tasks": []}) */
const wikiBuilt = () => patch(c, research.hooks, "workPlan", () => ({ step: "export", tasks: [] }));

describe("CheckpointTests", () => {
  test("test_a_new_project_starts_with_mode_and_parameters_then_the_question", async () => {
    let step = await research.researchNext("Test review");
    assert.deepEqual([step.step, step.ask_researcher], ["parameters", true]);
    assert.deepEqual(new Set(Object.keys(step.parameters.modes)), new Set(["basic", "full", "deep"]));
    assert.ok("per_source" in step.parameters.search);
    assert.ok(step.do.includes("research.mode"));
    setMode("basic");
    step = await research.researchNext("Test review");
    assert.deepEqual([step.step, step.ask_researcher], ["question", true]);
    assert.ok(step.do.includes("validate_question"));
  });

  test("test_a_project_created_before_research_modes_can_choose_one", async () => {
    const file = settings.settingsPath(c.project.root);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    delete data.research;
    fs.writeFileSync(file, JSON.stringify(data));
    assert.equal(settings.loadSettings(c.project.root).research, null);
    assert.equal((await research.researchNext("Test review")).step, "parameters");
    setMode("deep", { max_screened: 40 });
    assert.deepEqual(
      settings.loadSettings(c.project.root).research,
      { mode: "deep", max_screened: 40, deep_rounds: 3, round_articles: 20 },
    );
  });

  test("test_criteria_are_a_checkpoint_and_each_needs_its_reason", async () => {
    setMode("basic");
    const runId = await runWith(3);
    const step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.ask_researcher], ["criteria", true]);
    assert.equal(step.search.candidates, 3);
    await assert.rejects(screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: { I1: "asked" } }),
      valueError(/missing: E1 \(technical benchmarks\)/));
    await assert.rejects(screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: { ...REASONS, E2: "x" } }),
      valueError(/unknown criteria E2/));
    const saved = await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    assert.deepEqual(saved.codes, { I1: "language models in decisions", E1: "technical benchmarks" });
    const history = manifestOf(runId).selection_history;
    assert.deepEqual(history[history.length - 1].reasons, REASONS);
    assert.equal((await research.researchNext(null, runId)).step, "screen");
  });

  test("test_criteria_without_reasons_still_work_outside_a_research_mode", async () => {
    const runId = await runWith(1);
    assert.deepEqual((await screening.setCriteria(runId, ["a"], [])).reasons, {});
  });

  test("test_bot_projects_are_refused", async () => {
    const bot = await import("../src/bot.ts");
    const watch = await bot.createBot("Watch", QUESTION, ["pubmed"], CRITERIA, { schedule: "0 5 * * *" });
    await assert.rejects(research.researchNext("Watch"), valueError(/bot project/));
    assert.equal(settings.loadSettings(watch.root).research, null);
    assert.throws(() => settings.applyChanges(settings.loadSettings(watch.root), { "research.mode": "basic" }),
      (e: unknown) => /only in interactive projects/.test((e as Error).message));
  });
});

describe("ScreeningTests", () => {
  test("test_excludes_name_the_criterion_they_rest_on", async () => {
    setMode("basic");
    const runId = await runWith(3);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    const batch = await screening.nextBatch(runId, 3);
    assert.deepEqual(batch.criterion_codes, { I1: "language models in decisions", E1: "technical benchmarks" });
    const [first, second, third] = batch.items.map((item: any) => item.uid);
    const titles: Record<string, string> = Object.fromEntries(batch.items.map((item: any) => [item.uid, item.title]));
    const result = await screening.recordDecisions(runId, batch.revision, [
      { uid: first, decision: "exclude", reason: "benchmark", evidence: titles[first], criterion: "e1" },
      { uid: second, decision: "exclude", reason: "benchmark", evidence: titles[second] },
      { uid: third, decision: "exclude", reason: "benchmark", evidence: titles[third], criterion: "E7" },
    ]);
    assert.deepEqual(result.downgraded.map((d: any) => d.uid), [second, third]);
    assert.ok(result.downgraded[0].error.includes("exclude needs the criterion"));
    assert.ok(result.downgraded[1].error.includes("'E7' is not one of the criteria"));
    assert.equal(manifestOf(runId).articles[first].screening.criterion, "E1");
    assert.ok(!("next_step" in result)); // two were downgraded: they may be resubmitted first
    const fixed = await screening.recordDecisions(runId, batch.revision, [
      { uid: second, decision: "exclude", reason: "benchmark", evidence: titles[second], criterion: "E1" },
      { uid: third, decision: "exclude", reason: "benchmark", evidence: titles[third], criterion: "E1" },
    ]);
    assert.equal(fixed.next_step.step, "report");
  });

  test("test_session_boundary_is_a_checkpoint_and_stopping_counts_the_unscreened", async () => {
    setMode("basic");
    const runId = await runWith(25);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    assert.equal((await research.researchNext(null, runId)).step, "triage");
    await triageAll(runId);
    assert.equal((await research.researchNext(null, runId)).step, "screen");
    // The result that ends the session carries the checkpoint itself, for an agent that asks at once.
    const batch = await screening.nextBatch(runId, 25);
    const last = await screening.recordDecisions(runId, batch.revision,
      batch.items.map((i: any) => ({ uid: i.uid, decision: "include", reason: "per criteria", evidence: i.title })));
    const checkpoint = last.next_step;
    assert.deepEqual([checkpoint.step, checkpoint.ask_researcher], ["screening", true]);
    assert.deepEqual(checkpoint.selection, { include: 20, exclude: 0, uncertain: 0, pending: 5 });
    assert.ok(checkpoint.do.includes("confirm='stop_screening'"));
    assert.equal((await screening.nextBatch(runId, 25)).next_step.step, "screening");
    let step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.ask_researcher], ["screening", true]);
    assert.ok(step.do.includes("new_round=true"));
    // Going straight to the report names the stop route instead of only "continue".
    assert.throws(() => research.nextReport(runId), valueError(/Screening is not finished.*confirm='stop_screening'/s));
    step = await research.researchNext(null, runId, "stop_screening");
    assert.equal(step.step, "report");
    const stopped = manifestOf(runId).screening_stopped;
    assert.deepEqual([stopped.unscreened, stopped.by], [5, "researcher"]);
    assert.equal(research.nextReport(runId).methods.selection.pending, 5);
    const uids = research.nextReport(runId).articles.map((a: any) => a.uid);
    const quote = { uid: uids[0], finding: "LLMs supported decisions", quote: "used a language model to support shared decisions" };
    assert.ok((await research.recordReport(runId, `Studies [${uids[0]}].`, "", [quote], [])).saved);
    assert.equal((await research.researchNext(null, runId)).step, "done");
    // Asking for the next session lifts the stop, and research_next leads the screening again.
    assert.ok((await screening.nextBatch(runId, 25, { newRound: true })).items.length);
    assert.ok(!("screening_stopped" in manifestOf(runId)));
    assert.equal((await research.researchNext(null, runId)).step, "screen");
    // Excluding the rest leaves the included set as it was, but the report's counts are out of date.
    await screenSession(runId, () => ["exclude", "E1"]);
    step = await research.researchNext(null, runId);
    assert.equal(step.step, "report");
    assert.ok(step.do.includes("out of date"));
  });

  test("test_max_screened_goes_on_without_asking_and_stops_at_the_number", async () => {
    setMode("basic", { max_screened: 20 });
    const runId = await runWith(45);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    await triageAll(runId);
    await screenSession(runId);
    let step = await research.researchNext(null, runId);
    assert.equal(step.step, "report");
    assert.equal(manifestOf(runId).screening_stopped.by, "research.max_screened (20)");
    setMode("basic", { max_screened: 40 }); // raising the number screens on
    step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.ask_researcher], ["screen", false]);
    assert.ok(step.do.includes("new_round=true"));
  });

  test("test_uncertain_articles_wait_for_the_researcher", async () => {
    setMode("basic");
    const runId = await runWith(2);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    const uids = Object.keys(manifestOf(runId).articles);
    await screenSession(runId, uid => (uid === uids[0] ? ["uncertain", ""] : ["include", ""]));
    const step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.uncertain_total], ["uncertain", 1]);
    assert.equal(step.uncertain[0].uid, uids[0]);
    assert.equal((await research.researchNext(null, runId, "leave_uncertain")).step, "report");
    await screening.review(runId, uids[0], "exclude", "a benchmark after all", { criterion: "E1" });
    assert.equal(manifestOf(runId).articles[uids[0]].screening.criterion, "E1");
    await assert.rejects(screening.review(runId, uids[0], "exclude", "x", { criterion: "E9" }), valueError(/not one of the criteria/));
  });
});

describe("ReportTests", () => {
  const screenedRun = async (count = 3): Promise<[string, string[]]> => {
    const runId = await runWith(count);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    const uids = Object.keys(manifestOf(runId).articles);
    await screenSession(runId, uid => (uid === uids[uids.length - 1] ? ["exclude", "E1"] : ["include", ""]));
    return [runId, uids];
  };

  test("test_basic_report_is_checked_rendered_and_replied", async () => {
    setMode("basic");
    const [runId, uids] = await screenedRun();
    assert.equal((await research.researchNext(null, runId)).step, "report");
    const context = research.nextReport(runId);
    assert.deepEqual([context.included_total, context.remaining], [2, 0]);
    assert.deepEqual(context.methods.exclusion_reasons, { E1: 1 });
    assert.equal(context.methods.criteria.E1.reason, REASONS.E1);
    assert.equal(context.articles[0].text, "abstract");
    assert.ok(context.limitations_added.includes("The answer rests on the studies' abstracts; their full texts were not read."));
    const good = { uid: uids[0], finding: "LLMs supported decisions", quote: "used a language model to support shared decisions" };
    const rejected = await research.recordReport(
      runId, `Two studies [${uids[0]}] [${uids[2]}].`, "", [good, { uid: uids[1], finding: "x", quote: "invented words" }], [],
    );
    assert.equal(rejected.saved, false);
    assert.equal(rejected.problems.length, 2);
    assert.ok(rejected.problems[0].includes(`[${uids[2]}] is not an included article`));
    assert.ok(rejected.problems[1].includes("quote is not in the article's stored text"));
    assert.ok(!fs.existsSync(path.join(c.project.root, research.REPORTS)));
    const saved = await research.recordReport(
      runId, `Two studies used LLMs to support shared decisions [${uids[0]}] [${uids[1]}].`,
      `## Uses\n\nDecision support [${uids[0]}].`, [good], ["Two small studies"],
    );
    assert.ok(saved.saved);
    const text = fs.readFileSync(path.join(c.project.root, manifestOf(runId).report.path), "utf8");
    assert.ok(text.startsWith("---\ngenerator: med-lit-mcp\n"));
    for (const part of ["## In short", "Two studies used LLMs to support shared decisions [1, 2].", "## Uses\n\nDecision support [1].",
      "## How much to trust this", "- Two small studies", "The answer rests on the studies' abstracts",
      "## How this review was done", "We searched PubMed on ", "2 met them and 1 did not.",
      "## References", "1. A Researcher (2026). Language models in decisions 1. *Medical Education*.",
      "### Key findings and their quotations", "- **[1]** LLMs supported decisions",
      "| Exclude | technical benchmarks | Benchmarks do not involve patients |",
      "### Why articles were excluded\n\n- technical benchmarks: 1"]) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(!text.split("## References")[0].includes("[pubmed:")); // no uids in the prose
    assert.ok(saved.message.startsWith("Two studies used LLMs"));
    assert.ok(saved.message.includes("The full report, with references:"));
    assert.ok(saved.message.includes("[1, 2]"));
    const done = await research.researchNext(null, runId);
    assert.deepEqual([done.step, done.message], ["done", saved.message]);
    // A changed selection makes the report out of date; rewriting keeps its file.
    await screening.review(runId, uids[1], "exclude", "the researcher's call", { criterion: "I1" });
    const step = await research.researchNext(null, runId);
    assert.equal(step.step, "report");
    assert.ok(step.do.includes("out of date"));
    const firstPath = manifestOf(runId).report.path;
    await research.recordReport(runId, `One study [${uids[0]}] remains included.`, "", [good], []);
    const rewritten = manifestOf(runId);
    assert.ok(rewritten.report.path.endsWith("-2.md"));
    assert.deepEqual(rewritten.report_history.map((r: any) => r.path), [firstPath]);
    assert.ok(fs.statSync(path.join(c.project.root, firstPath)).isFile());
  });

  test("test_a_saved_report_renders_again_from_its_stored_content", async () => {
    setMode("basic");
    const [runId, uids] = await screenedRun(2);
    const good = { uid: uids[0], finding: "LLMs supported decisions", quote: "used a language model to support shared decisions" };
    const saved = await research.recordReport(runId, `One study [${uids[0]}].`, "", [good], ["Small"]);
    const file = saved.path;
    const first = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "---\ngenerator: med-lit-mcp\n---\nold format\n");
    assert.equal(research.renderReport(runId), file);
    assert.equal(fs.readFileSync(file, "utf8"), first);
  });

  test("test_report_comes_in_portions_that_fit_one_result", async () => {
    setMode("basic");
    const runId = await runWith(12);
    await lockedRun(runDir(runId), manifest => {
      for (const item of Object.values<any>(manifest.articles)) item.record.abstract = "Clinicians used a language model. ".repeat(110);
      saveRun(runDir(runId), manifest);
    });
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    await screenSession(runId);
    let seen: string[] = [], offset = 0;
    for (;;) {
      const portion = research.nextReport(runId, offset);
      assert.ok(Buffer.byteLength(dumps(portion, { indent: 2 }), "utf8") <= 18 * 1024 + 512);
      seen = [...seen, ...portion.articles.map((a: any) => a.uid)];
      if (!portion.remaining) break;
      offset += portion.articles.length;
    }
    assert.equal(seen.length, 12);
    assert.equal(new Set(seen).size, 12);
  });

  test("test_full_portions_fit_one_result_and_carry_the_rules_once", async () => {
    setMode("full");
    const runId = await runWith(4);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    await screenSession(runId);
    for (const uid of Object.keys(manifestOf(runId).articles)) await addText(c, runId, uid, "Full text. ".repeat(3000));
    const rows = {
      roles: Array.from({ length: 20 }, (_, n) => ({ entity: `Entity ${n}`, type: "CONCEPT", role: "concept", mention: "word ".repeat(50) })),
      relationships: Array.from({ length: 10 }, () => ({ source: "A", relationship: "supports", target: "B", evidence: "word ".repeat(70) })),
    };
    patch(c, research.hooks, "wikiEvidence", () => rows);
    const first = research.nextReport(runId);
    const later = research.nextReport(runId, first.articles.length);
    for (const portion of [first, later]) {
      assert.ok(Buffer.byteLength(dumps(portion, { indent: 2 }), "utf8") <= 18 * 1024);
      assert.ok(!("oversized" in portion));
    }
    assert.ok("rules" in first);
    assert.ok(!("rules" in later));
    assert.ok(!("methods" in later));
  });

  test("test_a_report_never_overwrites_a_file_of_the_researcher", async () => {
    setMode("basic");
    const [runId, uids] = await screenedRun(2);
    const target = research.reportPath(c.project, runId);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "my notes\n");
    const saved = await research.recordReport(runId, `One study [${uids[0]}].`, "", [], []);
    assert.equal(fs.readFileSync(target, "utf8"), "my notes\n");
    assert.ok(saved.path.endsWith("-2.md"));
  });

  test("test_a_fetch_limit_below_the_included_articles_is_the_researchers_call", async () => {
    setMode("full");
    const [runId, uids] = await screenedRun(4); // three included, ranked 0, 1, 2
    const limit = (value: number | null) => settings.writeSettings(
      c.project.root, settings.applyChanges(settings.loadSettings(c.project.root), { "fetch.limit": value, "fetch.mode": "abstract_only" }),
    );
    limit(1);
    let step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.ask_researcher, step.included, step.fetch_limit, step.left_out_total], ["fetch_limit", true, 3, 1, 2]);
    assert.deepEqual(step.left_out.map((entry: any) => entry.uid), [uids[1], uids[2]]);
    assert.ok(step.do.includes(`research_next(run_id='${runId}', confirm='keep_fetch_limit')`));
    assert.ok(step.do.includes('"fetch.limit": <at least 3, or null for no limit>'));
    limit(3); // raised: everything is fetched
    assert.deepEqual([(step = await research.researchNext(null, runId)).step, step.to_fetch], ["fetch", 3]);
    limit(1);
    await assert.rejects(research.researchNext(null, runId, "stop_screening"), valueError(/nothing to stop/));
    step = await research.researchNext(null, runId, "keep_fetch_limit");
    assert.deepEqual([step.step, step.to_fetch], ["fetch", 1]);
    patch(c, fetch.hooks, "unpaywallLocations", async () => []);
    const fetched = await fetch.fetchBatch(runId, null, { maxItems: 10 });
    assert.deepEqual([fetched.processed.map((p: any) => p.uid), fetched.skipped_over_limit], [[uids[0]], [uids[1], uids[2]]]);
    wikiBuilt();
    assert.equal((await research.researchNext(null, runId)).step, "report");
    // A kept limit holds for those articles; one more beyond it is asked about again, the researcher's first.
    await screening.review(runId, uids[3], "include", "the researcher's call");
    step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.left_out.map((entry: any) => entry.uid)], ["fetch_limit", [uids[3], uids[1], uids[2]]]);
    limit(null);
    await assert.rejects(research.researchNext(null, runId, "keep_fetch_limit"), valueError(/nothing to keep/));
  });

  test("test_the_wiki_says_how_to_resume_and_that_the_report_follows", async () => {
    setMode("full");
    const [runId, uids] = await screenedRun(2);
    await addText(c, runId, uids[0], "Full text of the study.");
    let plan = wiki.workPlan(runId);
    assert.equal(plan.step, "extract");
    assert.ok(plan.how.includes(`continue med-lit run ${runId}; there, research_next(run_id='${runId}') picks up`));
    database(c.project.db, conn => conn.execute("UPDATE articles SET kg_sha256 = content_sha256"));
    plan = wiki.workPlan(runId);
    assert.equal(plan.step, "export");
    assert.ok(plan.next.includes(`then call research_next(run_id='${runId}'), which leads to the report`));
  });

  test("test_full_mode_fetches_builds_the_wiki_and_quotes_full_text", async () => {
    setMode("full");
    const [runId, uids] = await screenedRun(2);
    let step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.to_fetch], ["fetch", 1]);
    const full = "Methods. In 40 consultations the model drafted options and clinicians edited every draft.";
    await addText(c, runId, uids[0], full);
    step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.wiki_step], ["wiki", "extract"]);
    wikiBuilt(); // the wiki is built
    step = await research.researchNext(null, runId);
    assert.equal(step.step, "report");
    const context = research.nextReport(runId);
    assert.equal(context.articles[0].text, "full_text");
    assert.ok(context.note.includes("get_article_page"));
    const quote = { uid: uids[0], finding: "Clinicians edited drafts", quote: "clinicians edited every draft" };
    const saved = await research.recordReport(runId, `The model drafted options [${uids[0]}].`, "", [quote], []);
    assert.ok(saved.saved);
    const text = fs.readFileSync(path.join(c.project.root, manifestOf(runId).report.path), "utf8");
    assert.ok(text.includes("(1 of 1)"));
    assert.ok(!text.includes("beyond the full-text limit"));
    // Switching modes makes the report out of date.
    setMode("basic");
    assert.equal((await research.researchNext(null, runId)).step, "report");
  });
});

describe("StatusTests", () => {
  test("test_run_status_names_the_report_step", () => {
    const runId = makeRun(c);
    assert.ok(nextSteps(manifestOf(runId)).includes("next_report / record_report to write the report answering the question"));
    atomicJson(path.join(runDir(runId), RUN_FILE), { ...manifestOf(runId), report: { path: "reports/x.md" } });
    assert.equal(research.reportBrief(manifestOf(runId))!.path, "reports/x.md");
  });
});

describe("DeepTests", () => {
  let found: Record<string, any>[] = [];
  const setUp = () => {
    setMode("deep", { deep_rounds: 2, round_articles: 3 });
    found = [];
  };

  const launch = (argv: string[], options: SpawnOptions): FakeProcess => {
    const output = option(argv, "--output");
    writeResults(output, found);
    atomicJson(path.join(output, "summary.json"), { source_failures: {}, records_by_source: { pubmed: found.length } });
    fs.writeFileSync(path.join(output, "ranked-results.jsonl"), found.map(r => dumps(r) + "\n").join(""));
    return new FakeProcess(argv, options, { write: false });
  };

  test("test_rounds_search_again_until_the_evidence_is_enough", async () => {
    setUp();
    const runId = await runWith(2);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    const uids = Object.keys(manifestOf(runId).articles);
    await screenSession(runId);
    const workPlan = research.hooks.workPlan;
    const plan = async <T>(body: () => Promise<T>): Promise<T> => {
      research.hooks.workPlan = () => ({ step: "export", tasks: [] });
      try {
        return await body();
      } finally {
        research.hooks.workPlan = workPlan;
      }
    };
    for (const uid of uids) await addText(c, runId, uid, "Clinicians used a language model to support shared decisions. ".repeat(20));
    let step = await plan(() => research.researchNext(null, runId));
    assert.deepEqual([step.step, step.round, step.rounds_left], ["evaluate", 1, 1]);
    // Not enough: a revised search runs into the same review and its best new articles are kept.
    const revised = { ...QUESTION, components: { ...QUESTION.components, context: { groups: [{ text: "decision aids" }] } } };
    await assert.rejects(research.recordEvaluation(runId, false, "Only two studies, both on clinic use [pubmed:1].", ["home use"], [uids[0]]),
      valueError(/pass question/));
    await assert.rejects(research.recordEvaluation(runId, false, "Only two studies, both on clinic use.", ["home use"], [uids[0]], QUESTION),
      valueError(/same as an earlier round/));
    found = Array.from({ length: 5 }, (_, i) => record(i + 10, { title: `Decision aids with language models ${i + 10}`, abstract: abstract(i + 10) }));
    patch(c, search.hooks, "spawn", launch);
    const started = await research.recordEvaluation(
      runId, false, `Only two studies, both on clinic use [${uids[0]}].`, ["home use"], [uids[0]], revised,
    );
    assert.equal(started.round, 1);
    step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.candidates, step.keep], ["triage", 5, 3]);
    await triageAll(runId);
    step = await research.researchNext(null, runId);
    assert.equal(step.step, "screen");
    assert.equal(Object.keys(manifestOf(runId).articles).length, 5); // 2 + the best 3 of 5
    assert.ok(step.do.includes("new_round=true"));
    await screenSession(runId, null, { newRound: true });
    const fresh = Object.keys(manifestOf(runId).articles).filter(u => !uids.includes(u));
    for (const uid of fresh) await addText(c, runId, uid, "Decision aids with a language model at home. ".repeat(20));
    step = await plan(() => research.researchNext(null, runId));
    assert.deepEqual([step.step, step.round, step.rounds_left], ["evaluate", 2, 0]);
    assert.ok(!step.do.includes("question="));
    await research.recordEvaluation(runId, true, `Clinic and home use are both covered [${fresh[0]}].`, [], [uids[0], fresh[0]]);
    await plan(async () => assert.equal((await research.researchNext(null, runId)).step, "report"));
    const facts = research.nextReport(runId).methods;
    assert.deepEqual(facts.rounds.map((r: any) => [r.round, r.new_articles]), [[1, 0], [2, 3]]);
    const quote = { uid: fresh[0], finding: "Home use", quote: "Decision aids with a language model at home." };
    const saved = await research.recordReport(runId, `LLMs support decisions in clinics and at home [${uids[0]}] [${fresh[0]}].`, "", [quote], []);
    const text = fs.readFileSync(saved.path, "utf8");
    assert.ok(text.includes("This found 2 distinct articles")); // the first search; round 2 added 3
    assert.ok(text.includes("The review ran in 2 rounds"));
    assert.ok(text.includes("(the best 3 of 5 new articles by title)"));
    assert.ok(text.includes("round 2 added 3 with a revised search (the best 3 of 5 new articles by title)"));
    assert.ok(text.includes("## Is the evidence enough?\n\nClinic and home use are both covered [2]."));
    assert.ok(text.includes("- Round 2 search:"));
  });

  test("test_the_round_limit_ends_the_review_and_the_report_says_so", async () => {
    setUp();
    setMode("deep", { deep_rounds: 1 });
    const runId = await runWith(2);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    await screenSession(runId);
    wikiBuilt();
    for (const uid of Object.keys(manifestOf(runId).articles)) await addText(c, runId, uid, "Clinicians used a language model. ".repeat(20));
    assert.equal((await research.researchNext(null, runId)).rounds_left, 0);
    await research.recordEvaluation(runId, false, "Home use is not covered by any study.", ["home use"], []);
    assert.equal((await research.researchNext(null, runId)).step, "report");
    const limits = research.nextReport(runId).limitations_added;
    assert.ok(limits.includes("The review stopped at its round limit before the evidence was judged sufficient."));
  });

  test("test_deep_criteria_step_says_later_rounds_keep_them", async () => {
    setUp();
    const runId = await runWith(2);
    const step = await research.researchNext(null, runId);
    assert.equal(step.step, "criteria");
    assert.ok(step.do.includes("not from this round's search terms"));
    setMode("full");
    assert.ok(!(await research.researchNext(null, runId)).do.includes("this round's search terms"));
  });

  test("test_deep_screening_goes_on_without_asking", async () => {
    setUp();
    const runId = await runWith(25);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    await triageAll(runId);
    await screenSession(runId);
    const step = await research.researchNext(null, runId);
    assert.deepEqual([step.step, step.ask_researcher], ["screen", false]);
    assert.ok(step.do.includes("new_round=true"));
  });

  test("test_deep_mode_ignores_max_screened_so_every_round_is_screened", async () => {
    setUp();
    setMode("deep", { max_screened: 20 });
    const runId = await runWith(25);
    await screening.setCriteria(runId, CRITERIA.include, CRITERIA.exclude, { reasons: REASONS });
    await triageAll(runId);
    await screenSession(runId);
    const step = await research.researchNext(null, runId);
    assert.equal(step.step, "screen"); // the other 5 too, without a stop
    assert.ok(!("screening_stopped" in manifestOf(runId)));
    await assert.rejects(research.researchNext(null, runId, "stop_screening"), valueError(/Deep mode screens each round/));
  });

  test("test_evaluation_is_only_for_deep_mode", async () => {
    setUp();
    setMode("basic");
    const runId = await runWith(1);
    await assert.rejects(research.recordEvaluation(runId, true, "Enough for this question.", [], []), valueError(/for deep mode/));
  });
});

// Comparisons with Python 0.4.0 for the pure functions.

test("oracle: record_limits and the rules answer as Python", () => {
  const base = {
    mode: "basic", selection: { include: 2, exclude: 1, uncertain: 0, pending: 0 }, screening_stopped: null,
    source_failures: {}, sources: ["pubmed"], per_source: 20, rounds: null, fetch: null,
  };
  const facts: Record<string, any>[] = [
    base,
    { ...base, mode: "full", fetch: { full_text: 1, abstract_only: 2, failed: 1, skipped: 1 }, sources: ["pubmed", "pmc", "openalex"] },
    { ...base, mode: "full", fetch: { full_text: 3 }, selection: { include: 3, exclude: 0, uncertain: 1, pending: 7 },
      screening_stopped: { by: "researcher" }, source_failures: { "semantic-scholar": "HTTP 429", other: "x" } },
    { ...base, mode: "deep", fetch: { pending: 1, skipped: 2 }, rounds: [{ round: 1 }, { round: 2, budget_reached: true }], sources: null },
    { ...base, selection: { include: 1, exclude: 0, uncertain: 2, pending: 1 }, screening_stopped: { by: "x" } },
  ];
  const cases: PyCase[] = [
    ...facts.map(f => ({ call: "med_lit_mcp.research.record_limits", args: [f] })),
    { get: "med_lit_mcp.research.REPORT_RULES" },
    { get: "med_lit_mcp.research.EVALUATION_RULES" },
    { get: "med_lit_mcp.research.MODES" },
    { get: "med_lit_mcp.research.SOURCE_NAMES" },
    { get: "med_lit_mcp.triage.INSTRUCTIONS" },
    { get: "med_lit_mcp.screening.INSTRUCTIONS" },
    { get: "med_lit_mcp.screening.ABSTRACT_CUT_NOTE" },
  ];
  const ours = [
    ...facts.map(f => ({ value: research.recordLimits(f) })),
    { value: research.REPORT_RULES },
    { value: research.EVALUATION_RULES },
    { value: research.MODES },
    { value: research.SOURCE_NAMES },
    { value: triage.INSTRUCTIONS },
    { value: screening.INSTRUCTIONS },
    { value: screening.ABSTRACT_CUT_NOTE },
  ];
  const theirs = py(cases);
  ours.forEach((value, index) => assert.deepEqual(value, theirs[index], JSON.stringify(cases[index])));
});
