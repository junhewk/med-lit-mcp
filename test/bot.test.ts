/** tests/test_bot.py */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import * as bot from "../src/bot.ts";
import * as cliBot from "../src/cli_bot.ts";
import * as cliSetup from "../src/cli_setup.ts";
import { dumps } from "../src/compat/json.ts";
import { SystemExit, ValueError, todayIso } from "../src/compat/py.ts";
import { makeServer } from "../src/mcp/protocol.ts";
import * as projects from "../src/projects.ts";
import * as screening from "../src/screening.ts";
import * as search from "../src/search.ts";
import { definition } from "../src/server.ts";
import * as settings from "../src/settings.ts";
import { RUN_FILE, atomicJson, database, readJson } from "../src/store.ts";
import * as triage from "../src/triage.ts";
import { VERSION } from "../src/version.ts";
import * as wiki from "../src/wiki.ts";
import { type Case, QUESTION, addText, makeRun, patch, record, useCase } from "./helpers.ts";
import { fakeHermes } from "./hermes-fake.ts";
import { FakeProcess, writeResults } from "./search-fakes.ts";
import { capture } from "./capture.ts";

const CRITERIA = { include: ["language models in decisions"], exclude: ["benchmarks"] };
const TEXT = (
  "Large language models (LLMs) supported shared decision-making (SDM) in oncology clinics. "
  + "Clinicians reviewed the LLM output with patients."
);
const NO_SUCH_PROCESS = 2 ** 22 + 12345;

/** The local date `days` before today (date.today() - timedelta(days)). */
function daysAgo(days: number): string {
  const today = new Date();
  return todayIso(new Date(today.getFullYear(), today.getMonth(), today.getDate() - days, 12));
}

/** create_connected_server_and_client_session: the server's own request handler, in process. */
function connect() {
  const server = makeServer(definition());
  let id = 0;
  const request = async (method: string, params: unknown = {}) => ((await server.handle({ jsonrpc: "2.0", id: ++id, method, params } as any)) as any).result;
  return { callTool: (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args }) };
}

interface BotCase extends Case {
  found: Record<string, any>[];
  bot: projects.Project;
  state: Record<string, any>;
  runId: string;
  path: string;
  argv: string[];
}

/** BotCase.setUp: the bot project "Watch" beside the test's interactive project. */
function useBotCase(): BotCase {
  const c = useCase() as BotCase;
  return c;
}

async function setUp(c: BotCase): Promise<void> {
  c.found = [];
  c.bot = await bot.createBot("Watch", QUESTION, ["pubmed", "openalex"], CRITERIA, { schedule: "0 5 * * *" });
  c.state = bot.readState(c.bot);
  c.runId = c.state.run_id;
  c.path = path.join(c.bot.runs, c.runId);
  c.project = c.bot; // addText stores article text in this project's database
}

function launch(c: BotCase) {
  return (argv: string[], options: any) => {
    const output = argv[argv.indexOf("--output") + 1];
    writeResults(output, c.found.length ? c.found : null);
    atomicJson(path.join(output, "summary.json"), { source_failures: {}, records_by_source: { pubmed: c.found.length } });
    if (!c.found.length) fs.writeFileSync(path.join(output, "results.jsonl"), "");
    // The engine ranks the last record first.
    fs.writeFileSync(path.join(output, "ranked-results.jsonl"), [...c.found].reverse().map(r => dumps(r) + "\n").join(""));
    c.argv = argv;
    return new FakeProcess(argv, options, { write: false });
  };
}

async function start(c: BotCase): Promise<Record<string, any>> {
  const saved = search.hooks.spawn;
  search.hooks.spawn = launch(c);
  try {
    return await bot.botStart("Watch");
  } finally {
    search.hooks.spawn = saved;
  }
}

/** Start a run and take its first step, which keeps new articles within the cap. */
async function begin(c: BotCase): Promise<Record<string, any>> {
  await start(c);
  return bot.botNext("Watch");
}

