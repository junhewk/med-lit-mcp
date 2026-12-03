import fs from "node:fs";
import path from "node:path";
import { JSONDecodeError, cpCompare, dumps, loads } from "../compat/json.ts";
import { SystemExit, ValueError, errorText, isOSError, now, pyStrip, repr, todayIso, truthy } from "../compat/py.ts";
import { resolvePath } from "../compat/paths.ts";
import { VERSION } from "../version.ts";
import { ARTIFACT_SCHEMA_VERSION, RunStore, confirmationToken, preflightDigest, runDirectory, strategyDigest } from "./artifacts.ts";
import { HELP, USAGE } from "./cli-help.ts";
import { Credentials } from "./config.ts";
import { HttpSession } from "./http.ts";
import { SOURCES, Question, Strategy, ValidationError } from "./models.ts";
import { executeSearch, preflight } from "./orchestrator.ts";
import { MeshResolver, providerFor } from "./providers.ts";
import { compileStrategy, defaultSources } from "./query.ts";
import { repairQuestion } from "./repair.ts";
import { casefold, isDict, pyInt, pyStr, utcDate } from "./semantics.ts";

export interface Arguments {
  command: string;
  input?: string;
  mode: string;
  output?: string;
  limitPerSource?: string;
  sources?: string;
  exclude?: string;
  precision: boolean;
  variant: string[];
  noMesh: boolean;
  json: boolean;
  offline: boolean;
  runDir?: string;
  strategyDigest?: string;
  confirmAll?: string;
}

export const hooks = {
  session: (credentials: Credentials): HttpSession => session(credentials),
  stdout: (text: string): void => { process.stdout.write(text); },
  stderr: (text: string): void => { process.stderr.write(text); },
};

export function buildParser(): { formatHelp(): string; parseArgs(argv: string[]): Arguments } {
  return { formatHelp: () => HELP[""], parseArgs: parseArgs };
}

