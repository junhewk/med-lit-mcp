import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { RunStore, confirmationToken, preflightDigest, strategyDigest } from "../../src/medsearch/artifacts.ts";
import { approveCommand, buildParser, main, parseLimit, parseSources, parseVariants, preflightCommand, searchCommand, selectSources, yearsAgo } from "../../src/medsearch/cli.ts";
import { Credentials } from "../../src/medsearch/config.ts";
import { Question, Strategy } from "../../src/medsearch/models.ts";
import { hooks as orchestratorHooks } from "../../src/medsearch/orchestrator.ts";
import { Page } from "../../src/medsearch/providers.ts";
import { compileStrategy } from "../../src/medsearch/query.ts";
import { SystemExit, repr } from "../../src/compat/py.ts";
import { VERSION } from "../../src/version.ts";
import { pyCall } from "../oracle.ts";
import { pyExpression, useSearchCase } from "./helpers.ts";

const c = useSearchCase();
function question(): Question { return Question.fromDict({ schema_version: "1", framework: "PICO", question: "Question", components: { population: { text: "adults" }, intervention: { text: "intervention" } } }); }
function checked(strategy: Strategy, ready: boolean): Record<string, any> {
  const source = Object.keys(strategy.strategies)[0];
  const result: Record<string, any> = { schema_version: "2", created_at: "2026-08-08T00:00:00+00:00", mode: strategy.mode, limit_per_source: strategy.limit_per_source, strategy_digest: strategyDigest(strategy), sources: { [source]: { status: ready ? "available" : "unavailable", count: ready ? 42 : null, error: ready ? null : "missing" } }, ready };
  if (strategy.limit_per_source === "all" && ready) { result.confirmation_required = true; result.expected_total = 42; }
  result.preflight_digest = preflightDigest(result);
  return result;
}
function writePreflight(store: RunStore, strategy: Strategy, ready: boolean): void {
  store.writeJson("preflight.json", checked(strategy, ready));
  const manifest = store.readJson("manifest.json");
  manifest.status = ready ? "preflight_ready" : "preflight_failed";
  store.writeManifest(manifest);
}

test("test_cli_exposes_all_commands", () => {
  const help = buildParser().formatHelp();
  for (const command of ["doctor", "plan", "approve", "preflight", "search", "run"]) assert.ok(help.includes(command));
});
test("test_review_requires_explicit_limit", () => {
  assert.throws(() => parseLimit(null, { mode: "review" }), /requires/);
  assert.equal(parseLimit("all", { mode: "review" }), "all");
  assert.equal(parseLimit(null, { mode: "quick" }), 20);
  assert.throws(() => parseLimit("all", { mode: "quick" }), /only in review/);
});
test("test_source_parser", () => {
  assert.deepEqual(parseSources("pubmed,pmc,pubmed"), ["pubmed", "pmc"]);
  assert.throws(() => parseSources("google-scholar"), /unsupported/);
});
test("test_per_source_variant_parser", () => {
  assert.deepEqual(parseVariants(["pubmed=precision"], { sources: ["pubmed", "openalex"], precision: false }), { pubmed: "precision" });
  assert.throws(() => parseVariants(["pubmed=sensitivity"], { sources: ["pubmed"], precision: true }), /cannot be combined/);
  assert.throws(() => parseVariants(["scopus=precision"], { sources: ["pubmed"], precision: false }), /not selected/);
});
test("test_scopus_is_automatic_when_configured_and_excludable", () => {
  const credentials = new Credentials({ scopus_api_key: "configured" });
  assert.equal(selectSources(question(), credentials, null, null).at(-1), "scopus");
  assert.ok(!selectSources(question(), credentials, null, "scopus").includes("scopus"));
});
test("test_three_year_default_handles_leap_day", () => { assert.equal(yearsAgo("2024-02-29", 3), "2021-02-28"); });
test("test_review_search_stops_on_unavailable_source", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: 10, sources: ["pubmed"] });
  const store = new RunStore(c.root);
  store.initialize(strategy.question, strategy, new Credentials());
  await approveCommand(c.root, strategyDigest(strategy));
  writePreflight(store, strategy, false);
  await assert.rejects(searchCommand(c.root, { confirmAll: null }), /review preflight failed/);
});
test("test_all_search_requires_preflight_token", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: "all", sources: ["openalex"] });
  const store = new RunStore(c.root);
  store.initialize(strategy.question, strategy, new Credentials());
  await approveCommand(c.root, strategyDigest(strategy));
  writePreflight(store, strategy, true);
  await assert.rejects(searchCommand(c.root, { confirmAll: null }), /requires --confirm-all/);
});
test("test_review_preflight_and_search_require_digest_bound_approval", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: 10, sources: ["pubmed"] });
  const store = new RunStore(c.root);
  store.initialize(strategy.question, strategy, new Credentials());
  await assert.rejects(preflightCommand(c.root), /has not been approved/);
  await assert.rejects(searchCommand(c.root, { confirmAll: null }), /has not been approved/);
  await assert.rejects(approveCommand(c.root, "wrong"), /does not match/);
  await approveCommand(c.root, strategyDigest(strategy));
  assert.equal(store.readJson("manifest.json").status, "strategy_approved");
  await assert.rejects(searchCommand(c.root, { confirmAll: null }), /explicit successful preflight/);
});
test("test_all_confirmation_is_recorded_and_search_completes", async () => {
  const strategy = compileStrategy(question(), { mode: "review", limitPerSource: "all", sources: ["openalex"] });
  const store = new RunStore(c.root);
  store.initialize(strategy.question, strategy, new Credentials());
  await approveCommand(c.root, strategyDigest(strategy));
  const preflight = checked(strategy, true);
  writePreflight(store, strategy, true);
  orchestratorHooks.providerFor = () => ({ page_size: 10, count: async () => 42, fetchPage: async () => new Page([{ source: "openalex", source_id: "W1", source_rank: 1, title: "Intervention in adults", abstract: "Intervention study", authors: [], journal: null, publication_date: "2025-01-01", year: "2025", doi: "10.1/example", pmid: null, pmcid: null, citation_count: 0, url: null, publication_types: [], mesh_terms: [], language: null }], null, 1) });
  assert.equal(await searchCommand(c.root, { confirmAll: confirmationToken(strategy, { openalex: 42 }) }), 0);
  const approval = store.readJson("approval.json");
  assert.equal(approval.all_results.expected_total, 42);
  assert.equal(approval.all_results.preflight_digest, preflight.preflight_digest);
  assert.equal(store.readJson("manifest.json").status, "complete");
});