const manifestOf = (c: BotCase) => readJson(path.join(c.path, RUN_FILE));

async function screen(c: BotCase, decisions: Record<string, string>): Promise<void> {
  const manifest = manifestOf(c);
  const entries = Object.entries(decisions).map(([uid, decision]) => ({
    uid, decision, reason: "per criteria", evidence: decision !== "uncertain" ? manifest.articles[uid].record.title : "",
  }));
  await screening.recordDecisions(c.runId, manifest.selection_revision, entries);
}

function setStalePid(c: BotCase): void {
  const statePath = path.join(c.bot.work, bot.BOT_FILE);
  const state = readJson(statePath);
  state.active.pid = NO_SUCH_PROCESS;
  atomicJson(statePath, state);
}

describe("BotRunTests", () => {
  const c = useBotCase();

  test("test_a_new_bot_starts_empty_with_frozen_question_and_criteria", async () => {
    await setUp(c);
    assert.equal(c.bot.mode, "bot");
    const config = settings.loadSettings(c.bot.root);
    assert.deepEqual([config.search.per_source, config.bot!.lookback_days], [100, 90]);
    const manifest = manifestOf(c);
    assert.deepEqual([manifest.articles, manifest.selection_revision], [{}, 1]);
    assert.deepEqual(manifest.selection_criteria, CRITERIA);
    assert.deepEqual(c.state.questions[0].sources, ["pubmed", "openalex"]);
    await assert.rejects(bot.createBot("Other", QUESTION, ["europepmc"], CRITERIA, { schedule: "0 5 * * *" }),
      (e: Error) => e instanceof ValueError && /europepmc/.test(e.message));
  });

  test("test_a_run_screens_fetches_and_reports_within_its_caps", async () => {
    await setUp(c);
    settings.writeSettings(c.bot.root, settings.applyChanges(settings.loadSettings(c.bot.root), { "bot.max_new_articles": 3 }));
    c.found = [1, 2, 3, 4, 5].map(n => record(n, { title: `Study ${n}` }));
    const started = await start(c);
    assert.deepEqual(started.search, { search_status: "complete" });
    assert.equal(readJson(path.join(c.path, "question-update-1.json")).filters.from_date, daysAgo(90));
    assert.equal(c.argv[c.argv.indexOf("--limit-per-source") + 1], "100");
    let manifest = manifestOf(c);
    assert.deepEqual([manifest.articles, Object.keys(manifest.candidates).length], [{}, 5]); // waiting for triage
    assert.equal((await start(c)).busy, true); // no overlapping runs

    let step = await bot.botNext("Watch");
    assert.deepEqual([step.step, step.candidates, step.keep], ["triage", 5, 3]);
    const batch = await triage.nextBatch(c.runId);
    assert.deepEqual(batch.items.map((item: any) => item.uid), ["pubmed:5", "pubmed:4", "pubmed:3", "pubmed:2", "pubmed:1"]);
    const scores: Record<string, number> = { "pubmed:1": 3, "pubmed:2": 0, "pubmed:3": 2, "pubmed:4": 2, "pubmed:5": 1 };
    await triage.recordScores(c.runId, batch.revision, Object.entries(scores).map(([uid, score]) => ({ uid, score })));
    step = await bot.botNext("Watch");
    assert.deepEqual([step.step, step.pending], ["screen", 3]);
    manifest = manifestOf(c);
    // The best-triaged three, ties broken by search rank (the engine ranked pubmed:4 above pubmed:3).
    assert.deepEqual(Object.keys(manifest.articles).sort(), ["pubmed:1", "pubmed:3", "pubmed:4"]);
    assert.deepEqual(manifest.updates[0].dropped_over_cap, ["pubmed:5", "pubmed:2"]);
    await screen(c, { "pubmed:1": "include", "pubmed:4": "exclude", "pubmed:3": "uncertain" });
    assert.equal((await bot.botNext("Watch")).step, "fetch");
    await addText(c, c.runId, "pubmed:1", TEXT);
    step = await bot.botNext("Watch");
    assert.deepEqual([step.step, step.stage, step.tasks_in_stage], ["wiki", "extract", 1]);
    assert.ok(String(step.task).includes("pubmed:1"));
    assert.ok(String(step.do).includes("delegate_task"));
    assert.equal((await bot.botNext("Watch")).step, "wiki"); // handed out again: no progress yet
    assert.equal((await bot.botNext("Watch")).step, "finish"); // a third time without progress ends the run

    const finished = await bot.botFinish("Watch");
    const report = finished.report as string;
    assert.equal(path.dirname(report), path.join(c.bot.root, "updates"));
    const text = fs.readFileSync(report, "utf8");
    assert.ok(text.includes("New articles: 3; 2 more were over the cap of 3"), text);
    assert.ok(text.includes("included 1, excluded 1, uncertain 1"));
    assert.ok(text.includes("Waiting for your decision (1)"));
    assert.ok(text.includes("1 to extract"));
    assert.ok(String(finished.message).startsWith(`# Watch: update ${daysAgo(0)}`), String(finished.message));
    const state = bot.readState(c.bot);
    assert.equal(state.active, null);
    assert.equal(state.history[state.history.length - 1].new_articles, 3);
    assert.equal(readJson(path.join(c.bot.work, "sgb-export.json")).bot_update, 1);
  });

  test("test_a_quiet_run_is_silent_and_known_articles_are_skipped", async () => {
    await setUp(c);
    c.found = [record(1)];
    await begin(c);
    await screen(c, { "pubmed:1": "exclude" });
    assert.equal((await bot.botNext("Watch")).step, "finish");
    assert.notEqual((await bot.botFinish("Watch")).message, bot.SILENT);
    await start(c); // finds the same article again
    assert.equal(manifestOf(c).updates[1].new_articles, 0);
    assert.equal((await bot.botNext("Watch")).step, "finish");
    assert.deepEqual(await bot.botFinish("Watch"), { message: bot.SILENT, note: "Nothing new this run" });
    assert.equal(fs.readdirSync(path.join(c.bot.root, "updates")).filter(f => f.endsWith(".md")).length, 1);
  });

  test("test_a_vague_uncertain_reason_from_an_older_run_is_screened_again", async () => {
    await setUp(c);
    c.found = [record(1)];
    await begin(c);
    const manifest = manifestOf(c);
    manifest.articles["pubmed:1"].screening = {
      decision: "uncertain", reason: "Ambiguous case for researcher review", evidence: "",
      revision: 1, method: "agent", reviewed_at: "2026-09-30T09:49:20+00:00",
    };
    atomicJson(path.join(c.path, RUN_FILE), manifest);
    const step = await bot.botNext("Watch");
    assert.deepEqual([step.step, step.pending], ["screen", 1]);
  });

  test("test_new_criteria_rescreen_and_withdraw_articles_from_the_wiki", async () => {
    await setUp(c);
    c.found = [record(1, { title: "Oncology SDM" })];
    await begin(c);
    await screen(c, { "pubmed:1": "include" });
    const digest = await addText(c, c.runId, "pubmed:1", TEXT);
    await wiki.recordExtraction(
      c.runId, "pubmed:1", digest, 0,
      [{ name: "large language models", entity_type: "TECHNOLOGY", description: "LLMs.", mention: "Large language models" }], [],
    );
    await bot.botFinish("Watch");
    await bot.setCriteria(c.bot, ["oncology only"], ["language models"]);
    const criteria = bot.readState(c.bot).criteria;
    assert.equal(criteria[criteria.length - 1].version, 2);
    await start(c);
    assert.equal((await bot.botNext("Watch")).pending, 1); // everything is screened again
    await screen(c, { "pubmed:1": "exclude" });
    assert.equal((await bot.botNext("Watch")).step, "finish");
    database(c.bot.db, conn => {
      assert.equal(conn.execute("SELECT 1 FROM articles WHERE uid='pubmed:1'").fetchone(), null);
      assert.equal(conn.execute("SELECT COUNT(*) FROM kg_mentions").scalar(), 0);
    });
    const item = manifestOf(c).articles["pubmed:1"];
    assert.deepEqual([item.fetch, item.screening_history[0].decision], ["pending", "include"]);
    assert.ok(String((await bot.botFinish("Watch")).message).includes("pubmed:1"));
  });

  test("test_a_new_question_backfills_from_the_start_date", async () => {
    await setUp(c);
    await start(c);
    await bot.botFinish("Watch");
    const changed = { ...QUESTION, question: "How are chatbots used in shared decision making?" };
    const result = await bot.setQuestion(c.bot, changed, ["pubmed"]);
    const [y, m, d] = c.state.start_date.split("-").map(Number);
    const startDate = new Date(Date.UTC(y, m - 1, d) - 90 * 86_400_000).toISOString().slice(0, 10);
    assert.equal(result.backfill_from, startDate);
    assert.ok(readJson(path.join(c.path, "question.json")).question.includes("chatbots"));
    await start(c);
    const updates = manifestOf(c).updates;
    assert.equal(updates[updates.length - 1].from_date, startDate);
    assert.equal(c.argv[c.argv.indexOf("--sources") + 1], "pubmed");
    await bot.botFinish("Watch");
    assert.equal(bot.readState(c.bot).backfill, null);
  });

  test("test_a_run_whose_process_ended_releases_the_project", async () => {
    await setUp(c);
    await start(c);
    assert.ok((await start(c)).busy); // this process is alive and has just written
    setStalePid(c);
    assert.ok(!("busy" in (await start(c))));
    const history = bot.readState(c.bot).history;
    assert.ok(history[history.length - 1].outcome.includes("stopped before bot_finish"));
  });

  test("test_the_server_holds_a_run_to_its_page_cap", async () => {
    await setUp(c);
    settings.writeSettings(c.bot.root, settings.applyChanges(settings.loadSettings(c.bot.root), { "bot.max_syntheses": 0 }));
    assert.equal(bot.synthesisAllowance(c.bot), null); // no run in progress
    await start(c);
    assert.equal(bot.synthesisAllowance(c.bot), 0);
    assert.ok((await wiki.nextSynthesis(c.bot)).done);
    await assert.rejects(wiki.recordSynthesis(c.bot, 1, "digest", "s", "x".repeat(300), ["a"], []), (e: Error) => e instanceof ValueError && /max_syntheses/.test(e.message));
  });

  test("test_the_next_run_finishes_and_reports_a_run_that_stopped_early", async () => {
    await setUp(c);
    c.found = [record(1, { title: "Study 1" }), record(2, { title: "Study 2" })];
    await begin(c);
    await screen(c, { "pubmed:1": "include", "pubmed:2": "uncertain" });
    // The agent stops without bot_finish; its server process is gone.
    setStalePid(c);
    c.found = [record(1, { title: "Study 1" }), record(2, { title: "Study 2" }), record(3, { title: "Study 3" })];
    await begin(c);
    assert.equal(bot.latestUpdate(c.bot), 2);
    await screen(c, { "pubmed:3": "exclude" });
    assert.equal((await bot.botNext("Watch")).step, "fetch"); // the stopped run's include is fetched now
    const text = fs.readFileSync((await bot.botFinish("Watch")).report as string, "utf8");
    assert.ok(text.includes("Includes the work of 1 earlier run(s) that stopped before finishing"), text);
    assert.ok(text.includes("New articles: 3"));
    assert.ok(text.includes("included 1, excluded 1, uncertain 1"));
    const history = bot.readState(c.bot).history;
    assert.deepEqual(history.map((h: any) => h.outcome.slice(0, 7)), ["stopped", "finishe"]);
    assert.equal(readJson(path.join(c.bot.work, "sgb-export.json")).bot_update, 2);
  });

  test("test_paused_bots_do_not_run", async () => {
    await setUp(c);
    await bot.setStatus(c.bot, "paused");
    await assert.rejects(start(c), (e: Error) => e instanceof ValueError && /paused/.test(e.message));
  });

  test("test_synthesis_tasks_follow_the_allowance", async () => {
    await setUp(c);
    // Python patched wiki._synthesis_queue to queue 12 entities; wiki.ts calls its queue directly,
    // so the port records twelve entities from one article with wiki_min_sources 1 instead.
    const terms = ["alpha trial", "beta cohort", "gamma survey", "delta model", "epsilon tool", "zeta scale",
      "eta protocol", "theta clinic", "iota registry", "kappa score", "lambda device", "mu program"];
    const text = `This study used ${terms.join(", ")} in practice.`;
    c.project = (await projects.getProject("Test review"));
    const runId = makeRun(c, [record(1)], { runId: "b".repeat(32) });
    const runPath = path.join(c.project.runs, runId, RUN_FILE);
    atomicJson(runPath, { ...readJson(runPath), wiki_min_sources: 1 });
    const digest = await addText(c, runId, "pubmed:1", text);
    await wiki.recordExtraction(runId, "pubmed:1", digest, 0,
      terms.map(t => ({ name: t, entity_type: "CONCEPT", description: `${t}.`, mention: t })), []);
    database(c.project.db, conn => { conn.execute("UPDATE articles SET kg_sha256=content_sha256"); });
    const plan = wiki.workPlan(runId, 7);
    assert.deepEqual(plan.tasks.map((t: string) => t.split("Up to ")[1].slice(0, 1)), ["5", "2"]);
    assert.equal(wiki.workPlan(runId, 0).step, "export");
    assert.equal(wiki.workPlan(runId).tasks.length, 3);
  });
});

