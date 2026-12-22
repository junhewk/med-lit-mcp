/**
 * Differential test: the same review, step by step, through Python med-lit-mcp 0.4.0 and the
 * TypeScript port, with the same HTTP answers; then every tool result and every file each wrote is
 * compared after normalizing what must differ (temporary paths, random ids, clock times, version).
 *
 *   node --import tsx test/differential/run.mts record <cassette>        Python, live network: records
 *   node --import tsx test/differential/run.mts compare <cassette> <out> [--bundle]
 *
 * <out> receives python.json, typescript.json and differences.txt. With --bundle the port runs from
 * server/evidence-review.mjs (pnpm build) instead of src/. The run uses its own temporary folders and a
 * placeholder contact address, never real settings, keys or an email.
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

const repo = path.resolve(import.meta.dirname, "..", "..");
const CONTACT = "med-lit-differential@example.org";
const QUESTION = {
  framework: "PCC",
  question: "How are large language models used in shared decision making in healthcare?",
  components: {
    population: { groups: [{ text: "patients", synonyms: ["clinicians"] }] },
    concept: { groups: [{ text: "large language models", synonyms: ["ChatGPT", "LLM"] }] },
    context: { groups: [{ text: "shared decision making" }] },
  },
  filters: { from_date: "2023-01-01", to_date: "2025-12-31" },
};
const SOURCES = ["pubmed", "pmc", "openalex", "semantic-scholar"];
const KEY = /large language models?|LLMs?\b|ChatGPT|GPT-4|chatbots?/i;
const SDM = /shared decision[- ]making/i;

type Exchange = { call: string; args: unknown; result: unknown };

class Client {
  private next = 1;
  private waiting = new Map<number, (message: any) => void>();
  private child: ChildProcess;
  constructor(command: string[], env: NodeJS.ProcessEnv, cwd: string) {
    this.child = spawn(command[0], command.slice(1), { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    readline.createInterface({ input: this.child.stdout! }).on("line", line => {
      const message = JSON.parse(line);
      this.waiting.get(message.id)?.(message);
      this.waiting.delete(message.id);
    });
    this.child.stderr!.on("data", chunk => fs.appendFileSync(path.join(cwd, "server.stderr"), chunk));
    // A server that exits fails every request still waiting, instead of leaving it to time out.
    this.child.on("exit", code => {
      for (const resolve of this.waiting.values()) resolve({ error: { code: -1, message: `server exited (${code}); see ${cwd}/server.stderr` } });
      this.waiting.clear();
    });
  }
  request(method: string, params: unknown = {}): Promise<any> {
    const id = this.next++;
    this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 600_000);
      this.waiting.set(id, message => { clearTimeout(timer); resolve(message); });
    });
  }
  notify(method: string): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }
  close(): Promise<void> {
    this.child.stdin!.end();
    return new Promise(resolve => this.child.on("exit", () => resolve()));
  }
}

type Label = "python" | "typescript";

/** A server of either implementation whose folders all lie under root. */
function server(label: Label, root: string, cassette: string, mode: "record" | "replay", bundle: boolean): Client {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"), LANG: "C.UTF-8",
    MED_LIT_STATE_DIR: path.join(root, "state"), MED_LIT_CONFIG_DIR: path.join(root, "config"),
    MED_LIT_PROJECTS_DIR: path.join(root, "projects"), NCBI_EMAIL: CONTACT,
    MED_LIT_CASSETTE: cassette, MED_LIT_CASSETTE_MODE: mode, TZ: "UTC",
  };
  fs.mkdirSync(env.HOME!, { recursive: true });
  let command: string[];
  // MED_LIT_DIFF_SELF=1 runs Python on both sides: a check that the comparison itself is noise-free.
  if (label === "python" || process.env.MED_LIT_DIFF_SELF === "1") {
    env.PYTHONPATH = path.join(repo, "test", "differential", "py");
    command = [path.join(repo, ".venv", "bin", "python"), "-m", "med_lit_mcp"];
  } else {
    env.NODE_OPTIONS = `--import=${path.join(repo, "test", "differential", "replay.mjs")}`;
    command = bundle
      ? [process.execPath, path.join(repo, "server", "evidence-review.mjs"), "mcp"]
      : [process.execPath, "--import", import.meta.resolve("tsx"), path.join(repo, "src", "main.ts"), "mcp"];
  }
  return new Client(command, env, root);
}

