/**
 * Bot projects: a frozen question and criteria, searched on a schedule (a Hermes cron job) (bot.py).
 *
 * A bot project has one standing run that every scheduled run adds to. One scheduled run is:
 *
 *     bot_start   lock the project and search the look-back window; articles new to the standing
 *                 run wait as candidates
 *     bot_next    the next piece of work for the agent: triage the candidates' titles (the best-scored
 *                 bot.max_new_articles, at most 20, are kept), screen them, fetch, wiki tasks, until
 *                 the run's capped work is done
 *     bot_finish  refresh the wiki, write updates/<date>.md and release the lock; the returned
 *                 message is the run's report, or [SILENT] when nothing happened
 *
 * The question and criteria change through researcher-approved management or `setup bot --edit`,
 * which records each version: new criteria re-screen everything collected (articles that become
 * excludes are withdrawn from the wiki), and a new question backfills from the bot's start date.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isFile } from "./compat/paths.ts";
import {
  ValueError, deepcopy, errorText, fromisoformat, isOSError, isoformat, pySlice, pyStrip, same, strRepr, todayIso, truthy,
} from "./compat/py.ts";
import { JSONDecodeError } from "./compat/json.ts";
import { COMMAND } from "./config.ts";
import { processAlive } from "./platforms.ts";
import { type Project, createProject, getProject, newRunDir } from "./projects.ts";
import { isEligible } from "./runs.ts";
import * as screening from "./screening.ts";
import * as search from "./search.ts";
import { applyChanges, loadSettings, writeSettings } from "./settings.ts";
import { MANIFEST_VERSION, RUN_FILE, atomicJson, atomicText, database, lockedRun, now, readJson, saveRun, withFileLock } from "./store.ts";
import * as triage from "./triage.ts";
import * as wiki from "./wiki.ts";

export const BOT_FILE = "bot.json";
export const UPDATES = "updates";
export const SILENT = "[SILENT]";
// A run holds its project while the server process that started it is alive and still writing.
// Hermes stops a cron run after 10 idle minutes, so an hour without writes means it is gone.
export const STALE = 60 * 60 * 1000;
export const SEARCH_WAIT = 200; // seconds a bot tool waits for its search before handing back
export const MAX_TASK_REPEATS = 2; // the same wiki task handed out three times with no progress ends the run

/** The self-contained instruction a scheduled job runs. */
export function cronPrompt(name: string): string {
  return (
    `You are the med-lit literature bot for the project "${name}". Work only with the med-lit tools.\n`
    + `1. Call bot_start(project="${name}"). If it reports busy, reply with its message and stop.\n`
    + `2. Call bot_next(project="${name}") and do exactly what its "do" says, then call bot_next again. `
    + 'When it gives a wiki "task", call delegate_task with that task text as the goal, wait for the '
    + "subagent to finish, then call bot_next again.\n"
    + `3. When bot_next says finish, call bot_finish(project="${name}") and reply with its "message" `
    + "exactly, nothing else.\n"
    + "Keep calling tools until bot_finish: never end your reply before it, and never reply with a plan or "
    + "a note to yourself. If you cannot go on (a tool keeps failing), reply with [CRON_FAILURE] on the "
    + "first line, then say why.\n"
    + "Triage: score each title alone 0-3 by what the study is about, not by shared words. "
    + "Screening: judge only the title and abstract against the criteria; include and exclude need a "
    + "verbatim quote as evidence; when unsure choose uncertain, and the researcher will decide."
  );
}

const statePath = (project: Project): string => path.join(project.work, BOT_FILE);
const get = (d: any, key: string, fallback: any = null): any => (d !== null && typeof d === "object" && Object.hasOwn(d, key) ? d[key] : fallback);
const last = <T>(values: T[]): T => values[values.length - 1];

/** The bot state under its lock, written back if the body changed it (and did not raise). */
async function withState<T>(project: Project, body: (state: Record<string, any>) => T | Promise<T>): Promise<T> {
  const file = statePath(project);
  return withFileLock(file.slice(0, -path.extname(file).length) + ".lock", async () => {
    const state: Record<string, any> = isFile(file) ? readJson(file) : {};
    const before = deepcopy(state);
    const result = await body(state);
    if (!same(state, before)) atomicJson(file, state);
    return result;
  });
}

