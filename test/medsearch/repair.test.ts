import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildParser, createPlan } from "../../src/medsearch/cli.ts";
import { Question } from "../../src/medsearch/models.ts";
import { compileStrategy } from "../../src/medsearch/query.ts";
import { isAge, isGeneric, mentionsAge, repairQuestion, unsearchable } from "../../src/medsearch/repair.ts";
import { repr } from "../../src/compat/py.ts";
import { pyCall } from "../oracle.ts";
import { modelExpr, pyExpression, useSearchCase } from "./helpers.ts";

const c = useSearchCase();
function question(population: Record<string, any>[], intervention?: Record<string, any>[]): Question {
  return Question.fromDict({ schema_version: "2", framework: "PICO", question: "Does CGM improve HbA1c in adults with type 2 diabetes?", components: { population: { groups: population }, intervention: { groups: intervention ?? [{ label: "CGM", text: "continuous glucose monitoring", resolved_mesh: ["Continuous Glucose Monitoring"] }] } } });
}
function pubmed(q: Question): string { return compileStrategy(q, { mode: "quick", limitPerSource: 10, sources: ["pubmed"] }).strategies.pubmed.query; }
const mixedPopulation = [{ label: "adults with T2D", text: "adults with type 2 diabetes", synonyms: ["type 2 diabetes", "adult-onset diabetes"], candidate_mesh: ["Diabetes Mellitus, Type 2", "Adult"], resolved_mesh: ["Diabetes Mellitus, Type 2", "Adult"] }];

test("test_an_age_beside_a_condition_moves_to_an_age_group", () => {
  const q = question(mixedPopulation);
  const [notes, unrepairable] = repairQuestion(q);
  assert.deepEqual(unrepairable, []);
  assert.equal(notes.length, 1);
  const [condition, age] = q.components.population.groups;
  assert.deepEqual(condition.resolved_mesh, ["Diabetes Mellitus, Type 2"]);
  assert.ok(condition.synonyms.includes("adult-onset diabetes"));
  assert.deepEqual([age.label, age.text, age.synonyms, age.resolved_mesh], ["age", "adults", ["adult"], ["Adult"]]);
  assert.ok(pubmed(q).includes('("Adult"[Mesh] OR "adults"[tiab] OR "adult"[tiab])'));
  assert.ok(pubmed(q).includes('"Diabetes Mellitus, Type 2"[Mesh] OR "adults with type 2 diabetes"[tiab]'));
});
test("test_an_age_group_as_drafted_is_left_alone", () => {
  const drafted = [{ label: "population", text: "adults", synonyms: ["adult", "adults with diabetes"], resolved_mesh: ["Adult"] }, { label: "condition", text: "type 2 diabetes" }];
  const q = question(drafted);
  assert.deepEqual(repairQuestion(q), [[], []]);
  assert.deepEqual(q.toDict(), question(drafted).toDict());
});
test("test_moved_ages_join_an_existing_age_group", () => {
  const q = question([{ label: "condition", text: "type 2 diabetes", synonyms: ["older adults"] }, { label: "elderly", text: "aged", resolved_mesh: ["Aged"] }]);
  repairQuestion(q);
  assert.deepEqual(q.components.population.groups.map(group => group.label), ["condition", "elderly"]);
  assert.deepEqual(q.components.population.groups[1].synonyms, ["older adults"]);
});
test("test_sentence_like_terms_are_dropped_when_the_group_has_others", () => {
  const q = question([{ label: "students", text: "medical students" }], [{ label: "task", text: "student interviews (history-taking practice, OSCE-style interviews)", synonyms: ["history-taking", "clinical interview"] }]);
  const [notes, unrepairable] = repairQuestion(q);
  const task = q.components.intervention.groups[0];
  assert.deepEqual([task.text, task.synonyms, unrepairable], ["history-taking", ["clinical interview"], []]);
  assert.ok(notes[0].includes("too long to match as a phrase"));
  const alone = question([{ label: "students", text: "medical or health-professions students and trainees" }]);
  assert.deepEqual(repairQuestion(alone)[1], ["population/students"]);
});
test("test_planning_repairs_a_saved_question", async () => {
  const saved = question([{ label: "adults with T2D", text: "type 2 diabetes", candidate_mesh: ["Diabetes Mellitus, Type 2", "Adult"], resolved_mesh: ["Diabetes Mellitus, Type 2", "Adult"] }]);
  const file = path.join(c.root, "question.json");
  fs.writeFileSync(file, JSON.stringify(saved.toDict()));
  const args = buildParser().parseArgs(["plan", file, "--no-mesh", "--sources", "pubmed", "--output", path.join(c.root, "run")]);
  const [, strategy] = await createPlan(args, { mode: "quick" });
  assert.ok(strategy.strategies.pubmed.query.includes('("Adult"[Mesh] OR "adults"[tiab] OR "adult"[tiab])'));
  assert.ok(strategy.warnings.some(warning => warning.includes("moved") && warning.includes("age group")));
  assert.deepEqual(strategy.question.components.population.groups.map(group => group.label), ["adults with T2D", "age"]);
});

test("test_repair_python_comparisons", () => {
  const questions = [question(mixedPopulation), question([{ label: "condition", text: "type 2 diabetes", synonyms: ["older adults"] }, { label: "elderly", text: "aged", resolved_mesh: ["Aged"] }]), question([{ label: "students", text: "medical or health-professions students and trainees" }]), question([{ label: "age", text: "type 2 diabetes", synonyms: ["infants", "children"] }]), question([{ label: "patients", text: "patients", synonyms: ["clinicians"] }]), question([{ label: "students", text: "medical students" }], [{ label: "task", text: "interviews (history-taking practice)", synonyms: ["history-taking", "clinical interview"] }])];
  for (const q of questions) {
    const expected = pyCall([pyExpression(`(lambda q: [__import__('med_lit_mcp.medsearch.repair', fromlist=['repair_question']).repair_question(q), q.to_dict()])(${modelExpr(q.toDict())})`)])[0];
    assert.deepEqual({ value: [repairQuestion(q), q.toDict()] }, expected);
  }
  for (const term of ["Adult", "adult-onset diabetes", "adults with diabetes", "preschool children", "Child, Preschool", "patients", "foo_or_bar", "or", "oré", "(a)", "one two three four five six seven", "\u001cpatients\u0085", "OLDER_ADULTS"]) {
    const expected = pyCall([pyExpression(`(lambda m: [m.unsearchable(${repr(term)}), m.is_age(${repr(term)}), m.mentions_age(${repr(term)}), m.is_generic(${repr(term)})])(__import__('med_lit_mcp.medsearch.repair', fromlist=['repair_question']))`)])[0];
    assert.deepEqual({ value: [unsearchable(term), isAge(term), mentionsAge(term), isGeneric(term)] }, expected);
  }
});
