/** tests/test_screening.py */
import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";
import { ValueError } from "../src/compat/py.ts";
import * as fetch from "../src/fetch.ts";
import { encodedSize, responseBytes } from "../src/limits.ts";
import { makeServer } from "../src/mcp/protocol.ts";
import { runDir } from "../src/projects.ts";
import * as screening from "../src/screening.ts";
import { definition } from "../src/server.ts";
import { RUN_FILE, readJson, saveRun } from "../src/store.ts";
import * as triage from "../src/triage.ts";
import { RECORD, makeRun, record, useCase } from "./helpers.ts";
import { type PyCase, pyCall } from "./oracle.ts";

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

/** assertRaisesRegex(ValueError, pattern) */
const valueError = (pattern: RegExp) => (e: unknown) => e instanceof ValueError && pattern.test((e as Error).message);

const manifestOf = (runId: string): any => readJson(path.join(runDir(runId), RUN_FILE));

describe("ScreeningTests", () => {
  const setUp = () => makeRun(c, [RECORD, record(124, { title: "", abstract: "" }), record(125, { title: "Veterinary training" })], { include: false });

  const decide = (uid: string, decision: string, evidence = "", reason = "Stated in abstract") => ({ uid, decision, reason, evidence });

  test("test_agent_screening_validates_evidence_and_blocks_fetch_until_done", async () => {
    const runId = setUp();
    const criteria = await screening.setCriteria(runId, ["communication training"], ["veterinary"]);
    assert.deepEqual([criteria.revision, criteria.pending], [1, 3]);
    const batch = await screening.nextBatch(runId, 1);
    assert.deepEqual(batch.items.map((item: any) => item.uid), ["pubmed:123"]);
    assert.equal(batch.remaining, 2); // the empty record was auto-marked uncertain
    await assert.rejects(fetch.fetchBatch(runId), valueError(/Screening is not finished/));
    const result = await screening.recordDecisions(
      runId,
      1,
      [
        decide("pubmed:123", "include", "MEDICAL STUDENTS practised  shared decision making"),
        decide("pubmed:125", "exclude", "not in the record"),
        decide("pubmed:999", "include", "x"),
      ],
      { client: "test" },
    );
    assert.equal(result.recorded, 2);
    assert.equal(result.downgraded[0].uid, "pubmed:125");
    assert.equal(result.rejected[0].error, "unknown article ID");
    assert.deepEqual(result.selection, { include: 1, exclude: 0, uncertain: 2, pending: 0 });
    const corrected = await screening.recordDecisions(runId, 1, [decide("pubmed:125", "exclude", "Veterinary training")]);
    assert.equal(corrected.selection.exclude, 1);
    const again = await screening.recordDecisions(runId, 1, [decide("pubmed:125", "include", "Veterinary")]);
    assert.ok(again.rejected[0].error.includes("review_article"));
    const saved = manifestOf(runId).articles;
    assert.equal(saved["pubmed:123"].screening.method, "agent");
    assert.equal(saved["pubmed:124"].screening.method, "system");
    assert.equal(saved["pubmed:125"].screening_history[0].validation_error.slice(0, 8), "evidence");
  });

  test("test_changed_criteria_need_replace_and_keep_history", async () => {
    const runId = setUp();
    await screening.setCriteria(runId, ["communication training"], []);
    await screening.nextBatch(runId);
    await screening.recordDecisions(runId, 1, [decide("pubmed:123", "include", "chatbot")]);
    await assert.rejects(screening.setCriteria(runId, ["medical students"], []), valueError(/replace=true/));
    const revised = await screening.setCriteria(runId, ["medical students"], [], { replace: true });
    assert.ok(revised.rescreen_required);
    await assert.rejects(screening.recordDecisions(runId, 1, [decide("pubmed:123", "include", "chatbot")]), valueError(/revision 2/));
    const saved = manifestOf(runId);
    assert.deepEqual(saved.selection_history[saved.selection_history.length - 1].criteria.include, ["medical students"]);
    const history = saved.articles["pubmed:123"].screening_history;
    assert.equal(history[history.length - 1].revision, 1);
    assert.equal((await screening.setCriteria(runId, ["medical students"], [])).changed, false);
  });

  test("test_manual_review_overrides_with_history", async () => {
    const runId = setUp();
    await screening.setCriteria(runId, ["communication training"], []);
    await screening.nextBatch(runId);
    const result = await screening.review(runId, "pubmed:124", "exclude", "No abstract; researcher excluded");
    assert.equal(result.selection.exclude, 1);
    const item = manifestOf(runId).articles["pubmed:124"];
    assert.deepEqual([item.screening.method, item.screening_history.length], ["manual", 1]);
    await assert.rejects(screening.review(runId, "pubmed:124", "include", " "), valueError(/reason/));
  });

  test("test_an_uncertain_decision_needs_a_specific_reason", async () => {
    const runId = setUp();
    await screening.setCriteria(runId, ["communication training"], ["veterinary"]);
    const vague = await screening.recordDecisions(
      runId, 1, [decide("pubmed:125", "uncertain", "", "Ambiguous case for researcher review")],
    );
    assert.ok(vague.downgraded[0].error.includes("name the criterion"));
    const specific = await screening.recordDecisions(
      runId, 1,
      [decide("pubmed:125", "uncertain", "", "Abstract does not say whether the veterinary trainees are students")],
    );
    assert.deepEqual([specific.recorded, specific.downgraded], [1, []]);
  });

  test("test_a_vague_reason_from_before_the_check_is_screened_again", async () => {
    const runId = setUp();
    await screening.setCriteria(runId, ["communication training"], ["veterinary"]);
    await screening.nextBatch(runId);
    await screening.recordDecisions(
      runId, 1, [decide("pubmed:125", "uncertain", "", "Ambiguous case for researcher review")],
    ); // downgraded with a validation error: one correction allowed, then the researcher decides
    await screening.review(runId, "pubmed:124", "exclude", "Unclear"); // the researcher's own words stay
    const dir = runDir(runId);
    const manifest = readJson(path.join(dir, RUN_FILE));
    manifest.articles["pubmed:123"].screening = { // as recorded before reasons were checked
      decision: "uncertain", reason: "Ambiguous case for researcher review", evidence: "",
      revision: 1, method: "agent", reviewed_at: "2026-09-30T09:49:20+00:00",
    };
    saveRun(dir, manifest);
    const batch = await screening.nextBatch(runId);
    assert.deepEqual([batch.items.map((item: any) => item.uid), batch.remaining], [["pubmed:123"], 1]);
    const saved = readJson(path.join(dir, RUN_FILE)).articles;
    const history = saved["pubmed:123"].screening_history;
    assert.equal(history[history.length - 1].requeued, "reason not specific");
    assert.equal(saved["pubmed:125"].screening.decision, "uncertain");
    assert.equal(saved["pubmed:124"].screening.method, "manual");
  });
});

