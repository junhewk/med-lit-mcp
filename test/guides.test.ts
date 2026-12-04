/**
 * There is no tests/test_guides.py: the guide texts are what the model reads, so every GUIDES[topic]
 * is compared character for character with Python 0.4.0 through test/oracle.ts, after the changes
 * made since (test/since-python.ts).
 *
 * guides.ts imports EVALUATION_RULES and REPORT_RULES from research.ts (another worker's module):
 * until it lands, guides.ts cannot load and this test skips. The oracle answer is recorded either
 * way, so the comparison runs from the recording the moment research.ts arrives.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pyCall, type PyAnswer } from "./oracle.ts";
import { sinceGuides } from "./since-python.ts";

const ok = (a: PyAnswer): any => {
  if ("error" in a) throw new Error(`python raised ${a.error}: ${a.message}`);
  return a.value;
};

test("test_guides_match_python", async (t) => {
  const [answer] = pyCall([{ get: "med_lit_mcp.guides.GUIDES" }]);
  const theirs = sinceGuides(ok(answer));
  let GUIDES: Record<string, string>;
  try {
    ({ GUIDES } = (await import(new URL("../src/guides.ts", import.meta.url).href)) as { GUIDES: Record<string, string> });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") return t.skip("src/research.ts is not ported yet (guides.ts imports it)");
    throw error;
  }
  assert.deepStrictEqual(Object.keys(GUIDES).sort(), Object.keys(theirs).sort(), "GUIDES topics");
  for (const topic of Object.keys(theirs)) assert.equal(GUIDES[topic], theirs[topic], `GUIDES[${JSON.stringify(topic)}]`);
});