export function readState(project: Project): Record<string, any> {
  const file = statePath(project);
  if (!isFile(file)) {
    // 2.2 exception: was "…; create one with `uvx med-lit-mcp setup bot`"
    throw new ValueError(`'${project.name}' is not a bot project; create one with \`${COMMAND} setup bot\``);
  }
  return readJson(file);
}

function botProject(name: string | null): Project {
  const project = getProject(name);
  if (project.mode !== "bot") throw new ValueError(`'${project.name}' is an interactive project; bot tools work only on bot projects`);
  return project;
}

/** read_state, None for (OSError, ValueError) as Python caught them. */
function stateOrNull(project: Project): Record<string, any> | null {
  try {
    return readState(project);
  } catch (error) {
    if (isOSError(error) || error instanceof ValueError || error instanceof JSONDecodeError) return null;
    throw error;
  }
}

export function botBrief(project: Project): Record<string, unknown> {
  const state = stateOrNull(project);
  if (state === null) return { status: "unknown" };
  const history = get(state, "history");
  const lastRun = truthy(history) ? last(history as any[]) : null;
  return {
    status: get(state, "status"),
    schedule: get(state, "schedule"),
    running: truthy(get(state, "active")),
    last_run: truthy(lastRun) ? Object.fromEntries(["finished_at", "new_articles", "report"].map(k => [k, get(lastRun, k)])) : null,
  };
}

/** The search updates a run covers (a run that finished a stopped one covers both). */
function updateNumbers(run: any): number[] {
  if (!truthy(run)) return [];
  const updates = get(run, "updates");
  if (truthy(updates)) return updates;
  return truthy(get(run, "update")) ? [run.update] : [];
}

/** The newest bot update whose work the wiki may include: the running run's, else the last run's. */
export function latestUpdate(project: Project): number | null {
  if (project.mode !== "bot") return null;
  const state = stateOrNull(project);
  if (state === null) return null;
  const history = get(state, "history");
  const lastRun = truthy(history) ? last(history as any[]) : null;
  let numbers = updateNumbers(get(state, "active"));
  if (!numbers.length) numbers = updateNumbers(lastRun);
  return numbers.length ? Math.max(...numbers) : null;
}

/** The machine's local date: the day a scheduled run belongs to (05:30 KST is still yesterday in UTC). */
const today = (): string => todayIso(new Date());

/** date.fromisoformat(day) + days, as an ISO date. */
function addDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86_400_000).toISOString().slice(0, 10);
}

/** A new, empty bot project with its standing run, question version 1 and criteria revision 1. */
export async function createBot(
  name: string,
  question: Record<string, any>,
  sources: string[],
  criteria: Record<string, string[]>,
  options: { schedule: string; changes?: Record<string, unknown> | null; path?: string | null },
): Promise<Project> {
  const { schedule, changes = null, path: folder = null } = options;
  if (sources.includes("europepmc")) {
    throw new ValueError("Bots cannot search europepmc; choose pubmed, pmc, openalex, semantic-scholar or scopus");
  }
  const { include, exclude } = screening.normalizeCriteria(get(criteria, "include", []), get(criteria, "exclude", []));
  await search.validateQuestion(question, sources, null, { repairSentences: true }); // a rejected question creates nothing
  const project = await createProject(name, folder, { mode: "bot" });
  if (truthy(changes)) writeSettings(project.root, applyChanges(loadSettings(project.root), changes!));
  const checked = await search.validateQuestion(question, sources, project, { repairSentences: true });
  const [runId, runPath] = newRunDir(project);
  atomicJson(path.join(runPath, "question.json"), checked.normalized_question);
  const config = loadSettings(project.root).search;
  saveRun(runPath, {
    schema_version: MANIFEST_VERSION,
    run_id: runId,
    created_at: now(),
    search_status: "complete",
    sources: checked.sources,
    limit_per_source: config.per_source,
    preprint_allow: config.preprint_allow,
    bot: true,
    articles: {},
  });
  await screening.setCriteria(runId, include, exclude);
  await withState(project, state => {
    Object.assign(state, {
      version: 1,
      run_id: runId,
      created_at: now(),
      start_date: today(),
      schedule,
      status: "active",
      hermes: {},
      questions: [{ version: 1, set_at: now(), question: checked.normalized_question, sources: checked.sources }],
      criteria: [{ version: 1, set_at: now(), include, exclude }],
      backfill: null,
      active: null,
      history: [],
    });
  });
  return project;
}