/** Log every exchange; `call` returns a tool's structured result, or its error text. */
function recorder(client: Client) {
  const log: Exchange[] = [];
  const raw = async (method: string, params: unknown) => {
    const response = await client.request(method, params);
    log.push({ call: method, args: params, result: response.result ?? response.error });
    return response;
  };
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const response = await client.request("tools/call", { name, arguments: args });
    const result = response.result;
    log.push({ call: name, args, result: result ?? response.error });
    if (!result) throw new Error(`${name}: ${JSON.stringify(response.error)}`);
    if (result.isError) return { error: result.content[0].text };
    if (result.structuredContent) {
      const value = result.structuredContent;
      return Object.keys(value).length === 1 && "result" in value ? value.result : value;
    }
    return result.content;
  };
  return { log, raw, call };
}

/** One review through one server; returns every exchange and the files it wrote. */
async function review(label: Label, cassette: string, mode: "record" | "replay", bundle: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `med-lit-diff-${label}-`)));
  const client = server(label, root, cassette, mode, bundle);
  const { log, raw, call } = recorder(client);

  await raw("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "med-lit-diff", version: "1" } });
  client.notify("notifications/initialized");
  await raw("tools/list", {});
  await raw("prompts/list", {});
  for (const topic of ["workflow", "research", "question", "screening", "fetch", "wiki", "extraction", "duplicates", "synthesis", "ontology", "report", "evaluation"]) {
    await call("guide", { topic });
  }
  await call("med_lit_settings", {});
  await call("research_next", {});
  await call("create_project", { name: "Differential review" });
  await call("research_next", {});
  // MED_LIT_DIFF_MODE=basic runs a basic review (titles and abstracts, then the report).
  const researchMode = process.env.MED_LIT_DIFF_MODE === "basic" ? "basic" : "full";
  await call("project_settings", { changes: { "research.mode": researchMode, "fetch.limit": 3, "wiki.max_pages": 1, "wiki.min_sources": 1 } });
  await call("research_next", {});
  const checked = await call("validate_question", { question: QUESTION, sources: SOURCES });
  let run = await call("start_search", { question_id: checked.question_id, limit_per_source: 8, wait_seconds: 240 });
  const runId: string = run.run_id;
  while (run.search_status === "running") run = await call("resume_search", { run_id: runId, wait_seconds: 120 });

  const included: string[] = [];
  for (let turn = 0; turn < 80; turn++) {
    const step = await call("research_next", { run_id: runId });
    if (step.error || step.step === "done" || step.step === "search_failed") break;
    if (step.step === "wait") {
      await call("resume_search", { run_id: runId, wait_seconds: 120 });
    } else if (step.step === "criteria") {
      await call("set_screening_criteria", {
        run_id: runId,
        include: ["Uses a large language model or chatbot", "Concerns clinical or shared decision making"],
        exclude: ["Not about patient care"],
        reasons: { I1: "The question is about large language models", I2: "The question is about decisions in healthcare", E1: "The question is set in healthcare" },
      });
    } else if (step.step === "triage") {
      const batch = await call("next_triage_batch", { run_id: runId });
      if (batch.items?.length) {
        await call("record_triage_scores", {
          run_id: runId, revision: batch.revision,
          scores: batch.items.map((item: any) => ({ uid: item.uid, score: KEY.test(item.title ?? "") ? 3 : 1 })),
        });
      }
    } else if (step.step === "screen") {
      const batch = await call("next_screening_batch", { run_id: runId });
      if (!batch.items?.length) continue;
      const decisions = batch.items.map((item: any) => decide(item));
      for (const d of decisions) if (d.decision === "include") included.push(d.uid);
      await call("record_screening_decisions", { run_id: runId, revision: batch.revision, decisions });
    } else if (step.step === "screening") {
      await call("research_next", { run_id: runId, confirm: "stop_screening" });
    } else if (step.step === "uncertain") {
      const listed = await call("list_articles", { run_id: runId, decision: "uncertain" });
      for (const item of listed.items ?? []) {
        await call("review_article", { run_id: runId, uid: item.uid, decision: "exclude", reason: "Researcher: no abstract to judge", criterion: "I1" });
      }
    } else if (step.step === "fetch") {
      await call("fetch_articles", { run_id: runId });
    } else if (step.step === "wiki") {
      await wiki(call, runId, included);
    } else if (step.step === "report") {
      await report(call, runId);
    } else {
      break;
    }
  }
  await call("get_run_status", { run_id: runId });
  await call("list_articles", { run_id: runId, limit: 200 });
  await call("list_runs", {});
  await call("list_projects", {});
  await call("find_entities", { query: "language" });
  await raw("prompts/get", { name: "screen_run", arguments: { run_id: runId } });
  await client.close();
  return { log, files: collect(root), root };
}