describe("BotScopeTests", () => {
  const c = useBotCase();

  test("test_interactive_chat_can_read_a_bot_but_not_steer_it", async () => {
    await setUp(c);
    const client = connect();
    const question = await client.callTool("validate_question", { question: QUESTION, project: "Watch" });
    const refused = await client.callTool("start_search", { question_id: question.structuredContent.question_id });
    assert.ok(refused.isError);
    assert.ok(refused.content[0].text.includes("setup bot --edit"), refused.content[0].text);
    const criteria = await client.callTool("set_screening_criteria", { run_id: c.runId, include: ["x"], exclude: [], replace: true });
    assert.ok(criteria.isError);
    const listed = (await client.callTool("list_projects", {})).structuredContent.result;
    assert.deepEqual(Object.fromEntries(listed.map((row: any) => [row.project, row.mode])), { "Test review": "interactive", Watch: "bot" });
  });

  test("test_the_bot_server_sees_only_bots_and_leaves_uncertain_articles_alone", async () => {
    await setUp(c);
    process.env.MED_LIT_SCOPE = "bot";
    assert.deepEqual((await projects.listProjects()).map(row => row.project), ["Watch"]);
    assert.throws(() => projects.getProject("Test review"), (e: Error) => e instanceof ValueError && /Unknown project/.test(e.message));
    const client = connect();
    const review = await client.callTool("review_article", { run_id: c.runId, uid: "pubmed:1", decision: "include", reason: "x" });
    assert.ok(review.content[0].text.includes("never decides"), review.content[0].text);
    const created = await client.callTool("create_project", { name: "Sneaky" });
    assert.ok(created.isError);
    const added = await client.callTool("add_skipped_articles", { run_id: c.runId, uids: ["openalex:W1"] });
    assert.ok(added.content[0].text.includes("Only the researcher"), added.content[0].text);
  });
});