function runPathOf(project: Project, state: Record<string, any>): string {
  const dir = path.join(project.runs, state.run_id);
  if (!isFile(path.join(dir, RUN_FILE))) throw new ValueError(`The bot's standing run ${state.run_id} is missing from ${project.runs}`);
  return dir;
}

function lastWrite(project: Project, state: Record<string, any>): number {
  const files = [path.join(project.runs, state.run_id, RUN_FILE), project.db, project.db + "-wal"];
  const stamps: number[] = [];
  for (const file of files) {
    try {
      stamps.push(fs.statSync(file).mtimeMs);
    } catch {
      // not there
    }
  }
  const started = fromisoformat(state.active.started_at).ms;
  return Math.max(started, ...stamps);
}

/** Whether the run that holds the project is still going (not crashed, not hung). */
export function runAlive(project: Project, state: Record<string, any>): boolean {
  const pid = get(get(state, "active"), "pid");
  const number = typeof pid === "number" ? Math.trunc(pid) : typeof pid === "string" && /^\s*[+-]?\d+\s*$/.test(pid) ? Number(pid) : null;
  if (number !== null && !hooks.processAlive(number)) return false;
  return Date.now() - lastWrite(project, state) < STALE;
}

export async function botStart(name: string | null): Promise<Record<string, unknown>> {
  const project = botProject(name);
  const settings = loadSettings(project.root);
  const bot = settings.bot!;
  const started = new Date();
  let state!: Record<string, any>;
  let fromDate = "", backfill: any = null, current: any = null, runPath = "";
  const busy = await withState(project, live => {
    state = live;
    if (get(live, "status") !== "active") {
      const status = get(live, "status");
      // 2.2 exception: was "…; resume it with `uvx med-lit-mcp setup bot --edit`"
      throw new ValueError(`This bot is ${status === null ? "None" : status}; resume it with \`${COMMAND} setup bot --edit\``);
    }
    const active = get(live, "active");
    if (truthy(active) && runAlive(project, live)) {
      return { busy: true, message: SILENT, note: `A run of this bot started at ${active.started_at} is still in progress` };
    }
    let carried: Record<string, unknown> = {};
    if (truthy(active)) {
      // The run stopped before bot_finish: this run finishes its work and reports it too.
      live.history.push({ ...active, finished_at: now(), outcome: "stopped before bot_finish; reported by the next run" });
      carried = {
        covers_from: get(active, "covers_from", active.started_at),
        updates: updateNumbers(active),
        withdrawn: get(active, "withdrawn", []),
        stopped_runs: get(active, "stopped_runs", 0) + 1,
      };
    }
    const window = addDays(today(), -bot.lookback_days);
    backfill = get(live, "backfill");
    fromDate = truthy(backfill) ? [window, backfill.from_date.slice(0, 10)].sort()[0] : window;
    live.active = {
      started_at: isoformat(started),
      covers_from: isoformat(started),
      pid: process.pid,
      from_date: fromDate,
      backfill: truthy(backfill),
      update: null,
      updates: [],
      withdrawn: [],
      stopped_runs: 0,
      ...carried,
    };
    current = last(live.questions as any[]);
    runPath = runPathOf(project, live);
    return null;
  });
  if (busy) return busy;
  let result: Record<string, any>;
  try {
    const number = await lockedRun(runPath, manifest => get(manifest, "updates", []).length + 1, { write: false });
    result = await search.startUpdate(
      runPath,
      current.question,
      truthy(settings.search.sources) ? settings.search.sources! : current.sources,
      { fromDate, perSource: settings.search.per_source, cap: Math.min(bot.max_new_articles, triage.SESSION_SIZE), waitSeconds: SEARCH_WAIT },
    );
    await withState(project, live => {
      live.active.update = number;
      live.active.updates = [...get(live.active, "updates", []), number];
    });
  } catch (error) {
    if (!(isOSError(error) || error instanceof ValueError)) throw error;
    result = { search_error: pySlice(errorText(error), 0, 300) };
  }
  const searched: Record<string, unknown> = {};
  for (const key of ["search_status", "search_error", "source_failures"]) if (truthy(get(result, key))) searched[key] = result[key];
  return {
    ...project.summary(),
    run_id: state.run_id,
    window: `published ${fromDate} or later` + (truthy(backfill) ? " (backfill for a new question)" : ""),
    search: searched,
    next: `Call bot_next(project=${strRepr(project.name)}) and follow it until it says finish.`,
  };
}