/** A batch is sized by the encoded response a client receives, not by abstract characters. */
describe("BatchSizeTests", () => {
  const batch = async (records: Record<string, any>[], runId: string, batchSize = 10) => {
    runId = makeRun(c, records, { include: false, runId });
    await screening.setCriteria(runId, ["communication training"], []);
    return screening.nextBatch(runId, batchSize);
  };
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);

  test("test_a_batch_stops_at_its_encoded_size", async () => {
    const long = "Communication training for medical students. ".repeat(120); // about 5,400 characters
    const served = await batch(range(10).map(n => record(n, { abstract: long })), "b".repeat(32));
    assert.ok(encodedSize(served) <= responseBytes());
    assert.ok(served.items.length >= 1 && served.items.length < 10);
    assert.equal(served.remaining, 10);
    assert.ok(!("oversized" in served));
    assert.equal((await batch(range(10).map(n => record(n)), "c".repeat(32))).items.length, 10);
  });

  test("test_multibyte_abstracts_are_measured_in_utf8_bytes", async () => {
    const korean = "환자와 의사의 공동 의사결정에 관한 연구입니다. ".repeat(60); // about 1,700 characters, 4,300 bytes
    const served = await batch(range(10).map(n => record(n, { abstract: korean })), "e".repeat(32));
    assert.ok(encodedSize(served) <= responseBytes());
    assert.ok(served.items.length < 10); // by characters alone all ten would have fitted
    assert.ok(served.items.every((item: any) => item.abstract === korean.trim()));
  });

  test("test_one_oversized_record_is_cut_and_marked", async () => {
    const korean = "공동 의사결정은 환자와 의사가 함께 내리는 결정이다 ".repeat(260); // over the 6,000-character limit; ~16,000 bytes kept
    const served = await batch([record(1, { abstract: korean, title: "Shared decision making ".repeat(120) })], "f".repeat(32));
    assert.ok(encodedSize(served) <= responseBytes());
    assert.equal(served.items.length, 1);
    const [item] = served.items;
    assert.ok(item.abstract_truncated);
    assert.ok(item.abstract_cut.includes("cut"));
    assert.ok(korean.startsWith(item.abstract) && [...item.abstract].length > 1000);
  });

  test("test_the_budget_follows_the_environment", async () => {
    const long = "Communication training for medical students. ".repeat(120);
    process.env.MED_LIT_RESPONSE_BYTES = "8000";
    try {
      const served = await batch(range(10).map(n => record(n, { abstract: long })), "0a".repeat(16));
      assert.ok(encodedSize(served) <= 8000);
      assert.equal(served.items.length, 1);
    } finally {
      delete process.env.MED_LIT_RESPONSE_BYTES;
    }
  });
});

