import assert from "node:assert/strict";
import { test } from "node:test";
import { Question } from "../../src/medsearch/models.ts";
import { citationScore, deduplicate, evidenceScore, rankRecords, recencyScore, relevanceScore } from "../../src/medsearch/ranking.ts";
import { pyRound, repr } from "../../src/compat/py.ts";
import { dumps } from "../../src/compat/json.ts";
import { pyCall } from "../oracle.ts";
import { modelExpr, plain, pyExpression, useSearchCase } from "./helpers.ts";

useSearchCase();
function question(framework = "PICO"): Question {
  const components = framework === "PICO" ? { population: { text: "adults with diabetes", synonyms: ["T2DM"] }, intervention: { text: "continuous glucose monitoring", synonyms: ["CGM"] }, outcome: { text: "glycated hemoglobin", synonyms: ["HbA1c"] } } : { population: { text: "medical students" }, concept: { text: "large language models", synonyms: ["LLM"] }, context: { text: "communication training" } };
  return Question.fromDict({ schema_version: "1", framework, question: "test question", components });
}
export function record(updates: Record<string, any> = {}): Record<string, any> {
  return { source: "pubmed", source_id: "1", source_rank: 1, title: "Randomized trial of continuous glucose monitoring in adults with T2DM", abstract: "CGM improved HbA1c.", authors: ["A Author"], journal: "Example Journal", publication_date: "2024-01-01", year: "2024", doi: "10.1000/example", pmid: "123", pmcid: null, citation_count: 10, url: "https://example.org", publication_types: ["Randomized Controlled Trial"], mesh_terms: [], language: "English", ...updates };
}
test("test_deduplicate_by_doi_preserves_source_records", () => {
  const other = record({ source: "openalex", source_id: "W1", source_rank: 3, pmid: null, abstract: "A longer abstract about CGM and HbA1c in adults with diabetes.", citation_count: 25 });
  const merged = deduplicate([record(), other]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].sources, ["pubmed", "openalex"]);
  assert.equal(merged[0].source_records.length, 2);
  assert.equal(merged[0].citation_count, 25);
});
test("test_deduplicate_uses_pmid_pmc_crosswalk_when_doi_missing", () => {
  assert.equal(deduplicate([record({ doi: null, pmid: "999", pmcid: null }), record({ source: "pmc", source_id: "PMC7", doi: null, pmid: "999", pmcid: "PMC7" })]).length, 1);
});
test("test_deduplicate_merges_transitive_identifier_bridge", () => {
  const merged = deduplicate([record({ pmid: null, pmcid: null }), record({ doi: null, pmid: "999", pmcid: null }), record({ source: "pmc", source_id: "PMC7", doi: "10.1000/example", pmid: "999" })]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].source_records.length, 3);
});
test("test_title_fallback_does_not_merge_conflicting_strong_identifiers", () => {
  assert.equal(deduplicate([record({ doi: "10.1/first", pmid: null }), record({ doi: "10.1/second", pmid: null })]).length, 2);
});
test("test_scoring_components_and_no_journal_bonus", () => {
  const ranked = rankRecords([record({ journal: "New England Journal of Medicine" }), record({ source_id: "2", doi: "10.1000/other", pmid: "124", journal: "Unknown Journal" })], question(), { today: "2026-01-01" });
  assert.equal(ranked[0].ranking.version, "mdr-v2-grouped");
  assert.equal(ranked[0].ranking.evidence_category, "II");
  assert.equal(Number(ranked[0].ranking.composite_score), Number(ranked[1].ranking.composite_score));
  assert.ok(!Object.hasOwn(ranked[0].ranking, "journal"));
});
test("test_component_formula_regressions", () => {
  assert.deepEqual(plain(evidenceScore(record({ publication_types: ["Systematic Review"] }))), ["I", 1.0]);
  assert.equal(Number(pyRound(citationScore(999), 6)), 1.0);
  assert.equal(Number(pyRound(recencyScore("2023-01-01", { halfLifeYears: 3, today: "2026-01-01" }), 3)), 0.5);
});
test("test_compound_concept_uses_weakest_required_group", () => {
  const compound = Question.fromDict({ schema_version: "2", framework: "PCC", question: "LLMs for communication training in medical students", components: { population: { groups: [{ label: "learners", text: "medical students" }] }, concept: { groups: [{ label: "technology", text: "large language models" }, { label: "training focus", text: "communication skills training" }] } } });
  const partial = record({ title: "Large language models for medical students", abstract: "Artificial intelligence in medical education." });
  const complete = record({ title: "Large language models for communication skills training", abstract: "Communication skills training for medical students." });
  assert.ok(relevanceScore(complete, compound) > relevanceScore(partial, compound));
  const ranked = rankRecords([partial, complete], compound, { today: "2026-01-01" });
  assert.equal(Number(ranked[0].ranking.group_relevance["concept.training focus"]), 1.0);
});
test("test_ranking_is_reproducible_for_a_fixed_as_of_date", () => {
  const records = [record(), record({ doi: "10.1000/other", title: "Cohort study of CGM in T2DM adults" })];
  const first = rankRecords(records, question(), { today: "2026-01-15" });
  assert.deepEqual(first, rankRecords(records, question(), { today: "2026-01-15" }));
  assert.deepEqual([...new Set(first.map(item => item.ranking.ranked_as_of))], ["2026-01-15"]);
});
test("test_ranking_as_of_date_drives_recency_not_the_wall_clock", () => {
  const early = rankRecords([record()], question(), { today: "2025-01-01" });
  const late = rankRecords([record()], question(), { today: "2026-01-01" });
  assert.ok(early[0].ranking.recency_score > late[0].ranking.recency_score);
  assert.notEqual(early[0].ranking.composite_score, late[0].ranking.composite_score);
});
test("test_partial_matches_ignore_words_shared_with_other_components", () => {
  const compared = Question.fromDict({ schema_version: "1", framework: "PICO", question: "CGM versus capillary testing", components: { population: { text: "type 2 diabetes" }, intervention: { text: "continuous glucose monitoring" }, comparison: { text: "capillary glucose monitoring" }, outcome: { text: "HbA1c" } } });
  const cgmOnly = record({ title: "Continuous glucose monitoring in type 2 diabetes", abstract: "HbA1c fell." });
  const withComparator = record({ title: cgmOnly.title, abstract: "Compared with capillary testing, HbA1c fell." });
  const ranked = Object.fromEntries(rankRecords([cgmOnly, withComparator], compared, { today: "2026-01-01" }).map(item => [item.title + item.abstract, item.ranking.group_relevance]));
  assert.equal(Number(ranked[cgmOnly.title + cgmOnly.abstract]["comparison.comparison"]), 0.0);
  assert.equal(Number(ranked[withComparator.title + withComparator.abstract]["comparison.comparison"]), 1.0);
});