function finishStep(project: Project, reason: string): Record<string, unknown> {
  return { step: "finish", reason, do: `Call bot_finish(project=${strRepr(project.name)}) and reply with its message exactly.` };
}

/** Articles in the wiki whose current decision is no longer include. */
async function withdrawExcluded(project: Project, dir: string, minSources: number): Promise<string[]> {
  return lockedRun(dir, manifest => database(project.db, conn => {
    const withdrawn: string[] = [];
    const revision = get(manifest, "selection_revision");
    for (const [uid, item] of Object.entries(manifest.articles as Record<string, any>)) {
      const decided = same(get(get(item, "screening") ?? {}, "revision"), revision);
      if (!decided || isEligible(item, revision)) continue;
      if (conn.execute("SELECT 1 FROM articles WHERE uid=?", [uid]).fetchone() === null) continue;
      wiki.withdrawArticle(conn, uid, minSources);
      Object.assign(item, { fetch: "pending", wiki: "pending", withdrawn_at: now() });
      for (const key of ["text_file", "content_sha256", "fetched_at"]) delete item[key];
      withdrawn.push(uid);
    }
    if (withdrawn.length) saveRun(dir, manifest);
    return withdrawn;
  }));
}

function synthesesSince(project: Project, startedAt: string): { entity: string; version: number }[] {
  return database(project.db, conn => conn.execute(
    `SELECT e.canonical_name, y.version FROM kg_syntheses y JOIN kg_entities e ON e.id = y.entity_id
                   WHERE y.compiled_at >= ? ORDER BY y.compiled_at`,
    [startedAt],
  ).fetchall().map(r => ({ entity: r.canonical_name, version: r.version })));
}

/** Entity pages the running bot run may still write, or None outside a bot run. */
export function synthesisAllowance(project: Project): number | null {
  if (project.mode !== "bot") return null;
  const state = stateOrNull(project);
  if (state === null) return null;
  const active = get(state, "active");
  if (!truthy(active)) return null;
  const settings = loadSettings(project.root);
  return Math.max(0, settings.bot!.max_syntheses - synthesesSince(project, active.started_at).length);
}

