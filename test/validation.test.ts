/**
 * Tool arguments are accepted, coerced and refused exactly as Python 0.4.0's FastMCP and pydantic
 * did: the same validated values (defaults filled, in field order) and the same error text, for
 * every tool and argument, over a spread of odd values; research_next's confirm has gained a value
 * since, and add_full_text is new (test/since-python.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { errorText } from "../src/compat/py.ts";
import { checkArguments } from "../src/mcp/protocol.ts";
import { definition } from "../src/server.ts";
import surface from "../src/surface/surface.json" with { type: "json" };
import { QUESTION } from "./helpers.ts";
import { pyCall } from "./oracle.ts";
import { NEW_TOOLS, sinceArguments } from "./since-python.ts";

const RUN = "0123456789abcdef0123456789abcdef";
const def = definition();
const specs = new Map(surface.tools.map(tool => [tool.name, tool]));

/** A valid value for a schema node: required fields only, lengths and bounds respected. */
function sample(node: any): any {
  if (node.anyOf) return sample(node.anyOf.find((option: any) => option.type !== "null"));
  if (node.enum) return node.enum[0];
  if (node.const !== undefined) return node.const;
  switch (node.type) {
    case "string":
      if (node.pattern === "^[0-9a-f]{32}$") return RUN;
      if (node.format === "date") return "2020-01-01";
      return "x".repeat(Math.max(node.minLength ?? 1, 1));
    case "integer":
    case "number":
      return node.minimum ?? node.exclusiveMinimum ?? 0;
    case "boolean":
      return false;
    case "array":
      return Array.from({ length: node.minItems ?? 0 }, () => sample(node.items ?? {}));
    case "object": {
      if (!node.properties) return {};
      const out: Record<string, unknown> = {};
      for (const key of node.required ?? []) out[key] = sample(node.properties[key]);
      return out;
    }
    default:
      return "x";
  }
}

function baseline(name: string): Record<string, unknown> {
  if (name === "validate_question") return { question: QUESTION };
  return sample(specs.get(name)!.inputSchema);
}

const ODD: unknown[] = [
  null, true, 0, 1, -3, 1.5, "", "x", "7", "true", "null", "[]", '{"a": 1}', '["a"]', [], ["a"], [1, "b"], {}, { a: 1 },
  "abcdefghij".repeat(30), "é가".repeat(30),
];

type Case = { tool: string; arguments: Record<string, unknown> };