function parseArgs(argv: string[]): Arguments {
  const commands = ["doctor", "plan", "approve", "preflight", "search", "run"];
  let command = "";
  const fail = (message: string): never => {
    hooks.stderr(USAGE[command] + `med-lit-search${command ? ` ${command}` : ""}: error: ${message}\n`);
    throw new SystemExit(2);
  };
  const optionLike = (text: string): boolean => text.startsWith("-") && text !== "-" && !text.includes(" ") && !/^-\d+$|^-\d*\.\d+$/.test(text);
  const rootExtras: string[] = [];
  let commandIndex = -1;
  for (let index = 0; index < argv.length; index++) {
    const raw = argv[index];
    const equals = raw.indexOf("=");
    const option = equals === -1 ? raw : raw.slice(0, equals);
    const rootOption = option === "-h" ? "--help" : option.startsWith("--") && option.length > 2 ? ["--help", "--version"].find(name => name.startsWith(option)) : undefined;
    if (rootOption) {
      if (equals !== -1) fail(`argument ${rootOption === "--help" ? "-h/--help" : rootOption}: ignored explicit argument ${repr(raw.slice(equals + 1))}`);
      hooks.stdout(rootOption === "--help" ? HELP[""] : `med-lit-search ${VERSION}\n`);
      throw new SystemExit(0);
    }
    if (optionLike(raw) && raw !== "--") { rootExtras.push(raw); continue; }
    if (!commands.includes(raw)) fail(`argument command: invalid choice: ${repr(raw)} (choose from ${commands.map(repr).join(", ")})`);
    command = raw;
    commandIndex = index;
    break;
  }
  if (commandIndex === -1) fail("the following arguments are required: command");
  const args: Arguments = { command, mode: "review", precision: false, variant: [], noMesh: false, json: false, offline: false };
  const definitions: Record<string, [keyof Arguments, boolean]> = {};
  if (command === "doctor") Object.assign(definitions, { "--sources": ["sources", true], "--offline": ["offline", false], "--json": ["json", false] });
  if (["plan", "run"].includes(command)) {
    Object.assign(definitions, { "--output": ["output", true], "--limit-per-source": ["limitPerSource", true], "--sources": ["sources", true], "--exclude": ["exclude", true], "--precision": ["precision", false], "--variant": ["variant", true], "--no-mesh": ["noMesh", false] });
    if (command === "plan") Object.assign(definitions, { "--mode": ["mode", true], "--json": ["json", false] });
  }
  if (command === "approve") definitions["--strategy-digest"] = ["strategyDigest", true];
  if (command === "search") definitions["--confirm-all"] = ["confirmAll", true];
  const positions: string[] = [];
  const unrecognized: string[] = [...rootExtras];
  let positionalOnly = false;
  for (let index = commandIndex + 1; index < argv.length; index++) {
    const raw = argv[index];
    if (!positionalOnly && raw === "--") { positionalOnly = true; continue; }
    if (!positionalOnly && optionLike(raw)) {
      const equals = raw.indexOf("=");
      const option = equals === -1 ? raw : raw.slice(0, equals);
      const matches = ["--help", ...Object.keys(definitions)].filter(name => option.startsWith("--") && name.startsWith(option));
      const name = option === "-h" ? "--help" : Object.hasOwn(definitions, option) ? option : matches.length === 1 ? matches[0] : option;
      if (name === "--help") {
        if (equals !== -1) fail(`argument -h/--help: ignored explicit argument ${repr(raw.slice(equals + 1))}`);
        hooks.stdout(HELP[command]);
        throw new SystemExit(0);
      }
      if (!Object.hasOwn(definitions, name)) {
        if (matches.length > 1) fail(`ambiguous option: ${option} could match ${matches.join(", ")}`);
        unrecognized.push(raw);
        continue;
      }
      const [key, takesValue] = definitions[name];
      if (!takesValue) {
        if (equals !== -1) fail(`argument ${name}: ignored explicit argument ${repr(raw.slice(equals + 1))}`);
        (args as any)[key] = true;
        continue;
      }
      let value: string;
      if (equals !== -1) value = raw.slice(equals + 1);
      else {
        const next = argv[index + 1];
        if (next === undefined || optionLike(next)) fail(`argument ${name}: expected one argument`);
        value = argv[++index];
      }
      if (key === "mode" && !["quick", "review"].includes(value)) fail(`argument --mode: invalid choice: ${repr(value)} (choose from 'quick', 'review')`);
      if (key === "variant") args.variant.push(value);
      else (args as any)[key] = value;
    } else positions.push(raw);
  }
  const needsPosition = command !== "doctor";
  const positionalName = ["plan", "run"].includes(command) ? "input" : "run_dir";
  const required: string[] = [];
  if (needsPosition && !positions.length) required.push(positionalName);
  if (command === "approve" && args.strategyDigest === undefined) required.push("--strategy-digest");
  if (required.length) fail("the following arguments are required: " + required.join(", "));
  if (needsPosition) {
    if (positionalName === "input") args.input = positions.shift();
    else args.runDir = positions.shift();
  }
  unrecognized.push(...positions);
  if (unrecognized.length) {
    command = "";
    fail("unrecognized arguments: " + unrecognized.join(" "));
  }
  return args;
}

/** Return the original command's exit status; output follows the child process's log streams. */
export async function main(argv: string[]): Promise<number> {
  try { return await dispatch(buildParser().parseArgs(argv)); }
  catch (error) {
    if (error instanceof SystemExit && typeof error.code === "number") return error.code;
    if (error instanceof ValueError || error instanceof JSONDecodeError || isOSError(error)) {
      hooks.stderr(`error: ${errorText(error)}\n`);
      return 2;
    }
    if (error instanceof Error && error.name === "KeyboardInterrupt") { hooks.stderr("interrupted\n"); return 130; }
    throw error;
  }
}

function printJson(value: unknown): void { hooks.stdout(dumps(value, { indent: 2 }) + "\n"); }

export async function dispatch(args: Arguments): Promise<number> {
  if (args.command === "doctor") return doctor(args);
  if (args.command === "plan") {
    const [runPath, strategy] = await createPlan(args, { mode: args.mode });
    if (args.json) printJson({ run_dir: runPath, strategy_digest: strategyDigest(strategy), status: strategy.mode === "review" ? "awaiting_strategy_approval" : "planned", strategy: strategy.toDict() });
    else hooks.stdout(runPath + "\n");
    return 0;
  }
  if (args.command === "approve") return approveCommand(args.runDir!, args.strategyDigest!);
  if (args.command === "preflight") return preflightCommand(args.runDir!);
  if (args.command === "search") return searchCommand(args.runDir!, { confirmAll: args.confirmAll ?? null });
  if (args.command === "run") {
    const credentials = Credentials.fromEnv();
    const active = hooks.session(credentials);
    let runPath: string;
    let summary: Record<string, any>;
    try {
      const [created, strategy] = await createPlan(args, { mode: "quick", session: active });
      runPath = created;
      const result = await preflight(strategy, active, credentials);
      const store = new RunStore(runPath);
      store.writeJson("preflight.json", result);
      summary = await executeSearch(strategy, store, active, credentials, result);
    } finally { await active.aclose(); }
    printJson({ run_dir: runPath, summary });
    return 0;
  }
  throw new ValueError(`unsupported command ${args.command}`);
}