export async function botNext(name: string | null): Promise<Record<string, unknown>> {
  const project = botProject(name);
  const settings = loadSettings(project.root);
  const state = readState(project);
  const active = get(state, "active");
  if (!truthy(active)) throw new ValueError(`No bot run is in progress; call bot_start(project=${strRepr(project.name)}) first`);
  const dir = runPathOf(project, state);
  const runId = state.run_id;
  const running = await lockedRun(dir, async manifest => {
    await search.poll(dir, manifest);
    const value = manifest.search_status === "running";
    if (screening.requeueVague(manifest)) saveRun(dir, manifest);
    return value;
  });
  if (running && (await search.wait(dir, SEARCH_WAIT)).search_status === "running") {
    return { step: "wait", do: `The search is still running; call bot_next(project=${strRepr(project.name)}) again.` };
  }
  const cap = Math.min(settings.bot!.max_new_articles, triage.SESSION_SIZE);
  const triageStep = {
    step: "triage",
    run_id: runId,
    do: (
      `Call next_triage_batch(run_id='${runId}'), score every title 0-3 as it says, and call `
      + `record_triage_scores(run_id='${runId}', revision=<its revision>, scores=[...]). Repeat until `
      + `remaining is 0, then call bot_next(project=${strRepr(project.name)}).`
    ),
  };
  const early = await lockedRun(dir, manifest => {
    if (truthy(get(manifest, "candidates"))) {
      if (triage.needed(manifest, cap)) return { ...triageStep, candidates: Object.keys(manifest.candidates).length, keep: cap };
      triage.selectCandidates(manifest, cap);
      saveRun(dir, manifest);
    }
    return null;
  });
  if (early) return early;
  const session = await screening.prepareSession(dir, active.started_at);
  if (truthy(session.triage)) return { ...triageStep, pending: session.pending };
  if (truthy(session.left)) {
    return {
      step: "screen",
      run_id: runId,
      pending: session.left,
      do: (
        `Call next_screening_batch(run_id='${runId}') and record_screening_decisions(run_id='${runId}', `
        + "revision=<its revision>, decisions=[...]) for its items. Repeat until it reports the session "
        + `complete, then call bot_next(project=${strRepr(project.name)}).`
      ),
    };
  }
  if (truthy(session.pending)) {
    return finishStep(project, `this run's articles are screened; ${session.pending} more wait for the next runs`);
  }
  let manifest = readJson(path.join(dir, RUN_FILE));
  const revision = get(manifest, "selection_revision");
  const withdrawn = await withdrawExcluded(project, dir, settings.wiki.min_sources);
  if (withdrawn.length) {
    await withState(project, fresh => {
      fresh.active.withdrawn = [...get(fresh.active, "withdrawn", []), ...withdrawn];
    });
  }
  manifest = readJson(path.join(dir, RUN_FILE));
  const toFetch = Object.values(manifest.articles as Record<string, any>)
    .filter(item => isEligible(item, revision) && item.fetch === "pending").length;
  if (toFetch) {
    return {
      step: "fetch",
      run_id: runId,
      pending: toFetch,
      do: `Call fetch_articles(run_id='${runId}') repeatedly until remaining is 0, then call bot_next(project=${strRepr(project.name)}).`,
    };
  }
  const allowance = synthesisAllowance(project) || 0;
  let plan: Record<string, any>;
  try {
    plan = wiki.workPlan(runId, allowance);
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    return finishStep(project, "no included articles with text yet");
  }
  if (plan.step === "export") {
    const reason = allowance > 0 ? "all work done" : "safety limit on entity pages (bot.max_syntheses) reached; the rest carry over";
    return finishStep(project, reason);
  }
  const task = plan.tasks[0];
  const progress = database(project.db, conn => conn.execute(
    `SELECT (SELECT COUNT(*) FROM kg_extraction_pages), (SELECT COALESCE(SUM(version), 0) FROM kg_syntheses),
                      (SELECT COUNT(*) FROM kg_duplicate_candidates WHERE status='pending')`,
  ).fetchone());
  // f"{task}|{tuple(progress)}"
  const fingerprint = createHash("sha256").update(`${task}|(${Object.values(progress ?? {}).join(", ")})`, "utf8").digest("hex");
  const repeats = await withState(project, fresh => {
    const lastTask = get(fresh.active, "last_task") || {};
    const count = get(lastTask, "fingerprint") === fingerprint ? get(lastTask, "repeats", 0) + 1 : 0;
    fresh.active.last_task = { fingerprint, repeats: count };
    return count;
  });
  if (repeats >= MAX_TASK_REPEATS) {
    return finishStep(project, "a wiki task made no progress after repeated attempts; it carries over to the next run");
  }
  return {
    step: "wiki",
    stage: plan.step,
    task,
    tasks_in_stage: get(plan, "total_tasks", plan.tasks.length),
    do: (
      "Call delegate_task with the text of `task`, unchanged, as the goal. When the subagent has "
      + `finished, call bot_next(project=${strRepr(project.name)}).`
    ),
  };
}

