/**
 * There is no tests/test_contracts.py: the contracts are prose the model reads, so every text and
 * generated contract here is compared character for character with Python 0.4.0 through test/oracle.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as contracts from "../src/contracts.ts";
import { pyCall, type PyAnswer } from "./oracle.ts";

const ok = (a: PyAnswer): any => {
  if ("error" in a) throw new Error(`python raised ${a.error}: ${a.message}`);
  return a.value;
};

test("test_contract_constants_match_python", () => {
  const names = [
    "VERBATIM", "NO_METADATA", "NO_STUDY_TOOLS", "EMPTY_OK", "EXTRACTION_RULES",
    "EXTRACTION_REMINDER", "DUPLICATES_CONTRACT", "SYNTHESIS_CONTRACT", "TASK_TOOLS",
  ];
  const answers = pyCall(names.map((n) => ({ get: `med_lit_mcp.contracts.${n}` })));
  names.forEach((n, i) => assert.deepStrictEqual((contracts as Record<string, unknown>)[n], ok(answers[i]), n));
});

test("test_contract_functions_match_python", () => {
  const answers = pyCall([
    { call: "med_lit_mcp.contracts.entity_types_text" },
    { call: "med_lit_mcp.contracts.roles_text" },
    { call: "med_lit_mcp.contracts.extraction_contract" },
  ]);
  assert.equal(contracts.entityTypesText(), ok(answers[0]));
  assert.equal(contracts.rolesText(), ok(answers[1]));
  assert.equal(contracts.extractionContract(), ok(answers[2]));
});
