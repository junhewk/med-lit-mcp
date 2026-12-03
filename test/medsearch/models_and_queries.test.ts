import assert from "node:assert/strict";
import { test } from "node:test";
import { ConceptBlock, ConceptGroup, QueryDegradation, Question, SearchFilters, SourceStrategy, Strategy, ValidationError } from "../../src/medsearch/models.ts";
import { compileStrategy } from "../../src/medsearch/query.ts";
import { PyException, repr } from "../../src/compat/py.ts";
import { pyFloat } from "../../src/compat/json.ts";
import { VERSION } from "../../src/version.ts";
import { pyCall } from "../oracle.ts";
import { modelExpr, picoQuestion, plain, pyExpression, useSearchCase } from "./helpers.ts";

useSearchCase();
const allSources = ["pubmed", "pmc", "openalex", "semantic-scholar", "scopus"];

test("test_question_validation_requires_framework_components", () => {
  assert.throws(() => Question.fromDict({ schema_version: "1", framework: "PICO", question: "Question", components: { population: { text: "adults" } } }), { name: "ValidationError", message: /components.intervention/ });
});
test("test_v1_question_is_upgraded_to_one_group_per_component", () => {
  const question = picoQuestion();
  assert.equal(question.schema_version, "2");
  assert.equal(question.migrated_from_schema, "1");
  assert.equal(question.components.population.groups[0].label, "population");
  assert.equal(question.toDict().components.population.groups[0].text, "adults with type 2 diabetes");
});
test("test_v2_rejects_empty_groups_and_duplicate_labels", () => {
  const base: any = { schema_version: "2", framework: "PCC", question: "Question", components: { population: { groups: [] }, concept: { groups: [{ label: "technology", text: "large language models" }] } } };
  assert.throws(() => Question.fromDict(base), /non-empty/);
  base.components.population.groups = [{ label: "Learners", text: "medical students" }, { label: "learners", text: "undergraduates" }];
  assert.throws(() => Question.fromDict(base), /labels must be unique/);
});
test("test_question_rejects_unknown_source_and_bad_date", () => {
  const payload = picoQuestion().toDict();
  payload.sources = ["google-scholar"];
  assert.throws(() => Question.fromDict(payload), /unsupported sources/);
  const badDate = picoQuestion().toDict();
  badDate.filters.from_date = "08/08/2026";
  assert.throws(() => Question.fromDict(badDate), /YYYY-MM-DD/);
});
test("test_pico_query_golden_dialects", () => {
  const strategy = compileStrategy(picoQuestion(), { mode: "review", limitPerSource: 100, sources: allSources });
  const pubmed = strategy.strategies.pubmed;
  for (const text of ['"Diabetes Mellitus, Type 2"[Mesh]', '"continuous glucose monitoring"[tiab]', '"2020-01-01"[Date - Publication]', '"english"[Language]']) assert.ok(pubmed.query.includes(text));
  assert.ok(!pubmed.query.includes("glycated hemoglobin"));
  assert.ok(pubmed.precision_query!.includes("glycated hemoglobin"));
  assert.equal(strategy.strategies.pmc.request_parameters.db, "pmc");
  assert.equal(strategy.strategies.openalex.request_parameters.filter, "from_publication_date:2020-01-01,to_publication_date:2026-08-08,language:en");
  assert.equal(strategy.strategies["semantic-scholar"].request_parameters.publicationDateOrYear, "2020-01-01:2026-08-08");
  assert.equal(strategy.strategies["semantic-scholar"].request_parameters.endpoint, "bulk");
  assert.ok(strategy.strategies["semantic-scholar"].query.includes(" + "));
  const scopus = strategy.strategies.scopus;
  assert.ok(scopus.query.startsWith("TITLE-ABS-KEY("));
  for (const text of ["PUBYEAR AFT 2019", "PUBYEAR BEF 2027", "LANGUAGE(english)"]) assert.ok(scopus.query.includes(text));
  assert.equal(scopus.request_parameters.view, "COMPLETE");
  assert.ok(!pubmed.query.includes("NOT preprint"));
});
test("test_preprints_are_excluded_in_each_dialect", () => {
  const question = picoQuestion();
  question.filters.exclude_preprints = true;
  question.filters.to_date = null;
  const parts = compileStrategy(question, { mode: "review", limitPerSource: 100, sources: allSources }).strategies;
  assert.ok(parts.pubmed.query.endsWith(" NOT preprint[pt]"));
  assert.ok(parts.pmc.query.endsWith(" NOT preprint[filter]"));
  assert.ok(parts.pmc.precision_query!.endsWith(" NOT preprint[filter]"));
  assert.ok(parts.openalex.request_parameters.filter.includes("type:!preprint"));
  assert.equal(parts["semantic-scholar"].request_parameters.publicationDateOrYear, "2020-01-01:");
  for (const source of ["semantic-scholar", "scopus"]) assert.ok(parts[source].degradations.some(d => d.feature === "preprint_filter"));
  assert.ok(Question.fromDict(question.toDict()).filters.exclude_preprints);
});
test("test_precision_selection_and_round_trip", () => {
  const strategy = compileStrategy(picoQuestion(), { mode: "review", limitPerSource: "all", sources: ["pubmed"], variants: { pubmed: "precision" } });
  assert.equal(strategy.strategies.pubmed.selected_variant, "precision");
  assert.equal(strategy.strategies.pubmed.selectedQuery, strategy.strategies.pubmed.precision_query);
  assert.deepEqual(Strategy.fromDict(strategy.toDict()).toDict(), strategy.toDict());
});
test("test_semantic_scholar_all_uses_bulk_boolean_dialect", () => {
  const source = compileStrategy(picoQuestion(), { mode: "review", limitPerSource: "all", sources: ["semantic-scholar"] }).strategies["semantic-scholar"];
  assert.equal(source.request_parameters.endpoint, "bulk");
  assert.ok(source.query.includes(" + "));
  assert.ok(source.query.includes(" | "));
});