export async function createPlan(args: Arguments, { mode, session: suppliedSession = null }: { mode: string; session?: HttpSession | null }): Promise<[string, Strategy]> {
  const question = loadQuestion(args.input!);
  const credentials = Credentials.fromEnv();
  const suppliedFromDate = Boolean(question.filters.from_date);
  if (mode === "quick" && !question.filters.from_date) question.filters.from_date = yearsAgo(todayIso(), 3);
  const limit = parseLimit(args.limitPerSource ?? null, { mode });
  const sources = selectSources(question, credentials, args.sources ?? null, args.exclude ?? null);
  const variants = parseVariants(args.variant, { sources, precision: args.precision });
  const warnings: string[] = [];
  if (!args.noMesh) {
    const active = suppliedSession ?? hooks.session(credentials);
    try { warnings.push(...await new MeshResolver(active, credentials).resolveQuestion(question)); }
    finally { if (suppliedSession === null) await active.aclose(); }
  } else warnings.push("MeSH resolution was explicitly skipped.");
  const [repaired, unrepairable] = repairQuestion(question);
  warnings.push(...repaired.map(note => `Repaired ${note}.`));
  warnings.push(...unrepairable.map(where => `${where} has no term short enough to match; it is searched as written.`));
  const strategy = compileStrategy(question, { mode, limitPerSource: limit, sources, variants });
  strategy.warnings.push(...warnings);
  if (args.precision) strategy.warnings.push("--precision is deprecated; use repeatable --variant SOURCE=precision.");
  if (question.migrated_from_schema) strategy.warnings.push("Question schema v1 was upgraded to schema v2 by wrapping each component in one labeled group.");
  if (mode === "quick" && !suppliedFromDate) strategy.warnings.push(`Quick mode applied its visible three-year default from ${question.filters.from_date}.`);
  const runPath = args.output || runDirectory(path.join(process.cwd(), "runs"), question);
  const store = new RunStore(resolvePath(runPath));
  store.initialize(question, strategy, credentials);
  return [store.path, strategy];
}

export async function preflightCommand(runDir: string): Promise<number> {
  const store = new RunStore(resolvePath(runDir));
  const [strategy, manifest] = loadRun(store);
  if (strategy.mode === "review") {
    requireStrategyApproval(store, strategy);
    if (!["strategy_approved", "preflight_ready", "preflight_failed"].includes(manifest.status)) throw new ValueError(`review preflight is invalid while run status is ${repr(manifest.status)}`);
  }
  const credentials = Credentials.fromEnv();
  const active = hooks.session(credentials);
  let result: Record<string, any>;
  try { result = await preflight(strategy, active, credentials); } finally { await active.aclose(); }
  store.writeJson("preflight.json", result);
  manifest.status = result.ready ? "preflight_ready" : "preflight_failed";
  store.writeManifest(manifest);
  printJson(result);
  return result.ready || strategy.mode === "quick" ? 0 : 2;
}

export async function searchCommand(runDir: string, { confirmAll }: { confirmAll: string | null }): Promise<number> {
  const store = new RunStore(resolvePath(runDir));
  const [strategy, manifest] = loadRun(store);
  if (strategy.mode === "review") requireStrategyApproval(store, strategy);
  const credentials = Credentials.fromEnv();
  const active = hooks.session(credentials);
  let summary: Record<string, any>;
  try {
    let result = store.readJson("preflight.json", { default: null });
    if (!truthy(result) && strategy.mode === "review") throw new ValueError("review search requires an explicit successful preflight after approval");
    if (!truthy(result)) {
      result = await preflight(strategy, active, credentials);
      store.writeJson("preflight.json", result);
    }
    validatePreflight(strategy, result);
    if (strategy.mode === "review" && !["preflight_ready", "preflight_failed", "running", "failed", "complete"].includes(manifest.status)) throw new ValueError(`review search is invalid while run status is ${repr(manifest.status)}`);
    if (strategy.mode === "review" && !truthy(result.ready)) {
      const unavailable = Object.entries(result.sources ?? {}).filter(([, detail]) => (detail as any).status !== "available").map(([source]) => source);
      throw new ValueError("review preflight failed for: " + unavailable.join(", ") + "; configure or exclude these sources and create a new strategy");
    }
    if (strategy.limit_per_source === "all") {
      const counts = Object.fromEntries(Object.entries(result.sources ?? {}).filter(([, detail]) => (detail as any).status === "available").map(([source, detail]) => [source, pyInt((detail as any).count)]));
      if (!confirmAll || confirmAll !== confirmationToken(strategy, counts)) throw new ValueError("all-results retrieval requires --confirm-all with the token from preflight");
      const approval = requireStrategyApproval(store, strategy);
      approval.all_results = { strategy_digest: strategyDigest(strategy), preflight_digest: result.preflight_digest, expected_total: Object.values(counts).reduce((sum, count) => sum + count, 0), confirmed_at: now() };
      store.writeJson("approval.json", approval);
    }
    summary = await executeSearch(strategy, store, active, credentials, result);
  } finally { await active.aclose(); }
  printJson(summary);
  return strategy.mode === "review" && truthy(summary.source_failures) ? 2 : 0;
}