describe("TriageSessionTests", () => {
  const setUp = async (): Promise<[string, number]> => {
    const runId = makeRun(c, Array.from({ length: 25 }, (_, i) => record(i + 1, { title: `Study ${i + 1}` })), { include: false, runId: "d".repeat(32) });
    const revision = (await screening.setCriteria(runId, ["communication training"], [])).revision;
    return [runId, revision];
  };

  const triageAll = async (runId: string, scores: Record<string, number>) => {
    for (;;) {
      const batch = await triage.nextBatch(runId);
      if (!batch.items.length) return;
      const entries = batch.items.map((item: any) => ({ uid: item.uid, score: scores[item.uid] ?? 1 }));
      await triage.recordScores(runId, batch.revision, entries);
    }
  };

  const decideAll = async (runId: string, revision: number, items: any[]) => {
    await screening.recordDecisions(
      runId, revision,
      items.map(i => ({ uid: i.uid, decision: "exclude", reason: "per criteria", evidence: i.title })),
    );
  };

  test("test_more_than_a_session_waits_for_triage_then_screens_the_best_twenty", async () => {
    const [runId, revision] = await setUp();
    const first = await screening.nextBatch(runId);
    assert.deepEqual([first.items, first.triage_needed, first.remaining], [[], true, 25]);
    const batch = await triage.nextBatch(runId);
    assert.deepEqual([batch.items.length, batch.remaining, batch.scale.get(3)], [25, 25, "clearly meets the criteria"]);
    assert.ok(batch.criteria.include.includes("communication training"));
    await triageAll(runId, { "pubmed:25": 3, "pubmed:24": 0, "pubmed:3": 2 });
    let session: string[] = [];
    let served: any;
    for (;;) {
      served = await screening.nextBatch(runId, 25);
      if (!served.items.length) break;
      session = [...session, ...served.items.map((item: any) => item.uid)];
      await decideAll(runId, revision, served.items);
    }
    assert.equal(session.length, 20);
    assert.deepEqual(session.slice(0, 2), ["pubmed:25", "pubmed:3"]); // best triage scores first, then search rank
    assert.ok(!session.includes("pubmed:24"));
    assert.ok(served.session_complete);
    assert.ok(served.message.includes("5 articles wait for later sessions"));
    const later = await screening.nextBatch(runId, 25, { newRound: true });
    assert.equal(later.items.length, 5);
    assert.ok(later.items.map((item: any) => item.uid).includes("pubmed:24"));
  });

  test("test_triage_batches_stop_at_their_encoded_size_and_reject_strays", async () => {
    const [runId, revision] = await setUp();
    const manifest = manifestOf(runId);
    for (const item of Object.values<any>(manifest.articles)) {
      item.record.title = "A long title about communication training ".repeat(40); // about 1,700 characters
    }
    saveRun(runDir(runId), manifest);
    const batch = await triage.nextBatch(runId);
    assert.ok(encodedSize(batch) <= responseBytes());
    assert.ok(batch.items.length >= 5 && batch.items.length < 25);
    assert.equal(batch.remaining, 25);
    const result = await triage.recordScores(runId, revision, [{ uid: "pubmed:999", score: 3 }]);
    assert.equal(result.rejected[0].error, "not waiting for triage");
    await assert.rejects(triage.recordScores(runId, revision + 1, [{ uid: "pubmed:1", score: 3 }]), valueError(/revision/));
  });

  test("test_new_criteria_need_new_triage", async () => {
    const [runId] = await setUp();
    await triageAll(runId, {});
    assert.ok(!triage.needed(manifestOf(runId)));
    await screening.setCriteria(runId, ["medical students"], [], { replace: true });
    assert.ok(triage.needed(manifestOf(runId)));
  });
});