function pccQuestion(): Question {
  return Question.fromDict({ schema_version: "2", framework: "PCC", question: "Use of LLMs in communication education", components: { population: { groups: [{ label: "learners", text: "medical students" }] }, concept: { groups: [{ label: "technology", text: "large language models", synonyms: ["generative artificial intelligence"], resolved_mesh: ["Artificial Intelligence"] }, { label: "training focus", text: "communication skills training", synonyms: ["clinical communication training"] }] }, context: { groups: [{ label: "setting", text: "undergraduate medical education" }] } } });
}
test("test_pcc_default_excludes_context_but_preserves_precision_variant", () => {
  const parts = compileStrategy(pccQuestion(), { mode: "quick", limitPerSource: 20, sources: ["pubmed", "scopus"] }).strategies;
  assert.ok(parts.pubmed.query.includes('"large language models"[tiab]'));
  assert.ok(parts.pubmed.query.includes('"communication skills training"[tiab]'));
  assert.ok(!parts.pubmed.query.includes("undergraduate medical education"));
  assert.ok(parts.pubmed.precision_query!.includes("undergraduate medical education"));
  assert.ok(parts.scopus.query.includes('"Artificial Intelligence"'));
  assert.ok(parts.scopus.query.includes("communication skills training"));
  assert.ok(!parts.scopus.query.includes("undergraduate medical education"));
});
test("test_review_supports_per_source_variants_and_selected_request_parameters", () => {
  const parts = compileStrategy(picoQuestion(), { mode: "review", limitPerSource: 10, sources: ["pubmed", "openalex"], variants: { openalex: "precision" } }).strategies;
  assert.equal(parts.pubmed.selected_variant, "sensitivity");
  assert.equal(parts.openalex.selected_variant, "precision");
  assert.equal(parts.openalex.request_parameters.search, parts.openalex.precision_query);
});
test("test_quick_semantic_scholar_records_boolean_group_degradation", () => {
  const source = compileStrategy(picoQuestion(), { mode: "quick", limitPerSource: 20, sources: ["semantic-scholar"] }).strategies["semantic-scholar"];
  assert.equal(source.request_parameters.endpoint, "relevance");
  assert.ok(source.degradations.some(d => d.feature === "boolean_groups"));
});

test("test_query_compilation_python_comparisons", () => {
  const questions = [picoQuestion(), pccQuestion()];
  const escaping = pccQuestion();
  escaping.components.concept.groups[0].text = 'alpha "quoted" \\ path\u001c Straße';
  escaping.filters.exclude_preprints = true;
  escaping.filters.from_date = "2026-07-01";
  escaping.filters.languages = ["eng", "kor", "ger", "English"];
  escaping.filters.publication_types = ["Systematic Review"];
  questions.push(Question.fromDict(escaping.toDict()));
  for (const question of questions) for (const mode of ["quick", "review"]) for (const limit of [20, 1001, "all"]) {
    const variants = { pubmed: "precision", openalex: "precision", scopus: "precision" };
    const strategy = compileStrategy(question, { mode, limitPerSource: limit, sources: allSources, variants });
    const expected = pyCall([pyExpression(`(lambda s: {k: v for k, v in s.to_dict().items() if k not in ('created_at', 'tool_version')})(__import__('med_lit_mcp.medsearch.query', fromlist=['compile_strategy']).compile_strategy(${modelExpr(question.toDict())}, mode=${repr(mode)}, limit_per_source=${repr(limit)}, sources=${repr(allSources)}, variants=${repr(variants)}))`)])[0];
    const value = strategy.toDict();
    assert.equal(value.tool_version, VERSION);
    delete value.created_at;
    delete value.tool_version;
    assert.deepEqual({ value: plain(value) }, expected);
  }
});