export async function approveCommand(runDir: string, suppliedDigest: string): Promise<number> {
  const store = new RunStore(resolvePath(runDir));
  const [strategy, manifest] = loadRun(store);
  if (strategy.mode !== "review") throw new ValueError("only review strategies require approval");
  const currentDigest = strategyDigest(strategy);
  if (suppliedDigest !== currentDigest) throw new ValueError("supplied strategy digest does not match the stored strategy");
  const existing = store.readJson("approval.json", { default: null });
  if (truthy(existing)) {
    if ((existing.strategy || {}).strategy_digest !== currentDigest) throw new ValueError("approval.json belongs to a different strategy");
    printJson(existing);
    return 0;
  }
  const approval = { schema_version: ARTIFACT_SCHEMA_VERSION, strategy: { strategy_digest: currentDigest, approved_at: now(), selected_variants: Object.fromEntries(Object.entries(strategy.strategies).map(([source, item]) => [source, item.selected_variant])) }, all_results: null };
  store.writeJson("approval.json", approval);
  manifest.status = "strategy_approved";
  store.writeManifest(manifest);
  printJson(approval);
  return 0;
}

export function loadRun(store: RunStore): [Strategy, Record<string, any>] {
  const strategy = loadStrategy(path.join(store.path, "strategy.json"));
  const manifest = store.readJson("manifest.json", { default: null });
  if (!isDict(manifest)) throw new ValueError("run directory has no manifest.json");
  if (pyStr(manifest.schema_version) !== ARTIFACT_SCHEMA_VERSION) throw new ValueError("v0.1 run directories must be re-planned with v0.2");
  if (manifest.strategy_digest !== strategyDigest(strategy)) throw new ValueError("strategy.json does not match the immutable run manifest");
  return [strategy, manifest];
}
export function requireStrategyApproval(store: RunStore, strategy: Strategy): Record<string, any> {
  const approval = store.readJson("approval.json", { default: null });
  if (!isDict(approval)) throw new ValueError("review strategy has not been approved");
  if ((approval.strategy || {}).strategy_digest !== strategyDigest(strategy)) throw new ValueError("review approval does not match the stored strategy");
  return approval;
}
export function validatePreflight(strategy: Strategy, result: Record<string, any>): void {
  if (result.strategy_digest !== strategyDigest(strategy)) throw new ValueError("preflight does not match the stored strategy");
  if (result.preflight_digest !== preflightDigest(result)) throw new ValueError("preflight artifact digest is invalid");
}

