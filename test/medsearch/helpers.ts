import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import { hooks as httpHooks } from "../../src/medsearch/http.ts";
import { hooks as cliHooks } from "../../src/medsearch/cli.ts";
import { hooks as orchestratorHooks } from "../../src/medsearch/orchestrator.ts";
import { Question } from "../../src/medsearch/models.ts";
import { repr } from "../../src/compat/py.ts";
import type { PyCase } from "../oracle.ts";

export function useSearchCase(): { root: string; stdout: string; stderr: string } {
  const c = { root: "", stdout: "", stderr: "" };
  const environment = { ...process.env };
  const http = { ...httpHooks };
  const cli = { ...cliHooks };
  const orchestrator = { ...orchestratorHooks };
  beforeEach(() => {
    c.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "medsearch-test-"))); // see test/helpers.ts
    c.stdout = "";
    c.stderr = "";
    for (const key of Object.keys(process.env)) {
      if (/^(?:NCBI_|MED_LIT_(?!ORACLE_)|OPENALEX_|SEMANTIC_SCHOLAR_|S2_|SCOPUS_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, { HOME: path.join(c.root, "home"), USERPROFILE: path.join(c.root, "home"), CODEX_HOME: path.join(c.root, "codex"), MED_LIT_STATE_DIR: path.join(c.root, "state"), MED_LIT_CONFIG_DIR: path.join(c.root, "config"), MED_LIT_PROJECTS_DIR: path.join(c.root, "projects") });
    httpHooks.request = async request => { throw new Error(`Unexpected network request in test: ${request.url}`); };
    cliHooks.stdout = text => { c.stdout += text; };
    cliHooks.stderr = text => { c.stderr += text; };
  });
  afterEach(() => {
    Object.assign(httpHooks, http);
    Object.assign(cliHooks, cli);
    Object.assign(orchestratorHooks, orchestrator);
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
    fs.rmSync(c.root, { recursive: true, force: true });
  });
  return c;
}

export function picoQuestion(): Question {
  return Question.fromDict({
    schema_version: "1", framework: "PICO", question: "Does CGM improve HbA1c in adults with type 2 diabetes?",
    components: {
      population: { text: "adults with type 2 diabetes", synonyms: ["T2DM"], resolved_mesh: ["Diabetes Mellitus, Type 2"] },
      intervention: { text: "continuous glucose monitoring", synonyms: ["CGM"], resolved_mesh: ["Continuous Glucose Monitoring"] },
      comparison: { text: "self-monitoring", synonyms: ["SMBG"] },
      outcome: { text: "glycated hemoglobin", synonyms: ["HbA1c"] },
    },
    filters: { from_date: "2020-01-01", to_date: "2026-08-08", languages: ["English"], publication_types: ["Randomized Controlled Trial"] },
  });
}

export const modelExpr = (payload: unknown): string => `__import__('med_lit_mcp.medsearch.models', fromlist=['Question']).Question.from_dict(${repr(payload)})`;
export function pyExpression(expression: string): PyCase { return { call: "builtins.eval", args: [expression] }; }
export const plain = (value: any): any => JSON.parse(JSON.stringify(value));
export function response(value: unknown, status = 200): Response { return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } }); }