test("test_model_validation_python_comparisons", () => {
  const good = picoQuestion().toDict();
  const payloads: any[] = [null, [], {}, { ...good, schema_version: 9 }, { ...good, schema_version: null }, { ...good, framework: "other" }, { ...good, question: "\u001c\u0085" }, { ...good, question: null }, { ...good, components: [] }, { ...good, sources: "pubmed" }, { ...good, sources: ["PUBMED", "PubMed", "SCOPUS"] }, { ...good, filters: { exclude_preprints: "yes" } }, { ...good, filters: { from_date: 20200101 } }];
  for (const date of ["2020-02-29", "20200229", "2020-W01-1", "2020W011", "2021-W53-1", "2026-02-30", "0001-01-01", " 2020-01-01 "]) payloads.push({ ...good, filters: { from_date: date } });
  const group = { label: "Straße", text: "\u001calpha\u0085 beta\u001f", synonyms: ["STRASSE", "Straße", "Σ", "ς", "\u001c"] };
  payloads.push({ ...good, components: { ...good.components, population: { groups: [group] } } });
  for (const payload of payloads) {
    const expected = pyCall([pyExpression(`${modelExpr(payload)}.to_dict()`)])[0];
    let actual: any;
    try { actual = { value: Question.fromDict(payload).toDict() }; }
    catch (error) { assert.ok(error instanceof ValidationError); actual = { error: error.pyType, message: error.message }; }
    assert.deepEqual(actual, expected);
  }
});

test("test_strategy_and_component_validation_match_python", () => {
  const source = { source: "pubmed", query: "term" };
  const strategy = compileStrategy(picoQuestion(), { mode: "review", limitPerSource: 20, sources: ["pubmed"] }).toDict();
  strategy.created_at = "2026-08-08T00:00:00+00:00";
  const cases: { expression: string; actual: () => any }[] = [];
  const module = "__import__('med_lit_mcp.medsearch.models', fromlist=['SourceStrategy'])";
  for (const payload of [null, [], {}, { ...source, source: "bad" }, { ...source, selected_variant: "bad" }, { ...source, query: " " }, { ...source, selected_variant: "precision" }, { ...source, selected_variant: "precision", precision_query: "  refined  " }, { ...source, request_parameters: [["term", "a"], ["x", 1]] }, { ...source, request_parameters: "abc" }, { ...source, request_parameters: 1 }, { ...source, request_parameters: [1] }, { ...source, degradations: { feature: "text" } }, { ...source, degradations: 1 }, { ...source, degradations: [{ feature: "vocab", reason: "reason", fallback: "  text  " }] }]) cases.push({ expression: `${module}.SourceStrategy.from_dict(${repr(payload)}).to_dict()`, actual: () => SourceStrategy.fromDict(payload).toDict() });
  for (const payload of [null, [], {}, { ...strategy, schema_version: "1" }, { ...strategy, mode: "bad" }, { ...strategy, limit_per_source: true }, { ...strategy, limit_per_source: pyFloat(1) }, { ...strategy, strategies: [] }, { ...strategy, strategies: 1 }, { ...strategy, strategies: [["pubmed", source]] }]) cases.push({ expression: `${module}.Strategy.from_dict(${repr(payload)}).to_dict()`, actual: () => Strategy.fromDict(payload).toDict() });
  for (const payload of [null, [], { exclude_preprints: 1 }, { from_date: "2026-02-29" }, { from_date: "2026-09-01", to_date: "2026-01-01" }, { languages: [" English ", "ENGLISH", "kor"] }]) cases.push({ expression: `${module}.SearchFilters.from_dict(${repr(payload)}).to_dict()`, actual: () => SearchFilters.fromDict(payload).toDict() });
  for (const payload of [null, {}, { label: "", text: "x" }, { label: "name", text: null }, { label: "name", text: "term", synonyms: [1] }]) cases.push({ expression: `${module}.ConceptGroup.from_dict(${repr(payload)}, 'group').to_dict()`, actual: () => ConceptGroup.fromDict(payload, "group").toDict() });
  for (const payload of [null, {}, { feature: "a", reason: "b", fallback: "c" }]) cases.push({ expression: `${module}.QueryDegradation.from_dict(${repr(payload)}, 'degradation').to_dict()`, actual: () => QueryDegradation.fromDict(payload, "degradation").toDict() });
  cases.push({ expression: `${module}.ConceptBlock.from_dict([], 'population', schema_version='2').to_dict()`, actual: () => ConceptBlock.fromDict([], "population", { schemaVersion: "2" }).toDict() });
  const expected = pyCall(cases.map(item => pyExpression(item.expression)));
  cases.forEach((item, index) => {
    let actual: any;
    try { actual = { value: plain(item.actual()) }; }
    catch (error) { assert.ok(error instanceof PyException); actual = { error: error.pyType, message: error.message }; }
    assert.deepEqual(actual, expected[index], item.expression);
  });
});