/** The screening decision a careful reader would make, from the record's own words. */
function decide(item: any): Record<string, unknown> {
  const abstract: string = item.abstract ?? "";
  const title: string = item.title ?? "";
  for (const text of [abstract, title]) {
    const match = KEY.exec(text);
    if (match) {
      const start = Math.max(0, match.index - 30);
      const evidence = text.slice(start, Math.min(text.length, match.index + match[0].length + 30)).trim();
      return { uid: item.uid, decision: "include", reason: "Uses a language model in care decisions", evidence };
    }
  }
  if (!abstract.trim()) return { uid: item.uid, decision: "uncertain", reason: "No abstract to judge" };
  return { uid: item.uid, decision: "exclude", reason: "No language model is used", evidence: title.slice(0, 80).trim(), criterion: "I1" };
}

type Call = (name: string, args?: Record<string, unknown>) => Promise<any>;

async function wiki(call: Call, runId: string, included: string[]): Promise<void> {
  for (let turn = 0; turn < 40; turn++) {
    const plan = await call("wiki_tasks", { run_id: runId });
    if (plan.error) return;
    if (plan.step === "extract") {
      const page = await call("next_wiki_article", { run_id: runId });
      if (!Array.isArray(page) || page.length < 2) continue;
      const header = JSON.parse(page[0].text);
      const text = page[1].text.replace(/^<article[^>]*>\n/, "").replace(/\n<\/article>$/, "");
      const entities: Record<string, unknown>[] = [];
      const llm = KEY.exec(text), sdm = SDM.exec(text);
      if (llm) entities.push({ name: "large language model", entity_type: "TECHNOLOGY", description: "A language model used in the study.", mention: llm[0], role: "intervention" });
      if (sdm) entities.push({ name: "shared decision making", entity_type: "CONCEPT", description: "Decisions shared by patients and clinicians.", mention: sdm[0], role: "context" });
      const relationships = llm && sdm
        ? [{ source: "large language model", target: "shared decision making", relationship: "supports", evidence: text.slice(llm.index, llm.index + 120).trim() }]
        : [];
      await call("record_extraction", { run_id: runId, uid: header.uid, content_sha256: header.content_sha256, page: header.page, entities, relationships });
    } else if (plan.step === "duplicates") {
      const listed = await call("list_duplicate_candidates", { run_id: runId });
      const pairs = listed.candidates ?? listed.items ?? [];
      if (!pairs.length) return;
      await call("resolve_duplicates", {
        decisions: pairs.map((pair: any) => ({ entity_id: pair.entity_id ?? pair.entity?.id, candidate_id: pair.candidate_id ?? pair.candidate?.id, action: "distinct", reason: "Different things" })),
      });
    } else if (plan.step === "synthesize") {
      const next = await call("next_synthesis", { run_id: runId, min_sources: 1 });
      if (next.error || next.done) return;
      const cited = included.filter(uid => JSON.stringify(next).includes(uid)).slice(0, 3);
      const refs = cited.map(uid => `[${uid}]`).join(" ") || "";
      const synthesis = `## Overview\n\n${next.name ?? "This entity"} appears in the reviewed studies ${refs}. `
        + "The studies describe how it is used and what it was measured against, in their own settings. ".repeat(3);
      await call("record_synthesis", {
        entity_id: next.id, input_digest: next.input_digest, summary: `${next.name ?? "It"} as the reviewed studies describe it.`,
        synthesis, key_aspects: ["use in care"], related_entities: [],
      });
    } else if (plan.step === "export") {
      await call("export_wiki", {});
      return;
    } else {
      return;
    }
  }
}