function cases(): Case[] {
  const out: Case[] = [];
  for (const tool of surface.tools.filter(tool => !NEW_TOOLS.includes(tool.name))) {
    const base = baseline(tool.name);
    out.push({ tool: tool.name, arguments: base });
    out.push({ tool: tool.name, arguments: { ...base, not_an_argument: 1 } });
    for (const key of (tool.inputSchema as any).required ?? []) {
      const { [key]: _, ...rest } = base;
      out.push({ tool: tool.name, arguments: rest });
    }
    for (const key of Object.keys((tool.inputSchema as any).properties ?? {})) {
      for (const value of ODD) out.push({ tool: tool.name, arguments: { ...base, [key]: value } });
    }
  }
  // Nested: the research question, the screening decisions, the extraction, the evaluation's question.
  const q = (change: (question: any) => void): Case => {
    const question = structuredClone(QUESTION) as any;
    change(question);
    return { tool: "validate_question", arguments: { question } };
  };
  out.push(
    q(x => { x.framework = "SPIDER"; }), q(x => { x.question = "short"; }), q(x => { delete x.components.population; }),
    q(x => { x.components.population.groups = []; }), q(x => { x.components.population.groups[0].text = ""; }),
    q(x => { x.components.population.groups[0].synonyms = Array.from({ length: 21 }, (_, i) => `s${i}`); }),
    q(x => { x.components.population.groups[0].extra = 1; }), q(x => { x.components.extra = {}; }), q(x => { x.extra = 1; }),
    q(x => { x.components.population.groups[0].label = 3; }), q(x => { x.components.intervention = null; }),
    q(x => { x.components = "population"; }), q(x => { x.filters = null; }), q(x => { x.filters = { languages: "english" }; }),
    ...["2020", "2020-13-01", "2020-1-1", "2020-01-01T00:00:00", "2020-01-01T01:00:00", "20200101", 1700000000, 0, "",
      "2020-02-30", "  2020-01-01", "2020-01-01Z", "2024-02-29", "2023-02-29", "2020-00-10", "2020-01-00", "2020/01/01",
      "2020-01-01 00:00", "2020-01-01t00:00:00z", "2020-01-01_00:00:00.000000+09:00", "2020-01-01T00:00:00.0000001",
      "2020-01-01T00:00:00.", "2020-01-01T24:00:00", "2020-01-01T00:60", "2020-01-01T00:00:60", "2020-01-01T0", "2020-01-01T00-00",
      "2020-01-01T00:00:00+25:00", "2020-01-01T00:00:00+0900", "2020-01-01T00:00:00+09", "2020-01-01T00:00:00 ", "2020-01-01T00:00:00x",
      "86400", "-86400", "86400.0", "86400.5", "1700000000000", "1699920000000", "2020-01", "January 2020", "20200101T000000",
      86400, -86400, 1.5, 1699920000, true, false, [], {}].map(date => q(x => { x.filters = { from_date: date }; })),
    q(x => { x.filters = { from_date: "2020-01-01", to_date: "2021-12-31", publication_types: ["Review"], languages: [] }; }),
    { tool: "validate_question", arguments: { question: JSON.stringify(QUESTION) } },
    { tool: "validate_question", arguments: { question: QUESTION, sources: ["pubmed", "scholar"] } },
    { tool: "validate_question", arguments: { question: QUESTION, sources: '["pubmed"]' } },
  );
  const decision = (fields: Record<string, unknown>): Case => ({
    tool: "record_screening_decisions",
    arguments: { run_id: RUN, revision: 1, decisions: [{ uid: "pubmed:1", decision: "include", reason: "r", ...fields }] },
  });
  out.push(
    decision({}), decision({ decision: "maybe" }), decision({ reason: "" }), decision({ evidence: "e".repeat(501) }),
    decision({ criterion: "E1" }), decision({ criterion: null }), decision({ extra: 1 }), decision({ uid: 5 }),
    { tool: "record_screening_decisions", arguments: { run_id: RUN, revision: 1, decisions: Array(26).fill({ uid: "a", decision: "exclude", reason: "r" }) } },
  );
  const entity = (fields: Record<string, unknown>): Case => ({
    tool: "record_extraction",
    arguments: {
      run_id: RUN, uid: "pubmed:1", content_sha256: "x", page: 0, relationships: [],
      entities: [{ name: "n", entity_type: "CONDITION", description: "d", mention: "m", ...fields }],
    },
  });
  out.push(entity({}), entity({ entity_type: "DISEASE" }), entity({ role: "outcome" }), entity({ role: "bogus" }),
    entity({ entity_id: "12" }), entity({ entity_id: 1.0 }), entity({ name: "n".repeat(151) }));
  for (const question of [{}, "", "null", null, "{}", QUESTION, { framework: "PICO" }]) {
    out.push({
      tool: "record_evaluation",
      arguments: { run_id: RUN, sufficient: false, assessment: "The included study answers it.", gaps: [], adequate: [], question },
    });
  }
  return out;
}

function tsAnswer(c: Case): unknown {
  try {
    return { ok: JSON.parse(JSON.stringify(checkArguments(c.tool, specs.get(c.tool)!, structuredClone(c.arguments), def.before?.[c.tool]))) };
  } catch (error) {
    return { error: `Error executing tool ${c.tool}: ${errorText(error)}` };
  }
}

test("tool arguments validate as in Python", () => {
  const all = cases();
  const answers = pyCall(all.map(c => ({ call: "toolargs.validate", args: [c.tool, c.arguments] })));
  const differences: string[] = [];
  all.forEach((c, i) => {
    const python = answers[i];
    assert.ok("value" in python, `${JSON.stringify(c)}: oracle error ${JSON.stringify(python)}`);
    const expected = sinceArguments(JSON.stringify(python.value));
    const actual = JSON.stringify(tsAnswer(c));
    if (actual !== expected) differences.push(`${JSON.stringify(c).slice(0, 300)}\n  python: ${expected.slice(0, 600)}\n  ts:     ${actual.slice(0, 600)}`);
  });
  assert.equal(differences.length, 0, `${differences.length} of ${all.length} differ:\n${differences.slice(0, 40).join("\n")}`);
});

test("add_full_text arguments: defaults filled, odd values refused", () => {
  const check = (args: Record<string, unknown>) => tsAnswer({ tool: "add_full_text", arguments: args }) as any;
  assert.deepEqual(check({ run_id: RUN, uid: "pubmed:1", url: "https://x.example/a.pdf" }).ok, {
    run_id: RUN, uid: "pubmed:1", url: "https://x.example/a.pdf", path: null, first_page: null, last_page: null, confirmed: false,
  });
  assert.match(check({ run_id: RUN }).error, /uid\n  Field required/);
  assert.match(check({ run_id: "x", uid: "pubmed:1" }).error, /String should match pattern/);
  assert.match(check({ run_id: RUN, uid: "pubmed:1", first_page: 0 }).error, /greater than or equal to 1/);
  assert.match(check({ run_id: RUN, uid: "pubmed:1", confirmed: "maybe" }).error, /valid boolean/);
});