test("test_cli_python_parser_comparisons", () => {
  const module = "__import__('med_lit_mcp.medsearch.cli', fromlist=['_parse_limit'])";
  const cases: { expression: string; actual: () => any }[] = [];
  for (const mode of ["review", "quick"]) for (const raw of [null, "all", "ALL", "20", " ２０ ", "1_000", "0", "-1", "1.0", "bad"]) cases.push({ expression: `${module}._parse_limit(${repr(raw)}, mode=${repr(mode)})`, actual: () => parseLimit(raw, { mode }) });
  for (const raw of ["PUBMED, pmc,pubmed", "", ",,,", "openalex,google-scholar", "semantic-scholar,scopus"]) cases.push({ expression: `${module}._parse_sources(${repr(raw)})`, actual: () => parseSources(raw) });
  for (const values of [[], ["pubmed=precision"], ["PUBMED = SENSITIVITY"], ["scopus=precision"], ["pubmed=wrong"], ["bad"], ["pubmed=precision", "pubmed=sensitivity"]]) cases.push({ expression: `${module}._parse_variants(${repr(values)}, sources=['pubmed', 'openalex'], precision=False)`, actual: () => parseVariants(values, { sources: ["pubmed", "openalex"], precision: false }) });
  const expected = pyCall(cases.map(item => pyExpression(item.expression)));
  cases.forEach((item, index) => {
    let actual: any;
    try { actual = { value: item.actual() }; } catch (error: any) { actual = { error: error.pyType, message: error.message }; }
    assert.deepEqual(actual, expected[index]);
  });
});
test("test_main_offline_and_errors", async () => {
  process.env.NCBI_EMAIL = "tester@example.org";
  assert.equal(await main(["doctor", "--offline", "--json"]), 0);
  assert.equal(JSON.parse(c.stdout).ready, true);
  c.stdout = "";
  assert.equal(await main(["doctor", "--offline", "--sources", "scopus", "--json"]), 2);
  assert.equal(JSON.parse(c.stdout).ready, false);
  c.stdout = "";
  assert.equal(await main(["--help"]), 0);
  assert.equal(c.stdout, buildParser().formatHelp());
  assert.equal(await main(["plan", path.join(c.root, "missing.json")]), 2);
  assert.ok(c.stderr.includes("No such file or directory"));
});

test("test_cli_usage_and_exit_codes_match_python", () => {
  const cases = [[], ["bad"], ["--unknown"], ["plan"], ["approve"], ["plan", "question.json", "--mode", "bad"], ["plan", "input", "--no-mesh=true"], ["--ver"], ["plan", "--h"], ["--help=foo"], ["plan", "--output", "--sources", "pubmed"], ["doctor", "--json=true"], ["run", "--variant"], ["doctor", "--mystery", "foo"], ["--", "doctor"], ["plan", "input", "--bad"], ["--bad", "doctor", "--offline"], ["plan", "input", "--no-mesh", "--variant", "pubmed=precision"], ["doctor", "--h"], ["plan", "-1", "--no-mesh"], ["plan", "input", "--mode=quick", "--limit-per-source=-1"], ["plan", "input", "--output", "-with spaces"]];
  const expected = pyCall(cases.map(argv => pyExpression(`__import__('runpy').run_path('test/medsearch/oracle-fixtures.py')['parse_cli'](${repr(argv)}, ${repr(VERSION)})`)));
  cases.forEach((argv, index) => {
    c.stdout = "";
    c.stderr = "";
    let code: number | string | null = null;
    try { buildParser().parseArgs(argv); }
    catch (error) { assert.ok(error instanceof SystemExit); code = error.code; }
    assert.deepEqual({ value: { code, stdout: c.stdout, stderr: c.stderr } }, expected[index], repr(argv));
  });
});