async function report(call: Call, runId: string): Promise<void> {
  const articles: any[] = [];
  let offset = 0;
  for (let turn = 0; turn < 20; turn++) {
    const portion = await call("next_report", { run_id: runId, offset });
    if (portion.error) return;
    articles.push(...(portion.articles ?? []));
    // `next` is an instruction: "Call next_report(run_id=..., offset=N) for the next articles."
    const next = /offset=(\d+)/.exec(String(portion.next ?? ""));
    if (!portion.remaining || !next) break;
    offset = Number(next[1]);
  }
  const findings = articles.slice(0, 3).flatMap(article => {
    const text: string = article.abstract ?? article.text ?? article.evidence ?? "";
    const quote = text.split(/(?<=\.)\s/)[0]?.slice(0, 200).trim();
    return quote ? [{ uid: article.uid, finding: "What this study reports about language models in decisions", quote }] : [];
  });
  const cite = articles.slice(0, 2).map(a => `[${a.uid}]`).join(" ");
  await call("record_report", {
    run_id: runId,
    answer: `The included studies describe language models supporting shared decisions ${cite}.`,
    findings,
    body: `## Evidence\n\nThe studies ${cite} report early, mostly descriptive work.`,
    limitations: ["Few studies, mostly descriptive"],
  });
}

/** Every file a review wrote (projects, state; not config), as text, and the database's rows. */
function collect(root: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const rel = path.relative(root, full);
      if (/\.sqlite3(-wal|-shm)?$|\.lock$|server\.stderr$|\.log$/.test(rel)) continue;
      out[rel] = fs.readFileSync(full, "utf8");
    }
  };
  for (const top of ["projects", "state"]) if (fs.existsSync(path.join(root, top))) walk(path.join(root, top));
  const db = path.join(root, "projects", "Differential review", ".med-lit", "med-lit.sqlite3");
  if (fs.existsSync(db)) {
    const conn = new DatabaseSync(db, { readOnly: true });
    const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
    for (const { name } of tables) out[`db:${name}`] = conn.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all();
    out["db:user_version"] = conn.prepare("PRAGMA user_version").get();
    conn.close();
  }
  return out;
}

/** Replace what legitimately differs between two runs with stable placeholders. */
function normalizer(root: string) {
  const ids = new Map<string, string>();
  return (value: unknown): string => {
    let text = JSON.stringify(value, null, 1);
    text = text.split(root).join("<ROOT>").split(JSON.stringify(root).slice(1, -1)).join("<ROOT>");
    text = text.replace(/\b[0-9a-f]{32}\b/g, id => {
      if (!ids.has(id)) ids.set(id, `<ID${ids.size + 1}>`);
      return ids.get(id)!;
    });
    // Report file names carry a run id's first eight characters.
    for (const [id, name] of ids) text = text.replace(new RegExp(`\\b${id.slice(0, 8)}\\b`, "g"), `${name.slice(0, -1)}:8>`);
    text = text.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\+00:00|Z)?/g, "<TIME>");
    text = text.replace(/\b0\.[45]\.0\b/g, "<VERSION>");
    // These hash content that includes creation times, so they differ between any two runs.
    text = text.replace(/((?:preflight|strategy)_digest\\*"\s*:\s*\\*")[0-9a-f]{64}/g, "$1<DIGEST>");
    return text;
  };
}

/**
 * A review Python made, opened by one server: the calls a researcher makes on returning to it.
 * Both servers open the same root in turn (paths in the registry are absolute), restored between.
 */