function reportPath(project: Project): string {
  const folder = path.join(project.root, UPDATES);
  const stem = today();
  let file = path.join(folder, `${stem}.md`), number = 2;
  while (fs.existsSync(file)) {
    file = path.join(folder, `${stem}-${number}.md`);
    number += 1;
  }
  return file;
}

function renderReport(project: Project, facts: Record<string, any>): string {
  const lines = [
    "---",
    "generator: med-lit-bot",
    `date: ${facts.date}`,
    "---",
    "",
    `# ${project.name}: update ${facts.date}`,
    "",
    `- Window: articles published ${facts.from_date} or later` + (truthy(facts.backfill) ? " (backfill for a new question)" : ""),
    `- New articles: ${facts.new_articles}`
    + (facts.dropped_over_cap ? `; ${facts.dropped_over_cap} more were over the cap of ${facts.cap === null ? "None" : facts.cap} and may be picked up later` : ""),
    `- Screened: ${facts.screened} (included ${facts.included}, excluded ${facts.excluded}, uncertain ${facts.uncertain})`,
    `- Fetched: ${facts.fetched}`,
    `- Entity pages written or updated: ${facts.syntheses.length}`,
  ];
  if (facts.syntheses.length) {
    lines.push("", "## Entity pages", "");
    lines.push(...facts.syntheses.map((s: any) => `- [[${s.entity}]]` + (s.version > 1 ? " (updated)" : " (new)")));
  }
  if (facts.new_included.length) {
    lines.push("", "## Newly included", "");
    lines.push(...facts.new_included.map((a: any) => `- ${a.title} [${a.uid}]`));
  }
  if (facts.awaiting_review.length) {
    lines.push("", `## Waiting for your decision (${facts.awaiting_review.length})`, "");
    lines.push(...facts.awaiting_review.slice(0, 30).map((a: any) => `- ${a.title} [${a.uid}]: ${a.reason}`));
    lines.push("", "Decide them in a chat with review_article; the bot never decides uncertain articles.");
  }
  if (facts.stopped_runs) {
    const since = pySlice(facts.covers_from, 0, 16).replace(/T/g, " ");
    lines.splice(7, 0, `- Includes the work of ${facts.stopped_runs} earlier run(s) that stopped before finishing (since ${since} UTC)`);
  }
  if (facts.no_identifier.length) {
    lines.push("", `## Skipped: no DOI or PMID (${facts.no_identifier.length})`, "");
    lines.push(...facts.no_identifier.slice(0, 20).map((entry: any) => `- ${entry.title} [${entry.uid}]: ${entry.reason}`));
    lines.push(
      "",
      "They are left out. Each is looked up again when a later search finds it, in case a DOI has "
      + "been registered; to include one now, ask for it by name in a chat (add_skipped_articles).",
    );
  }
  if (facts.withdrawn.length) {
    lines.push("", "## Withdrawn from the wiki (now excluded)", "");
    lines.push(...facts.withdrawn.map((uid: string) => `- [${uid}]`));
  }
  const problems: string[] = [];
  if (truthy(get(facts, "search_error"))) problems.push(`Search failed: ${facts.search_error}`);
  for (const [source, error] of Object.entries(get(facts, "source_failures") || {})) problems.push(`${source} failed: ${error}`);
  if (truthy(get(facts, "truncated_sources"))) {
    problems.push(
      `More records matched than were retrieved from ${facts.truncated_sources.join(", ")}; `
      + "raise search.per_source with `setup bot --edit` if new articles may be missed.",
    );
  }
  const left = facts.left as Record<string, number>;
  if (Object.values(left).some(Boolean)) {
    problems.push("Carried over: " + Object.entries(left).filter(([, count]) => count).map(([what, count]) => `${count} ${what}`).join(", "));
  }
  if (problems.length) lines.push("", "## Notes", "", ...problems.map(p => `- ${p}`));
  return lines.join("\n") + "\n";
}

/** str.split(sep, maxsplit)[-1] */
function lastSplit(text: string, sep: string, maxsplit: number): string {
  let rest = text;
  for (let i = 0; i < maxsplit; i++) {
    const at = rest.indexOf(sep);
    if (at < 0) break;
    rest = rest.slice(at + sep.length);
  }
  return rest;
}

