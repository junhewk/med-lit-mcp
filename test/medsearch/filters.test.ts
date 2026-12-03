import assert from "node:assert/strict";
import { test } from "node:test";
import { Question, languageCode, languageName } from "../../src/medsearch/models.ts";
import { passesFilters } from "../../src/medsearch/orchestrator.ts";
import { compileStrategy } from "../../src/medsearch/query.ts";
import { useSearchCase } from "./helpers.ts";

useSearchCase();
function strategyWith(filters: Record<string, any> = {}) {
  const question = Question.fromDict({ schema_version: "2", framework: "PICO", question: "A question", components: { population: { groups: [{ label: "p", text: "adults" }] }, intervention: { groups: [{ label: "i", text: "aspirin" }] } }, filters });
  return compileStrategy(question, { mode: "quick", limitPerSource: 10, sources: ["pubmed"] });
}

for (const [value, expected] of [["english", "en"], ["English", "en"], ["ENGLISH", "en"], ["en", "en"], ["eng", "en"], ["ger", "de"], ["deu", "de"], ["german", "de"], ["fre", "fr"], ["fra", "fr"], ["chi", "zh"], ["zho", "zh"], ["dut", "nl"], ["kor", "ko"], ["und", ""], ["mul", ""], ["klingon", "klingon"]]) {
  test(`test_language_code_normalizes_every_dialect[${value}-${expected}]`, () => { assert.equal(languageCode(value), expected); });
}
for (const [language, retained] of [["eng", true], ["en", true], ["English", true], [null, true], ["", true], ["und", true], ["ger", false], ["fr", false]] as const) {
  test(`test_language_filter_matches_across_provider_dialects[${language}-${retained}]`, () => {
    assert.equal(passesFilters({ language, publication_types: [] }, strategyWith({ languages: ["english"] })), retained);
  });
}
test("test_language_filter_accepts_a_three_letter_request", () => {
  const strategy = strategyWith({ languages: ["kor"] });
  assert.equal(passesFilters({ language: "kor" }, strategy), true);
  assert.equal(passesFilters({ language: "ko" }, strategy), true);
  assert.equal(passesFilters({ language: "eng" }, strategy), false);
});
test("test_no_language_filter_retains_every_record", () => {
  for (const language of ["eng", "ger", null, "und"]) assert.equal(passesFilters({ language }, strategyWith()), true);
});
for (const [types, retained] of [[["Randomized Controlled Trial"], true], [["Systematic Review", "Journal Article"], true], [["Journal Article"], false], [[], true]] as [string[], boolean][]) {
  test(`test_publication_type_filter[${types.join(",")}-${retained}]`, () => {
    assert.equal(passesFilters({ publication_types: types }, strategyWith({ publication_types: ["Randomized Controlled Trial", "Systematic Review"] })), retained);
  });
}
test("test_filters_compose", () => {
  const strategy = strategyWith({ languages: ["english"], publication_types: ["Systematic Review"] });
  assert.equal(passesFilters({ language: "eng", publication_types: ["Systematic Review"] }, strategy), true);
  assert.equal(passesFilters({ language: "ger", publication_types: ["Systematic Review"] }, strategy), false);
  assert.equal(passesFilters({ language: "eng", publication_types: ["Editorial"] }, strategy), false);
});
for (const [supplied, expected] of [["english", "english"], ["English", "english"], ["eng", "english"], ["en", "english"], ["ger", "german"], ["de", "german"], ["kor", "korean"], ["ko", "korean"]]) {
  test(`test_language_name_expands_codes_for_pubmed[${supplied}-${expected}]`, () => { assert.equal(languageName(supplied), expected); });
}
for (const supplied of ["english", "English", "eng", "en"]) {
  test(`test_pubmed_query_always_uses_the_full_language_name[${supplied}]`, () => {
    const query = strategyWith({ languages: [supplied] }).strategies.pubmed.query;
    assert.ok(query.includes('"english"[Language]'));
    assert.ok(!query.includes('"eng"[Language]'));
    assert.ok(!query.includes('"en"[Language]'));
  });
}
test("test_a_language_code_survives_the_whole_round_trip", () => {
  const strategy = strategyWith({ languages: ["eng"] });
  assert.ok(strategy.strategies.pubmed.query.includes('"english"[Language]'));
  assert.equal(passesFilters({ language: "eng" }, strategy), true);
});
test("test_preprints_and_scopus_dates_are_filtered_client_side", () => {
  const question = strategyWith({ from_date: "2026-07-01", exclude_preprints: true }).question;
  const strategy = compileStrategy(question, { mode: "quick", limitPerSource: 10, sources: ["pubmed", "scopus"] });
  assert.equal(passesFilters({ source: "pubmed", journal: "medRxiv" }, strategy), false);
  assert.equal(passesFilters({ source: "pubmed", doi: "10.64898/2026.09.18.1" }, strategy), false);
  assert.equal(passesFilters({ source: "scopus", publication_date: "2026-03-01" }, strategy), false);
  assert.equal(passesFilters({ source: "scopus", publication_date: "2027-01-01" }, strategy), true);
  assert.equal(passesFilters({ source: "pubmed", publication_date: "2026-03-01" }, strategy), true);
});