async function doctor(args: Arguments): Promise<number> {
  const credentials = Credentials.fromEnv();
  const selected = args.sources ? parseSources(args.sources) : [...SOURCES];
  const configuration = credentials.configurationStatus();
  const statuses: Record<string, Record<string, any>> = Object.fromEntries(selected.map(source => [source, { ...configuration[source] }]));
  if (!args.offline) {
    const question = Question.fromDict({ schema_version: "1", framework: "PICO", question: "Health intervention literature access check", components: { population: { text: "humans" }, intervention: { text: "health intervention" } } });
    const strategy = compileStrategy(question, { mode: "quick", limitPerSource: 1, sources: selected });
    const active = hooks.session(credentials);
    try {
      const results = await Promise.all(selected.map(async source => {
        try { return [source, null, await providerFor(source, active, credentials).count(strategy.strategies[source])] as const; }
        catch (error) { return [source, credentials.redact(errorText(error)), null] as const; }
      }));
      for (const [source, error, count] of results) Object.assign(statuses[source], { live: error === null ? "available" : "unavailable", test_query_count: count, error });
    } finally { await active.aclose(); }
  }
  const optional = new Set(args.sources ? [] : ["scopus"]);
  const ready = Object.entries(statuses).filter(([source, detail]) => !optional.has(source) || truthy(detail.configured)).every(([, detail]) => truthy(detail.configured) && (args.offline || detail.live === "available"));
  if (args.json) printJson({ ready, sources: statuses });
  else for (const [source, detail] of Object.entries(statuses)) {
    hooks.stdout(`${source}: ${detail.live || (detail.configured ? "configured" : "unconfigured")}\n`);
    if (truthy(detail.error)) hooks.stdout(`  ${detail.error}\n`);
  }
  return ready ? 0 : 2;
}

export function loadQuestion(file: string): Question { return Question.fromDict(loads(fs.readFileSync(file, "utf8"))); }
export function loadStrategy(file: string): Strategy { return Strategy.fromDict(loads(fs.readFileSync(file, "utf8"))); }
export function parseLimit(raw: string | null, { mode }: { mode: string }): number | string {
  if (raw === null) {
    if (mode === "review") throw new ValidationError("review mode requires --limit-per-source N or all");
    return 20;
  }
  if (casefold(raw) === "all") {
    if (mode !== "review") throw new ValidationError("all-results retrieval is available only in review mode");
    return "all";
  }
  let value: number;
  try { value = pyInt(raw); } catch { throw new ValidationError("--limit-per-source must be a positive integer or all"); }
  if (value <= 0) throw new ValidationError("--limit-per-source must be positive");
  return value;
}
export function selectSources(question: Question, credentials: Credentials, cliSources: string | null, cliExclude: string | null): string[] {
  const selected = cliSources ? parseSources(cliSources) : question.sources.length ? question.sources : defaultSources({ scopusConfigured: Boolean(credentials.scopus_api_key) });
  const excluded = new Set(question.exclude_sources);
  if (cliExclude) for (const source of parseSources(cliExclude)) excluded.add(source);
  const result = selected.filter(source => !excluded.has(source));
  if (!result.length) throw new ValidationError("all sources were excluded");
  return result;
}
export function parseSources(raw: string): string[] {
  const values = [...new Set(raw.split(",").map(part => casefold(pyStrip(part))).filter(Boolean))];
  const unknown = values.filter(value => !(SOURCES as readonly string[]).includes(value)).sort(cpCompare);
  if (unknown.length) throw new ValidationError(`unsupported sources: ${unknown.join(", ")}`);
  if (!values.length) throw new ValidationError("source list is empty");
  return values;
}
export function parseVariants(values: string[], { sources, precision }: { sources: string[]; precision: boolean }): Record<string, string> {
  if (precision && values.length) throw new ValidationError("--precision cannot be combined with --variant");
  if (precision) return Object.fromEntries(sources.map(source => [source, "precision"]));
  const variants: Record<string, string> = {};
  for (const raw of values) {
    const separator = raw.indexOf("=");
    const source = casefold(pyStrip(separator === -1 ? raw : raw.slice(0, separator)));
    const variant = casefold(pyStrip(separator === -1 ? "" : raw.slice(separator + 1)));
    if (separator === -1 || !(SOURCES as readonly string[]).includes(source) || !["sensitivity", "precision"].includes(variant)) throw new ValidationError("--variant must use SOURCE=sensitivity or SOURCE=precision");
    if (!sources.includes(source)) throw new ValidationError(`--variant source is not selected: ${source}`);
    if (Object.hasOwn(variants, source)) throw new ValidationError(`duplicate --variant for source: ${source}`);
    variants[source] = variant;
  }
  return variants;
}

export function yearsAgo(value: string, years: number): string {
  const [year, month, day] = value.split("-").map(Number);
  if (year - years < 1 || year - years > 9999) throw new ValueError(`year ${year - years} is out of range`);
  let result = utcDate(year - years, month, day);
  if (result.getUTCMonth() + 1 !== month) result = utcDate(year - years, month, 28);
  return result.toISOString().slice(0, 10);
}
export function session(credentials: Credentials): HttpSession { return new HttpSession({ intervals: { ncbi: credentials.ncbi_api_key ? 0.1 : 0.34, "semantic-scholar": 1.0 } }); }