export async function botFinish(name: string | null): Promise<Record<string, unknown>> {
  const { exportWiki } = await import("./wiki_export.ts");
  const project = botProject(name);
  const settings = loadSettings(project.root);
  const state = readState(project);
  const active = get(state, "active");
  if (!truthy(active)) return { message: SILENT, note: "No bot run was in progress" };
  const dir = runPathOf(project, state);
  const started: string = get(active, "covers_from", active.started_at); // includes runs that stopped early
  let exportError: string | null = null;
  try {
    await exportWiki(project);
  } catch (error) {
    if (!(isOSError(error) || error instanceof ValueError)) throw error;
    exportError = pySlice(errorText(error), 0, 300);
  }
  const manifest = readJson(path.join(dir, RUN_FILE));
  const articles = manifest.articles as Record<string, any>;
  const revision = get(manifest, "selection_revision");
  const numbers = new Set(updateNumbers(active));
  const covered = (get(manifest, "updates", []) as any[]).filter(u => numbers.has(get(u, "number")));
  const update = covered.length ? last(covered) : {};
  const unidentified = new Set(covered.flatMap(u => get(u, "no_identifier", []) as string[]));
  const decidedNow = (item: any) => same(get(get(item, "screening") || {}, "revision"), revision);
  const screened = Object.entries(articles).filter(([, item]) => decidedNow(item) && get(item.screening, "reviewed_at", "") >= started);
  const decisions: Record<string, [string, any][]> = {};
  for (const d of ["include", "exclude", "uncertain"]) decisions[d] = screened.filter(([, i]) => i.screening.decision === d);
  const title = (uid: string, item: any) => pySlice(pyText(get(item.record, "title") || uid), 0, 160);
  const awaiting = Object.entries(articles)
    .filter(([, item]) => decidedNow(item) && item.screening.decision === "uncertain")
    .map(([uid, item]) => ({ uid, title: title(uid, item), reason: pySlice(get(item.screening, "reason", ""), 0, 200) }));
  const [unextracted, queue, uids] = database(project.db, conn => {
    const eligible = Object.entries(articles).filter(([, item]) => isEligible(item, revision)).map(([uid]) => uid);
    let count = 0;
    for (const uid of eligible) {
      const row = conn.execute("SELECT kg_sha256, content_sha256 FROM articles WHERE uid=?", [uid]).fetchone();
      if (row && row.kg_sha256 !== row.content_sha256) count += 1;
    }
    const [found] = wiki.synthesisQueue(conn, eligible.length ? eligible : null, settings.wiki.min_sources);
    return [count, found, eligible] as const;
  });
  const sourceFailures: Record<string, unknown> = {};
  for (const u of covered) Object.assign(sourceFailures, get(u, "source_failures") || {});
  const facts: Record<string, any> = {
    finished_at: now(),
    date: today(),
    from_date: active.from_date,
    backfill: get(active, "backfill"),
    new_articles: covered.reduce((sum, u) => sum + get(u, "new_articles", 0), 0),
    stopped_runs: get(active, "stopped_runs", 0),
    covers_from: started,
    dropped_over_cap: get(update, "dropped_over_cap", []).length,
    cap: get(update, "cap"),
    no_identifier: (get(manifest, "skipped_no_identifier", []) as any[]).filter(entry => unidentified.has(entry.uid)),
    search_error: covered.filter(u => truthy(get(u, "error"))).map(u => u.error).join("; ") || exportError,
    source_failures: sourceFailures,
    truncated_sources: [...new Set(covered.flatMap(u => get(u, "truncated_sources") || []))].sort(),
    screened: screened.length,
    included: decisions.include.length,
    excluded: decisions.exclude.length,
    uncertain: decisions.uncertain.length,
    new_included: decisions.include.map(([uid, item]) => ({ uid, title: title(uid, item) })),
    fetched: Object.values(articles).filter(item => get(item, "fetched_at", "") >= started).length,
    syntheses: synthesesSince(project, started),
    awaiting_review: awaiting,
    withdrawn: get(active, "withdrawn", []),
    left: {
      "to screen": Object.values(articles).filter(i => !same(get(get(i, "screening") || {}, "revision"), revision)).length,
      "to fetch": Object.values(articles).filter(i => isEligible(i, revision) && i.fetch === "pending").length,
      "to extract": unextracted,
      "entity pages to write": uids.length ? queue.length : 0,
    },
  };
  const quiet = !(
    facts.new_articles || facts.screened || facts.syntheses.length || facts.withdrawn.length || facts.no_identifier.length
    || facts.stopped_runs || truthy(facts.search_error) || Object.keys(facts.source_failures).length
  );
  let report: string | null = null;
  if (!quiet) {
    report = reportPath(project);
    atomicText(report, renderReport(project, facts));
  }
  await withState(project, fresh => {
    const record = {
      ...fresh.active,
      finished_at: facts.finished_at,
      new_articles: facts.new_articles,
      included: facts.included,
      syntheses: facts.syntheses.length,
      report: report ? path.relative(project.root, report) : null,
      outcome: "finished",
    };
    fresh.history = [...(get(fresh, "history") || []).slice(-199), record];
    if (truthy(get(fresh.active, "backfill")) && truthy(update) && !truthy(get(update, "error")) && !truthy(get(update, "dropped_over_cap"))) {
      fresh.backfill = null;
    }
    fresh.active = null;
  });
  if (quiet) return { message: SILENT, note: "Nothing new this run" };
  const summary = pyStrip(lastSplit(renderReport(project, facts), "---\n", 2));
  return { message: `${summary}\n\nReport: ${report}`, report };
}