test("test_ranking_and_deduplication_python_comparisons", () => {
  const sets = [[], [record()], [record({ doi: null, pmid: null }), record({ doi: null, pmid: null, source: "pmc", source_id: "PMC1" })], [record({ pmid: null }), record({ doi: null, pmid: "999" }), record({ source: "pmc", pmid: "999", abstract: "A much longer abstract about a study.", citation_count: "25" })], [record({ doi: "10.1/first", pmid: null }), record({ doi: "10.1/second", pmid: null }), record({ doi: null, pmid: null })], [record({ title: "Straße trial", pmid: "PMID:１２３", pmcid: "pmc42", doi: "HTTPS://DX.DOI.ORG/10.1/TEST" }), record({ title: "STRASSE trial", doi: "10.1/test", pmid: null })]];
  const cases = sets.map(records => ({ call: "med_lit_mcp.medsearch.ranking.deduplicate", args: [records] }));
  const expected = pyCall(cases);
  sets.forEach((records, index) => assert.deepEqual({ value: deduplicate(records) }, expected[index]));
  const records = [record(), record({ title: "Medical students use large language models for communication training", publication_types: ["Systematic Review"], citation_count: 999 }), record({ title: "Unrelated letter", abstract: null, publication_date: "unknown", citation_count: 0 }), record({ title: "CGM cohort in T2DM", citation_count: 1, publication_date: "2024-2-9" })];
  for (const q of [question(), question("PCC")]) {
    const expected = pyCall([pyExpression(`__import__('json').dumps(__import__('med_lit_mcp.medsearch.ranking', fromlist=['rank_records']).rank_records(${repr(records)}, ${modelExpr(q.toDict())}, today=__import__('datetime').date(2026, 1, 15)), ensure_ascii=False, sort_keys=True)`)])[0];
    assert.deepEqual({ value: dumps(rankRecords(records, q, { today: "2026-01-15" }), { ensureAscii: false, sortKeys: true }) }, expected);
  }
});
test("test_scoring_edge_cases_python_comparisons", () => {
  const counts = [null, 0, -5, 1, 10, 999, 1000, "12", "invalid", [], true];
  const answers = pyCall(counts.map(value => ({ call: "med_lit_mcp.medsearch.ranking.citation_score", args: [value] })));
  counts.forEach((value, index) => assert.deepEqual({ value: Number(citationScore(value)) }, answers[index]));
  const dates = [null, "", "2026", "2026-1", "2026-1-2", "0001-01-01", "2024-02-30", "2030-01-01", "2000-01-01"];
  const expected = pyCall(dates.map(value => pyExpression(`__import__('med_lit_mcp.medsearch.ranking', fromlist=['recency_score']).recency_score(${repr(value)}, half_life_years=3, today=__import__('datetime').date(2026, 1, 1))`)));
  dates.forEach((value, index) => {
    const answer = expected[index];
    assert.ok("value" in answer);
    assert.ok(Math.abs(Number(recencyScore(value, { halfLifeYears: 3, today: "2026-01-01" })) - answer.value) < 1e-15);
  });
});