async function reopen(label: Label, root: string, cassette: string, bundle: boolean) {
  const client = server(label, root, cassette, "replay", bundle);
  const { log, raw, call } = recorder(client);
  await raw("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "med-lit-diff", version: "1" } });
  client.notify("notifications/initialized");
  const projects = await call("list_projects", {});
  const runs = await call("list_runs", { project: "Differential review" });
  const runId: string = runs[0].run_id;
  await call("get_run_status", { run_id: runId });
  await call("research_next", { run_id: runId });
  await call("list_articles", { run_id: runId, limit: 200 });
  await call("list_articles", { run_id: runId, decision: "include" });
  await call("project_settings", { project: "Differential review" });
  await call("wiki_tasks", { run_id: runId });
  await call("next_wiki_article", { run_id: runId });
  await call("next_synthesis", { run_id: runId });
  await call("list_duplicate_candidates", { project: "Differential review" });
  await call("find_entities", { query: "language", project: "Differential review" });
  for (let offset = 0; offset < 100;) {
    const portion = await call("next_report", { run_id: runId, offset });
    const next = /offset=(\d+)/.exec(String(portion.next ?? ""));
    if (portion.error || !portion.remaining || !next) break;
    offset = Number(next[1]);
  }
  await call("export_wiki", { project: "Differential review" });
  await call("med_lit_settings", {});
  await raw("prompts/get", { name: "build_wiki", arguments: { run_id: runId } });
  await client.close();
  return { log, files: collect(root), root, projects };
}

type Side = { log: Exchange[]; files: Record<string, unknown>; root: string };

/** Write both sides normalized and every difference; returns the count. */
function compare(python: Side, typescript: Side, out: string): { calls: number[]; files: number; differences: number } {
  const normal = { python: normalizer(python.root), typescript: normalizer(typescript.root) };
  const differences: string[] = [];
  const steps = Math.max(python.log.length, typescript.log.length);
  for (let i = 0; i < steps; i++) {
    const a = python.log[i], b = typescript.log[i];
    const left = a ? normal.python(a) : "(none)", right = b ? normal.typescript(b) : "(none)";
    if (left !== right) differences.push(`call ${i + 1} (${a?.call ?? b?.call}):\n--- python\n${left}\n+++ typescript\n${right}\n`);
  }
  // File names hold run ids and hashes too: compare under normalized names.
  const rename = (files: Record<string, unknown>, normalize: (v: unknown) => string) =>
    Object.fromEntries(Object.entries(files).map(([name, content]) => [JSON.parse(normalize(name)), content]));
  const left = rename(python.files, normal.python), right = rename(typescript.files, normal.typescript);
  const names = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  for (const name of names) {
    const a = name in left ? normal.python(left[name]) : "(missing)";
    const b = name in right ? normal.typescript(right[name]) : "(missing)";
    if (a !== b) differences.push(`file ${name}:\n--- python\n${a}\n+++ typescript\n${b}\n`);
  }
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "python.json"), normal.python({ log: python.log, files: left }));
  fs.writeFileSync(path.join(out, "typescript.json"), normal.typescript({ log: typescript.log, files: right }));
  fs.writeFileSync(path.join(out, "differences.txt"), differences.join("\n"));
  return { calls: [python.log.length, typescript.log.length], files: names.length, differences: differences.length };
}

async function main(): Promise<void> {
  const [mode, cassetteArg, outArg] = process.argv.slice(2);
  if (!mode || !cassetteArg || (mode !== "record" && mode !== "live" && !outArg)) {
    console.error("usage: run.mts record <cassette> | live <cassette> [--bundle] | compare <cassette> <out> [--bundle] | compat <cassette> <out> [--bundle]");
    process.exit(2);
  }
  const cassette = path.resolve(cassetteArg);
  fs.mkdirSync(cassette, { recursive: true });
  if (mode === "record" || mode === "live") {
    // live: the port against the real databases (its responses are recorded too).
    const result = await review(mode === "live" ? "typescript" : "python", cassette, "record", process.argv.includes("--bundle"));
    fs.writeFileSync(`${cassette}.log.json`, JSON.stringify(result.log, null, 1));
    console.log(JSON.stringify({ recorded: cassette, calls: result.log.length, files: Object.keys(result.files).length, root: result.root }));
    return;
  }
  const out = path.resolve(outArg);
  for (const name of fs.readdirSync(cassette)) if (name.startsWith("misses")) fs.rmSync(path.join(cassette, name));
  const bundle = process.argv.includes("--bundle");
  const misses = () => fs.readdirSync(cassette).filter(name => name.startsWith("misses"));
  if (mode === "compat") {
    // Python makes the review; then each server reopens the same state, restored in between.
    const made = await review("python", cassette, "replay", false);
    const snapshot = `${made.root}.snapshot`;
    fs.cpSync(made.root, snapshot, { recursive: true });
    const python = await reopen("python", made.root, cassette, false);
    fs.rmSync(made.root, { recursive: true, force: true });
    fs.cpSync(snapshot, made.root, { recursive: true });
    const typescript = await reopen("typescript", made.root, cassette, bundle);
    console.log(JSON.stringify({ ...compare(python, typescript, out), misses: misses() }));
    return;
  }
  const python = await review("python", cassette, "replay", false);
  const typescript = await review("typescript", cassette, "replay", bundle);
  console.log(JSON.stringify({ ...compare(python, typescript, out), misses: misses() }));
}

await main();