/** str() of a record value. */
const pyText = (v: unknown): string => (typeof v === "string" ? v : String(v));

// Researcher-requested changes, through management tools or `setup bot --edit`.

/** A new question version; the next run backfills from the bot's start date with it. */
export async function setQuestion(project: Project, question: Record<string, any>, sources: string[]): Promise<Record<string, unknown>> {
  if (sources.includes("europepmc")) throw new ValueError("Bots cannot search europepmc");
  const checked = await search.validateQuestion(question, sources, project, { repairSentences: true });
  const settings = loadSettings(project.root);
  let version = 0, start = "";
  await withState(project, state => {
    version = state.questions.length + 1;
    state.questions.push({ version, set_at: now(), question: checked.normalized_question, sources: checked.sources });
    start = addDays(state.start_date, -settings.bot!.lookback_days);
    state.backfill = { from_date: start, question_version: version, set_at: now() };
    atomicJson(path.join(runPathOf(project, state), "question.json"), checked.normalized_question);
  });
  // Each run sets its own publication window, so the date-range warning does not apply.
  const warnings = (checked.warnings as string[]).filter(w => !w.includes("from_date"));
  return { version, backfill_from: start, warnings };
}

/** A new criteria revision; the next runs re-screen everything collected so far. */
export async function setCriteria(project: Project, include: string[], exclude: string[]): Promise<Record<string, any>> {
  return withState(project, async state => {
    const result = await screening.setCriteria(state.run_id, include, exclude, { replace: true });
    if (truthy(result.changed)) {
      state.criteria.push({ version: state.criteria.length + 1, set_at: now(), ...result.criteria });
    }
    return result;
  });
}

export async function setStatus(project: Project, status: string): Promise<void> {
  if (!["active", "paused", "archived"].includes(status)) throw new ValueError("status must be active, paused or archived");
  await withState(project, state => {
    state.status = status;
    state[`${status}_at`] = now();
  });
}

export async function setHermes(project: Project, values: Record<string, unknown>): Promise<void> {
  await withState(project, state => {
    if (!Object.hasOwn(state, "hermes")) state.hermes = {};
    Object.assign(state.hermes, values);
    if (Object.hasOwn(values, "schedule")) state.schedule = values.schedule;
  });
}

/** Functions tests replace. */
export const hooks = {
  /** platforms.process_alive */
  processAlive: (pid: number): boolean => processAlive(pid),
};