describe("BatchTransportTests", () => {
  test("test_the_measured_size_is_the_text_the_client_receives", async () => {
    const korean = "환자와 의사의 공동 의사결정에 관한 연구입니다. ".repeat(60);
    const long = "Communication training for medical students. ".repeat(120);
    const records = Array.from({ length: 10 }, (_, n) => record(n, { abstract: n % 2 ? korean : long }));
    const runId = makeRun(c, records, { include: false, runId: "ab".repeat(16) });
    await screening.setCriteria(runId, ["communication training"], []);
    const client = makeServer(definition());
    const result = await client.callTool("next_screening_batch", { run_id: runId, batch_size: 10 }) as any;
    assert.ok(!result.isError);
    const text = result.content.filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n");
    assert.equal(Buffer.byteLength(text, "utf8"), encodedSize(result.structuredContent));
    assert.ok(Buffer.byteLength(text, "utf8") <= responseBytes());
  });
});

// Comparisons with Python 0.4.0 for the pure functions.

const answer = (f: () => unknown): Record<string, any> => {
  try {
    return { value: JSON.parse(JSON.stringify(f())) };
  } catch (error) {
    return { error: (error as { pyType?: string }).pyType ?? (error as Error).name, message: (error as Error).message };
  }
};

test("oracle: criteria codes, criteria normalization and decision checks answer as Python", () => {
  const criteria: unknown[] = [
    { include: ["a", "b"], exclude: ["c"] }, { include: [], exclude: ["x", "y"] }, null, { include: null }, {},
  ];
  const normalized: [string[], string[]][] = [
    [["  communication   training ", " "], ["veterinary\n students"]], [[" "], [""]], [[], ["x"]],
  ];
  const codes = { I1: "language models", E1: "benchmarks" };
  const title = "Communication training with language models";
  const abstract = "Medical students practised shared decision making with a chatbot.";
  const decisions: [string, string, string, Record<string, any>][] = [
    ["include", "per criteria", "MEDICAL STUDENTS practised  shared decision making", {}],
    ["include", "per criteria", "not in the record", {}],
    ["include", " ", "x", {}],
    ["maybe", "x", "x", {}],
    ["exclude", "benchmark", title, { needs_criterion: true }],
    ["exclude", "benchmark", title, { criterion: "E7", codes, needs_criterion: true }],
    ["exclude", "benchmark", title, { criterion: "E1", codes }],
    ["exclude", "benchmark", title, { criterion: "I1" }],
    ["uncertain", "Ambiguous case for researcher review", "", {}],
    ["uncertain", "Abstract does not say whether the veterinary trainees are students", "", {}],
    ["uncertain", "Unklar, ob die Studierenden ein Sprachmodell nutzten", "", {}],
    ["uncertain", "환자 결정 보조 여부 불명확 연구", "", {}],
    ["include", "per criteria", "", {}],
    ["include", "per criteria", "with a ‘chatbot’", {}],
  ];
  const cases: PyCase[] = [
    ...criteria.map(value => ({ call: "med_lit_mcp.screening.criterion_codes", args: [value] })),
    ...normalized.map(([include, exclude]) => ({ call: "med_lit_mcp.screening.normalize_criteria", args: [include, exclude] })),
    ...decisions.map(([decision, reason, evidence, kwargs]) => ({
      call: "med_lit_mcp.screening.validate_decision", args: [decision, reason, evidence, title, abstract], kwargs,
    })),
  ];
  const ours = [
    ...criteria.map(value => answer(() => screening.criterionCodes(value as any))),
    ...normalized.map(([include, exclude]) => answer(() => screening.normalizeCriteria(include, exclude))),
    ...decisions.map(([decision, reason, evidence, kwargs]) => answer(() => screening.validateDecision(
      decision, reason, evidence, title, abstract,
      { criterion: kwargs.criterion, codes: kwargs.codes, needsCriterion: kwargs.needs_criterion },
    ))),
  ];
  const theirs = py(cases);
  ours.forEach((value, index) => assert.deepEqual(value, theirs[index], JSON.stringify(cases[index])));
});
