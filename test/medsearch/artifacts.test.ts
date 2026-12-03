import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { RunStore, canonicalJson, confirmationToken, preflightDigest, questionSlug, strategyDigest } from "../../src/medsearch/artifacts.ts";
import { Credentials } from "../../src/medsearch/config.ts";
import { HttpSession } from "../../src/medsearch/http.ts";
import { Question } from "../../src/medsearch/models.ts";
import { executeSearch, hooks, preflight } from "../../src/medsearch/orchestrator.ts";
import { Page } from "../../src/medsearch/providers.ts";
import { compileStrategy } from "../../src/medsearch/query.ts";
import { deepcopy, repr } from "../../src/compat/py.ts";
import { pyFloat } from "../../src/compat/json.ts";
import { pyCall } from "../oracle.ts";
import { picoQuestion, pyExpression, useSearchCase } from "./helpers.ts";

const c = useSearchCase();
test("test_artifact_bytes_match_python_for_complete_search", async t => {
  const timestamp = Date.parse("2026-08-08T12:34:56.123Z");
  t.mock.timers.enable({ apis: ["Date"], now: timestamp });
  const question = Question.fromDict({ schema_version: "2", framework: "PCC", question: "언어 모델 — café review", components: { population: { groups: [{ label: "learners", text: "medical students" }] }, concept: { groups: [{ label: "technology", text: "large language models", synonyms: ["LLM"] }] } }, filters: { languages: ["english"] } });
  const strategy = compileStrategy(question, { mode: "review", limitPerSource: "all", sources: ["pubmed", "openalex"] });
  strategy.created_at = "2026-08-08T12:34:56.123000+00:00";
  const rows: Record<string, Record<string, any>[]> = {
    pubmed: [{ source: "pubmed", source_id: "123", title: "Large language models in medical students", abstract: "LLM communication training", authors: ["김 Author"], publication_date: "2025-01-01", year: "2025", pmid: "123", doi: "10.1/ABC", citation_count: 0, language: "eng", publication_types: ["Systematic Review"] }, { source: "pubmed", source_id: "124", title: "German record", language: "ger" }],
    openalex: [{ source: "openalex", source_id: "W1", title: "Large language models in medical students", abstract: "Longer LLM communication training abstract", authors: ["A", "B"], publication_date: "2025-01-01", year: "2025", pmid: null, doi: "https://doi.org/10.1/abc", citation_count: 999, language: "en", publication_types: ["review"] }],
  };
  const env = { NCBI_EMAIL: "tester@example.org", OPENALEX_API_KEY: "secret-openalex" };
  const expected = pyCall([pyExpression(`__import__('runpy').run_path('test/medsearch/oracle-fixtures.py')['artifact_bundle'](${repr(strategy.toDict())}, ${repr(rows)}, ${repr(env)})`)])[0];
  hooks.providerFor = source => ({ page_size: 1, count: async () => rows[source].length, fetchPage: async (_strategy, cursor) => {
    const position = Number(cursor || 0);
    const records = rows[source];
    return position >= records.length ? new Page([], null, records.length) : new Page([deepcopy(records[position])], position + 1 < records.length ? position + 1 : null, records.length);
  } });
  const credentials = Credentials.fromEnv(env);
  const store = new RunStore(path.join(c.root, "run"));
  const session = new HttpSession();
  const checked = await preflight(strategy, session, credentials);
  store.writeJson("preflight.json", checked);
  await executeSearch(strategy, store, session, credentials, checked);
  const values: Record<string, string> = {};
  for (const entry of fs.readdirSync(store.path, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      values[path.relative(store.path, file).split(path.sep).join("/")] = fs.readFileSync(file, "utf8");
    }
  }
  assert.deepEqual({ value: values }, expected);
});
test("test_artifact_serialization_and_digests_match_python", () => {
  const strategy = compileStrategy(picoQuestion(), { mode: "review", limitPerSource: 20, sources: ["pubmed"] });
  strategy.created_at = "2026-08-08T00:00:00+00:00";
  const payload = strategy.toDict();
  const module = "__import__('med_lit_mcp.medsearch.artifacts', fromlist=['strategy_digest'])";
  const restored = `__import__('med_lit_mcp.medsearch.models', fromlist=['Strategy']).Strategy.from_dict(${repr(payload)})`;
  assert.deepEqual({ value: strategyDigest(strategy) }, pyCall([pyExpression(`${module}.strategy_digest(${restored})`)])[0]);
  assert.deepEqual({ value: confirmationToken(strategy, { pubmed: 42 }) }, pyCall([pyExpression(`${module}.confirmation_token(${restored}, {'pubmed': 42})`)])[0]);
  const value = { z: "한글", a: [pyFloat(1), pyFloat(0), 1, null], "😀": "é" };
  assert.deepEqual({ value: canonicalJson(value) }, pyCall([pyExpression(`${module}.canonical_json(${repr(value)})`)])[0]);
  const preflight = { schema_version: "2", sources: { pubmed: { count: 42 } }, preflight_digest: "ignored" };
  assert.deepEqual({ value: preflightDigest(preflight) }, pyCall([{ call: "med_lit_mcp.medsearch.artifacts.preflight_digest", args: [preflight] }])[0]);
});
test("test_question_slugs_match_python", () => {
  const questions = ["Café résumé — Straße", "한국어 질문", "中文？", "!!!", "  ", "a".repeat(47) + "--b", "Äspirin in patients / adults", "A\ufe0fB", "a\u0903b"];
  const expected = pyCall(questions.map(question => ({ call: "med_lit_mcp.medsearch.artifacts.question_slug", args: [question] })));
  questions.forEach((question, index) => assert.deepEqual({ value: questionSlug(question) }, expected[index]));
});
