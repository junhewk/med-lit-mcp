/**
 * tests/test_matching.py, ported one for one, plus comparisons with Python 0.4.0 through
 * test/oracle.ts: fold, name keys, tokens, verbatim checks, acronyms, similarity and candidates.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cpCompare, dumps, PyFloat } from "../src/compat/json.ts";
import {
  acronymMatches, AliasScanner, candidates, containsVerbatim, contentTokens, findAcronymDefinitions,
  fold, initials, keyTokens, looksLikeAcronym, nameKey, similarity, splitAcronym, trigrams,
} from "../src/matching.ts";
import { pyCall, type PyAnswer } from "./oracle.ts";

const num = (x: unknown): any => (x instanceof PyFloat ? x.value : x);
const ok = (a: PyAnswer): any => {
  if ("error" in a) throw new Error(`python raised ${a.error}: ${a.message}`);
  return a.value;
};

// ------------------------------------------------------------------ tests from tests/test_matching.py

test("test_name_keys_fold_case_plurals_and_punctuation", () => {
  const cases: [string, string][] = [
    ["LLMs", "llm"],
    ["Large Language Models", "large language model"],
    ["large-language model", "large language model"],
    ["sepsis", "sepsis"],
    ["AIDS", "aids"],
    ["diagnosis", "diagnosis"],
    ["COVID-19", "covid 19"],
    ["Electronic Health Records", "electronic health record"],
    ["Studies", "study"],
    ["C++", "c++"],
  ];
  for (const [value, expected] of cases) assert.equal(nameKey(value), expected, value);
});

test("test_acronyms", () => {
  assert.deepStrictEqual(splitAcronym("large language model (LLM)"), ["large language model", "LLM"]);
  assert.deepStrictEqual(splitAcronym("SDM (shared decision-making)"), ["shared decision-making", "SDM"]);
  assert.equal(splitAcronym("patients (n = 45)"), null);
  assert.equal(splitAcronym("machine learning (ML) models (LLM)"), null);
  assert.equal(acronymMatches("EHRs", "electronic health records"), true);
  assert.equal(acronymMatches("RCT", "randomized controlled trial"), true);
  assert.equal(acronymMatches("WHO", "large language model"), false);
  const text = "We used large language models (LLMs) in shared decision-making (SDM) during 2024 (n = 3).";
  assert.deepStrictEqual(findAcronymDefinitions(text), { llm: "large language models", sdm: "shared decision-making" });
});

test("test_similarity_flags_variants_without_merging", () => {
  assert.ok(Number(similarity("organisation", "organization")[0]) > 0.9);
  assert.deepStrictEqual(similarity("llm", "large language model").map(num) as unknown, [0.9, ["acronym of the other name"]]);
  assert.ok(similarity("decision aid", "patient decision aid")[1].includes("one name contains the other (check specificity)"));
  const pool: [number, string][] = [[1, "organization"], [2, "deep learning"], [3, "patient portal"]];
  assert.deepStrictEqual(candidates("organisation", pool).map((c) => c[0]), [1]);
  assert.deepStrictEqual(candidates("machine learning", pool), []);
});

test("test_verbatim_and_scanner", () => {
  assert.equal(containsVerbatim("The  “shared decision-making” model", "shared decision–making"), true);
  assert.equal(containsVerbatim("abc", " "), false);
  const scanner = new AliasScanner([["large language model", 1], ["sdm", 2], ["a", 3]]);
  assert.deepStrictEqual([...scanner.scan("Large language models support SDM; SDM again.")], [[1, 1], [2, 2]]);
});

test("test_statistics_software_is_never_an_entity", async (t) => {
  // Python imports med_lit_mcp.wiki inside the test; wiki.ts is another worker's module.
  let isJunkName: (name: string) => boolean;
  try {
    ({ isJunkName } = (await import(new URL("../src/wiki.ts", import.meta.url).href)) as { isJunkName: (name: string) => boolean });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") return t.skip("src/wiki.ts is not ported yet");
    throw error;
  }
  for (const name of ["SPSS", "IBM SPSS Statistics", "GraphPad Prism", "Stata", "REDCap"]) assert.ok(isJunkName(name), name);
  assert.ok(!isJunkName("ChatGPT"));
});

// ------------------------------------------------------------------ comparisons with Python 0.4.0

const VALUES = [
  "LLMs", "Large Language Models", "large-language model", "COVID-19", "C++", "Studies", "AIDS",
  "diagnosis", "basis", "bias", "boxes", "campuses", "analysis", "Straße", "ﬁtness", "ΑΣ", "ΟΔΟΣ", "Ⅷ",
  "decision‑making", "“patient-reported outcomes”", "‘focus groups’", "대규모 언어 모델", "大规模语言模型",
  "mRNA-1273", "T-cell", "β-blocker", "  spaces\tand\nnewlines ", "heart   failure", "e.g., heart failure",
  "AIDS (acquired immunodeficiency syndrome)", "ẛ", "Ǆ", "ﬀ", "µg/mL", "ｆｕｌｌｗｉｄｔｈ", "",
];

test("test_fold_and_keys_match_python", () => {
  const answers = pyCall([
    ...VALUES.map((v) => ({ call: "med_lit_mcp.matching.fold", args: [v] })),
    ...VALUES.map((v) => ({ call: "med_lit_mcp.matching.name_key", args: [v] })),
    ...VALUES.map((v) => ({ call: "med_lit_mcp.matching.key_tokens", args: [v] })),
    ...VALUES.map((v) => ({ call: "med_lit_mcp.matching.content_tokens", args: [nameKey(v)] })),
    ...VALUES.map((v) => ({ call: "med_lit_mcp.matching.initials", args: [nameKey(v)] })),
    ...VALUES.map((v) => ({ call: "med_lit_mcp.matching.trigrams", args: [nameKey(v)] })),
  ]);
  let i = 0;
  for (const v of VALUES) assert.equal(fold(v), ok(answers[i++]), `fold(${JSON.stringify(v)})`);
  for (const v of VALUES) assert.equal(nameKey(v), ok(answers[i++]), `name_key(${JSON.stringify(v)})`);
  for (const v of VALUES) assert.deepStrictEqual(keyTokens(v), ok(answers[i++]), `key_tokens(${JSON.stringify(v)})`);
  for (const v of VALUES) assert.deepStrictEqual(contentTokens(nameKey(v)), ok(answers[i++]), `content_tokens(${JSON.stringify(v)})`);
  for (const v of VALUES) assert.equal(initials(nameKey(v)), ok(answers[i++]), `initials(${JSON.stringify(v)})`);
  for (const v of VALUES) assert.deepStrictEqual([...trigrams(nameKey(v))].sort(cpCompare), ok(answers[i++]), `trigrams(${JSON.stringify(v)})`);
});

const VERBATIM_PAIRS: [string, string][] = [
  ["The “shared decision-making” model", "shared decision–making"],
  ["abc", " "], ["abc", ""], ["ABC abc", "abc"], ["heart   failure", "heart failure"],
  ["Patient‐reported outcomes were measured.", "patient-reported outcomes"],
  ["We used “focus groups”.", "focus groups"],
  ["대규모 언어 모델을 사용했다", "언어 모델"],
  ["大规模语言模型", "语言模型"],
  ["The model scored 98% of cases", "scored 98"],
  ["ß-blocker therapy", "ss-blocker therapy"],
  ["ﬁrst author", "first author"],
  ["A　B", "a b"],
];

const ACRONYM_VALUES = ["LLM", "llm", "A", "AB", "A1", "RCT", "WHO", "C++", "x86", "mRNA", "SPSS", "ChatGPT", "  LLM  ", "LLMs", "A-B-C", "aB", "AbC", "12", "AIDS", "SARS-CoV-2"];

const ACRONYM_PAIRS: [string, string][] = [
  ["EHRs", "electronic health records"], ["RCT", "randomized controlled trial"], ["WHO", "large language model"],
  ["LLM", "large language model"], ["SDM", "shared decision-making"], ["ML", "machine learning"],
  ["AI", "artificial intelligence"], ["CPR", "cardiopulmonary resuscitation"], ["X", "y"],
  ["AB", "a big apple"], ["LLM", "language model"], ["DNA", "deoxyribonucleic acid"],
  ["LLMs", "large language models"], ["PICO", "population intervention comparison outcome"],
];

const SPLIT_VALUES = [
  "large language model (LLM)", "SDM (shared decision-making)", "patients (n = 45)",
  "machine learning (ML) models (LLM)", "LLM (large language model)", "foo (bar)", "n = 45",
  "  large language model (LLM)  ", "LLM ()", "(LLM)", "large (language) model (LLM)",
  "shared decision making (SDM) (extra)", "인공지능 (AI)", "GPT (generative pre-trained transformer)",
];

const DEFINITION_TEXTS = [
  "We used large language models (LLMs) in shared decision-making (SDM) during 2024 (n = 3).",
  "The electronic health record (EHR) and patient portal were linked; the RCT was randomized.",
  "no definitions here",
  "(LLM) alone at the start.",
  "공유 의사결정(SDM)을 대규모 언어 모델(LLM)로 지원했다.",
  "The intensive care unit (ICU) length of stay, the acute kidney injury (AKI) rate and the ICU again (ICU).",
  "A model, trained on clinical notes (LLM), was evaluated. Also sepsis (not an acronym here).",
];

test("test_verbatim_and_acronyms_match_python", () => {
  const answers = pyCall([
    ...VERBATIM_PAIRS.map(([h, n]) => ({ call: "med_lit_mcp.matching.contains_verbatim", args: [h, n] })),
    ...ACRONYM_VALUES.map((v) => ({ call: "med_lit_mcp.matching.looks_like_acronym", args: [v] })),
    ...ACRONYM_PAIRS.map(([a, e]) => ({ call: "med_lit_mcp.matching.acronym_matches", args: [a, e] })),
    ...SPLIT_VALUES.map((v) => ({ call: "med_lit_mcp.matching.split_acronym", args: [v] })),
    ...DEFINITION_TEXTS.map((v) => ({ call: "med_lit_mcp.matching.find_acronym_definitions", args: [v] })),
  ]);
  let i = 0;
  for (const [h, n] of VERBATIM_PAIRS) assert.equal(containsVerbatim(h, n), ok(answers[i++]), `contains_verbatim(${JSON.stringify([h, n])})`);
  for (const v of ACRONYM_VALUES) assert.equal(looksLikeAcronym(v), ok(answers[i++]), `looks_like_acronym(${JSON.stringify(v)})`);
  for (const [a, e] of ACRONYM_PAIRS) assert.equal(acronymMatches(a, e), ok(answers[i++]), `acronym_matches(${JSON.stringify([a, e])})`);
  for (const v of SPLIT_VALUES) assert.deepStrictEqual(splitAcronym(v), ok(answers[i++]), `split_acronym(${JSON.stringify(v)})`);
  for (const v of DEFINITION_TEXTS) {
    const mine = findAcronymDefinitions(v);
    const theirs = ok(answers[i++]);
    assert.deepStrictEqual(mine, theirs, `find_acronym_definitions(${JSON.stringify(v)})`);
    assert.deepStrictEqual(Object.keys(mine), Object.keys(theirs), `find_acronym_definitions key order ${JSON.stringify(v)}`);
  }
});

const LONG_A = "The quick brown fox jumps over the lazy dog while the patient completed the survey. ".repeat(4);
const LONG_B = "The quick brown fox jumps over the lazy dog while the patient finished the survey. ".repeat(4);

const SIMILARITY_PAIRS: [string, string][] = [
  ["organisation", "organization"], ["llm", "large language model"], ["decision aid", "patient decision aid"],
  ["machine learning", "deep learning"], ["covid 19", "covid19"], ["", ""], ["", "x"], ["x", "x"],
  ["sdm", "shared decision making"], ["llms", "llm"], ["studies", "study"], ["anémie", "anemie"],
  ["straße", "strasse"], ["shared decision-making", "shared decision making"],
  ["대규모 언어 모델", "대규모언어모델"], ["인공지능", "기계 학습"], ["大规模语言模型", "大规模 语言 模型"],
  ["patient", "patient decision aid"], ["heart failure", "chronic heart failure"], ["aids", "aids vaccine"],
  ["randomized controlled trial", "randomised controlled trial"], [LONG_A, LONG_B], [LONG_A, LONG_A],
  ["e".repeat(250), "e".repeat(240)], ["abc abc abc", "abd abc abc"],
];

test("test_similarity_matches_python", () => {
  const answers = pyCall(SIMILARITY_PAIRS.map(([a, b]) => ({ call: "med_lit_mcp.matching.similarity", args: [a, b] })));
  answers.forEach((answer, idx) => {
    const [a, b] = SIMILARITY_PAIRS[idx];
    const theirs = ok(answer);
    const [score, reasons] = similarity(a, b);
    assert.deepStrictEqual([num(score), reasons], theirs, `similarity(${JSON.stringify([a, b])})`);
    // Python's round(x, 3) is always a float: whole values must stay PyFloat so JSON writes 1.0.
    assert.equal((score as unknown) instanceof PyFloat, Number.isInteger(theirs[0]), `float kind for ${JSON.stringify([a, b])}`);
  });
  assert.equal(dumps(similarity("x", "x")), '[1.0, ["same key"]]');
});

const CANDIDATE_POOL: [number, string][] = [[1, "organization"], [2, "deep learning"], [3, "patient portal"]];

test("test_candidates_match_python", () => {
  const cases = [
    { args: ["organisation", CANDIDATE_POOL] },
    { args: ["machine learning", CANDIDATE_POOL] },
    { args: ["patient portal", CANDIDATE_POOL] },
    { args: ["llm", CANDIDATE_POOL] },
    { args: ["deep learning", CANDIDATE_POOL], kwargs: { threshold: 0.5 } },
    { args: ["portal", CANDIDATE_POOL], kwargs: { threshold: 0.1, limit: 2 } },
    { args: ["patient", [[1, "patient"], [2, "patient decision aid"], [3, "patient portal"]]] },
    { args: ["x", []] },
    { args: ["large language model", [[7, "large language models"], [8, "language model"], [9, "llm"]]] },
  ];
  const answers = pyCall(cases.map((c) => ({ call: "med_lit_mcp.matching.candidates", ...c })));
  cases.forEach((c, idx) => {
    const opts = (c.kwargs ?? {}) as { threshold?: number; limit?: number };
    const mine = candidates(c.args[0] as string, c.args[1] as [number, string][], opts).map(([id, s, r]) => [id, num(s), r]);
    assert.deepStrictEqual(mine, ok(answers[idx]), `candidates(${JSON.stringify(c)})`);
  });
});