describe("SetupBotTests", { skip: process.platform === "win32" && "Hermes bot registration uses a Unix shell fixture" }, () => {
  const c = useCase();
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => (await capture(fn)).value;
  const hermesLog = () => fs.readFileSync(path.join(c.root, "hermes.log"), "utf8");
  const setupBot = (runId: string) => cliSetup.main(["setup", "bot", "--from-run", runId, "--name", "SDM watch", "--schedule", "30 5 * * 1", "--yes"]);

  test("test_setup_bot_copies_a_tried_search_and_schedules_it_in_the_bot_profile", async () => {
    const runId = makeRun(c, [record(1)]);
    const { bin, profileDir } = fakeHermes(c.root);
    const code = await quiet(() => setupBot(runId));
    assert.equal(code, 0);
    const project = projects.getProject("SDM watch");
    const state = bot.readState(project);
    assert.deepEqual([state.schedule, state.hermes.job_id], ["30 5 * * 1", "0123456789ab"]);
    assert.deepEqual(state.criteria[0].include, ["communication training"]);
    const log = hermesLog();
    assert.ok(log.includes("profile create medlitbot --clone"), log);
    assert.ok(log.includes("-p medlitbot mcp remove github"));
    // Port: npx in place of uvx (2.2 exception).
    const commands = log.split("\n");
    const help = commands.indexOf("-p medlitbot mcp add --help");
    const add = commands.findIndex(line => line.startsWith(`-p medlitbot mcp add med-lit --command ${bin}/npx --env MED_LIT_SCOPE=bot`));
    const timeout = commands.indexOf("-p medlitbot config set mcp_servers.med-lit.connect_timeout 180");
    const cron = commands.findIndex(line => line.startsWith('-p medlitbot cron create 30 5 * * 1 You are the med-lit literature bot for the project "SDM watch"'));
    assert.ok(help >= 0 && add === help + 1 && timeout === add + 1 && timeout < cron, log);
    assert.doesNotMatch(log, /--connect-timeout/);
    assert.ok(log.includes("-p medlitbot config set platform_toolsets.cron [delegation, med-lit]"));
    assert.ok(log.includes("-p medlitbot config set platform_toolsets.cli [delegation, med-lit]"));
    assert.ok(log.includes("-p medlitbot config set agent.bot_mode_protocol false")); // no message_agent
    // One routine of the shared Desktop agent, reporting to its chat.
    assert.ok(log.includes("--name [bot:medlitbot] SDM watch --deliver bot-chat"));
    assert.equal(cliBot.scheduleText(state.schedule), "every Mon at 05:30");
    const lines = fs.readFileSync(path.join(profileDir, "profile.yaml"), "utf8").split("\n");
    assert.equal(lines[0], "description: Scheduled med-lit literature bots");
    const meta = JSON.parse(lines[1].replace(/^ui_meta: /, ""));
    assert.equal(meta["hermes-bots"].title, "med-lit bot");
  });

  for (const [failure, message] of [
    ["timeout", /Hermes saved med-lit\. Setting mcp_servers\.med-lit\.connect_timeout failed\.\nCould not write config/],
    ["disabled", /Hermes saved med-lit as disabled/],
  ] as const) {
    test(`setup bot stops before cron when registration reports ${failure}`, async () => {
      const runId = makeRun(c, [record(1)]);
      fakeHermes(c.root, { failure });
      await assert.rejects(() => quiet(() => setupBot(runId)), (error: Error) => error instanceof SystemExit && message.test(String(error.code)));
      const log = hermesLog();
      assert.match(log, /-p medlitbot mcp add --help\n-p medlitbot mcp add med-lit [^\n]*\n-p medlitbot config set mcp_servers\.med-lit\.connect_timeout 180\n/);
      assert.doesNotMatch(log, /\bcron /);
      assert.ok(!(await projects.listProjects()).some(row => row.project === "SDM watch"));
    });
  }

  test("test_desktop_bot_metadata_is_written_once_and_kept", async () => {
    const { bin, profileDir } = fakeHermes(c.root);
    const restyled = "description: x\nui_meta:\n  hermes-bots: {title: Lit watcher, color: teal}\n";
    fs.writeFileSync(path.join(profileDir, "profile.yaml"), restyled);
    assert.equal(await cliBot.markBot(path.join(bin, "hermes")), null);
    assert.equal(fs.readFileSync(path.join(profileDir, "profile.yaml"), "utf8"), restyled);
  });

  test("edit restores a missing med-lit entry without cloning the profile or replacing the job", async () => {
    const { bin } = fakeHermes(c.root);
    const project = await bot.createBot("Old watch", QUESTION, ["pubmed"], CRITERIA, { schedule: "0 5 * * *" });
    await bot.setHermes(project, { profile: "medlitbot", job_id: "0123456789ab" });
    assert.equal(await quiet(() => cliSetup.main(["setup", "bot", "--edit", project.name, "--yes"])), 0);
    const log = hermesLog();
    assert.ok(log.includes(`-p medlitbot mcp add med-lit --command ${bin}/npx --env MED_LIT_SCOPE=bot`), log);
    assert.match(log, /-p medlitbot config set mcp_servers\.med-lit\.connect_timeout 180\n-p medlitbot cron edit 0123456789ab/);
    assert.doesNotMatch(log, /profile create|mcp remove|cron create/);
  });

  test("a failed repair reports the disabled server and leaves pause available", async () => {
    fakeHermes(c.root, { failure: "disabled" });
    const project = await bot.createBot("Old watch", QUESTION, ["pubmed"], CRITERIA, { schedule: "0 5 * * *" });
    await bot.setHermes(project, { profile: "medlitbot", job_id: "0123456789ab" });
    const answers = ["5", "7"];
    patch(c, cliSetup.hooks, "input", async () => answers.shift() ?? "7");
    const result = await capture(() => cliSetup.main(["setup", "bot", "--edit", project.name]));
    assert.equal(result.value, 1);
    assert.match(result.err, /saved med-lit as disabled/);
    assert.match(hermesLog(), /-p medlitbot cron pause 0123456789ab/);
    assert.doesNotMatch(hermesLog(), /cron create|cron edit/);
    assert.equal(bot.readState(project).status, "paused");
  });

  test("editing and choosing Done refreshes the shared release before syncing the same routine", async () => {
    const { bin, profileDir } = fakeHermes(c.root);
    const project = await bot.createBot("Old watch", QUESTION, ["pubmed"], CRITERIA, { schedule: "0 5 * * *" });
    await bot.setHermes(project, { profile: "medlitbot", job_id: "0123456789ab" });
    const oldPath = path.join(c.root, "old Node");
    const customEnv = { MED_LIT_SCOPE: "bot", MED_LIT_PROJECTS_DIR: path.join(c.root, "custom reviews"), CUSTOM_API_KEY: "test-only" };
    const saved = { command: path.join(oldPath, "npx"), args: ["-y", "med-lit-mcp@0.5.3", "mcp"], env: { ...customEnv, PATH: oldPath }, connect_timeout: 180 };
    const newArgs = ["-y", `evidence-review@${VERSION}`, "mcp"];
    const base = [path.join(bin, "hermes"), "-p", "medlitbot"];
    const commands: string[][] = [];
    const run = cliSetup.hooks.runCommand;
    let rejectArguments = true;
    patch(c, cliSetup.hooks, "runCommand", async (args, stdin, timeout) => {
      commands.push(args);
      const result = { args, returncode: 0, stdout: "", stderr: "" };
      const [, , , group, action, key, value] = args;
      if (group === "config" && action === "get" && key === "mcp_servers.med-lit") {
        return { ...result, stdout: JSON.stringify({ ...saved, env: { ...saved.env, CUSTOM_API_KEY: "***" } }) };
      }
      if (group === "config" && action === "set") {
        if (key === "mcp_servers.med-lit.env.PATH") saved.env.PATH = value;
        if (key === "mcp_servers.med-lit.command") saved.command = value;
        if (key === "mcp_servers.med-lit.args") {
          if (rejectArguments) return { ...result, returncode: 1, stderr: "Cannot save launcher arguments" };
          saved.args = JSON.parse(value);
        }
        if (key === "platform_toolsets.cron") return { ...result, returncode: 1, stderr: "Toolset is locked" };
        return result;
      }
      if (group === "cron") assert.deepEqual([saved.command, ...saved.args], [path.join(bin, "npx"), ...newArgs]);
      return run(args, stdin, timeout);
    });
    const edit = () => cliSetup.main(["setup", "bot", "--edit", "Old watch", "--yes"]);
    await assert.rejects(() => quiet(edit), (error: Error) => error instanceof SystemExit && /Cannot save launcher arguments/.test(String(error.code)));
    assert.equal(saved.command, path.join(oldPath, "npx"));
    assert.ok(!commands.some(args => args.includes("cron")), JSON.stringify(commands));

    commands.length = 0;
    rejectArguments = false;
    const result = await capture(edit);
    assert.equal(result.value, 0);
    assert.match(result.out, /could not set platform_toolsets\.cron.*Toolset is locked/);
    assert.deepEqual(saved.env, { ...customEnv, PATH: [bin, oldPath].join(path.delimiter) });
    assert.deepEqual(commands, [
      [...base, "config", "get", "mcp_servers.med-lit", "--json"],
      [...base, "config", "set", "mcp_servers.med-lit.command", path.join(bin, "npx")],
      [...base, "config", "set", "mcp_servers.med-lit.args", dumps(newArgs)],
      // No --deliver: a routine the user moved to Telegram keeps that target.
      [...base, "cron", "edit", "0123456789ab", "--prompt", bot.cronPrompt(project.name), "--name", "[bot:medlitbot] Old watch"],
      ...cliBot.PROFILE_CONFIG.map(([key, value]) => [...base, "config", "set", key, value]),
      [base[0], "profile", "show", "medlitbot"],
    ]);
    assert.equal(bot.readState(project).schedule, "0 5 * * *");
    assert.ok(fs.readFileSync(path.join(profileDir, "profile.yaml"), "utf8").includes("ui_meta: "));
  });

  test("test_bots_are_staggered_and_need_a_tried_search", async () => {
    assert.equal(cliBot.suggestTime(new Set(["05:00", "05:30"])), "06:00");
    await assert.rejects(cliBot.chooseRun(new cliSetup.Console(true), null), (e: Error) => e instanceof SystemExit && /normal review/.test(String(e.code)));
  });
});

describe("BotQuestionRepairTests", () => {
  useCase();

  test("test_a_copied_question_with_sentence_terms_is_repaired_not_rejected", async () => {
    const older = { ...QUESTION, components: { ...QUESTION.components, concept: { groups: [
      { text: "large language models used to conduct or simulate student interviews (history-taking)", synonyms: ["large language models", "LLM"] },
    ] } } };
    const project = await bot.createBot("Older", older, ["pubmed"], CRITERIA, { schedule: "0 5 * * *" });
    const saved = readJson(path.join(project.runs, bot.readState(project).run_id, "question.json"));
    assert.equal(saved.components.concept.groups[0].text, "large language models");
    const hopeless = { ...QUESTION, components: { ...QUESTION.components, concept: { groups: [
      { text: "large language models used to conduct or simulate student interviews (history-taking)" },
    ] } } };
    await assert.rejects(bot.createBot("Hopeless", hopeless, ["pubmed"], CRITERIA, { schedule: "0 5 * * *" }),
      (e: Error) => e instanceof ValueError && /no term short enough/.test(e.message));
    assert.ok(!(await projects.listProjects()).map(row => row.project).includes("Hopeless"));
  });
});
