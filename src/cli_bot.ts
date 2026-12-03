/**
 * `med-lit-mcp setup bot`: create and edit scheduled bot projects run by Hermes cron jobs (cli_bot.py).
 *
 * All bots share one Hermes profile (PROFILE). Its med-lit server runs with MED_LIT_SCOPE=bot, so it
 * sees only bot projects, and its scheduled runs and chats get only the med-lit tools and subagents.
 * Each bot project has its own cron job. Hermes Desktop's Bot Mode shows the profile as one Bot, each job
 * as one of its routines, and posts each run's report to the Bot's chat.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { globChildFiles, isDir, isFile } from "./compat/paths.ts";
import { JSONDecodeError, cpCompare, dumps, loads } from "./compat/json.ts";
import { pyInt } from "./compat/argparse.ts";
import { PY_WS, SystemExit, ValueError, errorText, pySlice, repr, same, truthy } from "./compat/py.ts";
import * as bot from "./bot.ts";
import { type Completed, Console, SERVER_NAME, findHermes as findHermesDefault, run, serverCommand, which } from "./cli_setup.ts";
import { COMMAND, ncbiEmail } from "./config.ts";
import * as projects from "./projects.ts";
import * as screening from "./screening.ts";
import * as settings from "./settings.ts";
import { RUN_FILE, readJson } from "./store.ts";

export const PROFILE = "medlitbot";
// Scheduled runs (cron) and chats with the profile, including Hermes Desktop's Bot Chat (cli), get only
// med-lit and subagents. Bot Mode would also give the Bot Chat message_agent, which hands work to other
// Bots such as the main profile, whose med-lit server is not bot-scoped; the protocol switch removes it.
export const PROFILE_CONFIG: [string, string][] = [
  ["platform_toolsets.cron", `[delegation, ${SERVER_NAME}]`],
  ["platform_toolsets.cli", `[delegation, ${SERVER_NAME}]`],
  ["agent.bot_mode_protocol", "false"],
];
// Hermes Desktop Bot Mode: the roster entry, the routine namespace and report delivery to the Bot Chat.
export const BOT_TITLE = "med-lit bot";
export const BOT_DESCRIPTION = "Keeps med-lit literature reviews up to date on a schedule; each review is one routine.";
export const DELIVER = "bot-chat";
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const JOB_ID = /(?<![\p{L}\p{N}_])[0-9a-f]{12}(?![\p{L}\p{N}_])/u;

const print = (text = "") => { process.stdout.write(text + "\n"); };
const strip = (s: string): string => s.replace(new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "gu"), "");
const tail = (s: string, n: number) => [...s].slice(-n).join("");

// Hermes

export function hermesPath(): string {
  const found = hooks.findHermes();
  if (!found) throw new SystemExit("Bots run as Hermes scheduled jobs, and neither the hermes command nor Hermes Desktop was found on this machine.");
  return found;
}

export const jobName = (name: string): string => `[bot:${PROFILE}] ${name}`;

/** hermes -p medlitbot … */
function hermesProfile(hermes: string, args: string[], options: { stdin?: string; timeout?: number | null } = {}): Promise<Completed> {
  return run([hermes, "-p", PROFILE, ...args], options.stdin ?? "", options.timeout === undefined ? 300 : options.timeout);
}

/** Create or repair the shared bot profile: only the med-lit server, scoped to bot projects. */
export async function ensureProfile(hermes: string, command: string[]): Promise<string[]> {
  const notes: string[] = [];
  if (!new RegExp(`^[^\\p{L}\\p{N}_]*${PROFILE}[${PY_WS}]`, "mu").test((await run([hermes, "profile", "list"])).stdout)) {
    const created = await run([
      hermes, "profile", "create", PROFILE, "--clone", "--no-alias",
      "--description", "Scheduled med-lit literature bots",
    ]);
    if (created.returncode !== 0) {
      throw new SystemExit(`Could not create the Hermes profile ${PROFILE}:\n${tail(created.stderr || created.stdout, 500)}`);
    }
    notes.push(`created the Hermes profile '${PROFILE}' (a copy of your current model settings)`);
  }
  const listed = (await hooks.hermes(hermes, ["mcp", "list"])).stdout;
  const names = [...listed.matchAll(new RegExp(`^[${PY_WS}]{2}([^${PY_WS}]+)[${PY_WS}]{2,}[^${PY_WS}]`, "gmu"))].map(m => m[1]);
  for (const name of names) {
    if (name !== "Name" && !name.startsWith("─")) await hooks.hermes(hermes, ["mcp", "remove", name], { stdin: "y\n" });
  }
  const envArgs = ["MED_LIT_SCOPE=bot"];
  // Hermes filters inherited variables. Share only the locations of med-lit's local stores,
  // never their contents, so a custom configuration also works in scheduled runs.
  for (const name of ["MED_LIT_CONFIG_DIR", "MED_LIT_STATE_DIR", "MED_LIT_PROJECTS_DIR"]) {
    if (process.env[name]) envArgs.push(`${name}=${process.env[name]}`);
  }
  // Port: the folder of the registered Node, as for the other clients (clients.serverEnvironment).
  const searchPath = (await import("./clients.ts")).launchPath(command);
  if (searchPath) envArgs.push(`PATH=${searchPath}`);
  const added = await hooks.hermes(
    hermes,
    ["mcp", "add", SERVER_NAME, "--command", command[0], "--env", ...envArgs, "--connect-timeout", "180", "--args", ...command.slice(1)],
    { stdin: "y\n" },
  );
  if (added.returncode !== 0 || !added.stdout.includes("Saved")) {
    throw new SystemExit(`Could not register med-lit in the ${PROFILE} profile:\n${tail(added.stderr || added.stdout, 500)}`);
  }
  return [...notes, ...(await desktopBot(hermes))];
}

/** Limit the profile's runs and chats to med-lit tools and list it in Hermes Desktop's Bots. */
export async function desktopBot(hermes: string): Promise<string[]> {
  const notes: string[] = [];
  for (const [key, value] of PROFILE_CONFIG) {
    const result = await hooks.hermes(hermes, ["config", "set", key, value]);
    if (result.returncode !== 0) {
      notes.push(`could not set ${key} in the ${PROFILE} profile: ${tail(strip(result.stderr || result.stdout), 200)}`);
    }
  }
  const marked = await markBot(hermes);
  if (marked) notes.push(marked);
  return notes;
}

/**
 * Give the profile its Bot Mode title in profile.yaml, which no Hermes command writes.
 *
 * The line is a JSON flow mapping, which YAML reads as is. An existing ui_meta (the Bot was renamed
 * or restyled in Hermes Desktop) is left alone.
 */
export async function markBot(hermes: string): Promise<string | null> {
  const found = new RegExp(`^Path:[${PY_WS}]*(.+?)[${PY_WS}]*$`, "mu").exec((await run([hermes, "profile", "show", PROFILE])).stdout);
  if (!found || !isDir(found[1])) return `could not find the ${PROFILE} profile folder to list it in Hermes Desktop's Bots`;
  const file = path.join(found[1], "profile.yaml");
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (/^ui_meta[ \t]*:/m.test(text)) return null;
  const meta = { "hermes-bots": { title: BOT_TITLE, description: BOT_DESCRIPTION } };
  if (text && !text.endsWith("\n")) text += "\n";
  fs.writeFileSync(file, `${text}ui_meta: ${dumps(meta)}\n`, "utf8");
  return `listed the ${PROFILE} profile as '${BOT_TITLE}' in Hermes Desktop's Bots`;
}

export async function createJob(hermes: string, name: string, schedule: string): Promise<string> {
  const result = await hooks.hermes(hermes, ["cron", "create", schedule, bot.cronPrompt(name), "--name", jobName(name), "--deliver", DELIVER]);
  const found = JOB_ID.exec(result.stdout);
  if (result.returncode !== 0 || !found) {
    throw new SystemExit(`Could not create the scheduled job:\n${tail(result.stderr || result.stdout, 500)}`);
  }
  return found[0];
}

/** Recover a routine whose creation succeeded before the caller lost its job ID. */
export async function findJob(hermes: string, name: string): Promise<string | null> {
  const result = await hooks.hermes(hermes, ["cron", "list", "--all"]);
  if (result.returncode) throw new ValueError("Could not check existing Hermes routines; no new routine was created.");
  const text = result.stdout.replace(/\x1b\[[0-9;]*m/g, "");
  const matches: string[] = [];
  let current: string | null = null;
  for (const line of text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/)) {
    const identity = new RegExp(`^${JOB_ID.source}`, "u").exec(strip(line));
    if (identity) {
      current = identity[0];
    } else if (current && strip(line).startsWith("Name:") && strip(strip(line).slice("Name:".length)) === jobName(name)) {
      matches.push(current);
    }
  }
  if (matches.length > 1) throw new ValueError("Several Hermes routines have this bot name. Resolve the duplicate routines before retrying.");
  return matches.length ? matches[0] : null;
}

/** timeout=None for `run`, which executes the whole bot run in this process. */
export async function jobCommand(hermes: string, action: string, jobId: string, extra: string[] = [], options: { timeout?: number | null } = {}): Promise<string> {
  const result = await hooks.hermes(hermes, ["cron", action, jobId, ...extra], { stdin: "y\n", timeout: options.timeout === undefined ? 300 : options.timeout });
  if (result.returncode !== 0) throw new SystemExit(`hermes cron ${action} failed:\n${tail(result.stderr || result.stdout, 500)}`);
  return strip(result.stdout);
}

// Questions

export function scheduleText(schedule: string): string {
  const [minute, hour, , , weekday] = schedule.split(new RegExp(`[${PY_WS}]+`, "u")).filter(Boolean);
  const day = weekday === "*" ? "every day" : `every ${capitalize(WEEKDAYS[pyInt(weekday)])}`;
  return `${day} at ${String(pyInt(hour)).padStart(2, "0")}:${String(pyInt(minute)).padStart(2, "0")}`;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

async function takenTimes(): Promise<Set<string>> {
  const taken = new Set<string>();
  for (const row of await projects.listProjects()) {
    const schedule = (row.bot as Record<string, any> | undefined)?.schedule;
    const parts = typeof schedule === "string" ? schedule.split(new RegExp(`[${PY_WS}]+`, "u")).filter(Boolean) : [];
    if (truthy(schedule) && parts.length === 5) {
      taken.add(`${String(pyInt(parts[1])).padStart(2, "0")}:${String(pyInt(parts[0])).padStart(2, "0")}`);
    }
  }
  return taken;
}

/** 05:00, 05:30, 06:00, … : bots start apart so they do not share the model at once. */
export function suggestTime(taken: Set<string>): string {
  for (let slot = 10; slot < 48; slot++) {
    const text = `${String(Math.floor(slot / 2)).padStart(2, "0")}:${String(30 * (slot % 2)).padStart(2, "0")}`;
    if (!taken.has(text)) return text;
  }
  return "05:00";
}

export async function askSchedule(console: Console, current: string | null = null): Promise<string> {
  let frequency = "";
  while (frequency !== "daily" && frequency !== "weekly") {
    frequency = (await console.text("  Run daily or weekly?", !current || current.endsWith("*") ? "daily" : "weekly")).toLowerCase();
  }
  let weekday = "*";
  if (frequency === "weekly") {
    let day = "";
    while (!WEEKDAYS.includes(day.slice(0, 3))) day = (await console.text("  Which day (mon, tue, …)?", "mon")).toLowerCase();
    weekday = String(WEEKDAYS.indexOf(day.slice(0, 3)));
  }
  let found: RegExpExecArray | null = null;
  while (!found) found = TIME.exec(await console.text("  At what time (24-hour, this machine's clock)?", suggestTime(await takenTimes())));
  return `${Number(found[2])} ${Number(found[1])} * * ${weekday}`;
}

const BOT_QUESTIONS: [string, string, (text: string) => number][] = [
  ["bot.lookback_days", "Look back how many days of publications each run", pyInt],
  ["bot.max_new_articles", "Articles screened per run, 1-20 (the best-triaged; the rest wait for later runs)",
    text => settings.sessionCap(pyInt(text))],
  ["search.per_source", "Records requested from each source per run (1-200)", pyInt],
];

export async function askBotSettings(console: Console, current: settings.ProjectSettings): Promise<Record<string, unknown>> {
  const changes: Record<string, unknown> = {};
  for (const [key, prompt, convert] of BOT_QUESTIONS) {
    const [section, name] = key.split(".");
    const defaultValue = String((current as any)[section][name]);
    let value: number;
    for (;;) {
      try {
        value = convert(await console.text(`  ${prompt}`, defaultValue));
        settings.applyChanges(current, { [key]: value });
        break;
      } catch (error) {
        if (!(error instanceof ValueError)) throw error;
        print(`  ${errorText(error)}`);
      }
    }
    if (String(value) !== defaultValue) changes[key] = value;
  }
  return changes;
}

/** Searches in interactive projects that have a question and screening criteria to copy. */
export async function approvedRuns(): Promise<Record<string, any>[]> {
  const found: Record<string, any>[] = [];
  for (const row of await projects.listProjects()) {
    if (!row.available || row.mode === "bot") continue;
    const project = projects.getProject(row.project as string);
    // sorted(glob("*/run.json")): by run folder name
    for (const manifestPath of globChildFiles(project.runs, RUN_FILE).sort(cpCompare)) {
      const manifest = readJson(manifestPath);
      const question = path.join(path.dirname(manifestPath), "question.json");
      if (truthy(manifest.selection_criteria) && isFile(question)) {
        found.push({
          project: project.name,
          run_id: manifest.run_id,
          created_at: pySlice(Object.hasOwn(manifest, "created_at") ? manifest.created_at : "", 0, 10),
          question: readJson(question),
          sources: ((manifest.sources || []) as string[]).filter(s => s !== "europepmc"),
          criteria: manifest.selection_criteria,
        });
      }
    }
  }
  return found;
}

export async function chooseRun(console: Console, runId: string | null): Promise<Record<string, any>> {
  const runs = await approvedRuns();
  if (runId) {
    const match = runs.filter(r => r.run_id === runId);
    if (!match.length) throw new SystemExit(`Run ${runId} was not found among searches with screening criteria`);
    return match[0];
  }
  if (!runs.length) {
    throw new SystemExit(
      "A bot starts from a search question and screening criteria you have already tried in a normal "
      + "review. Run one first (\"Start a new review on …\" in chat), then run setup bot again.",
    );
  }
  print("\nWhich search should the bot keep running? It copies the question and screening criteria.");
  runs.forEach((entry, index) => {
    const text = Object.hasOwn(entry.question, "question") ? entry.question.question : "";
    print(`  ${index + 1}. ${entry.project} (${entry.created_at}): ${pySlice(String(text), 0, 100)}`);
  });
  for (;;) {
    const answer = await console.text("  Number", "1");
    if (/^\d+$/.test(answer) && Number(answer) >= 1 && Number(answer) <= runs.length) return runs[Number(answer) - 1];
  }
}

/** Open value in the user's editor and return the edited JSON. */
export function editJson(value: unknown, note: string): any {
  const editor = process.env.VISUAL || process.env.EDITOR || which("nano") || which("vi");
  if (!editor) throw new SystemExit("Set EDITOR to your text editor to edit this");
  const file = path.join(os.tmpdir(), `tmp${randomBytes(6).toString("hex")}.json`);
  fs.writeFileSync(file, dumps(value, { indent: 2, ensureAscii: false }) + "\n", "utf8");
  try {
    print(`  ${note}`);
    const words = editor.split(new RegExp(`[${PY_WS}]+`, "u")).filter(Boolean);
    spawnSync(words[0], [...words.slice(1), file], { stdio: "inherit" });
    try {
      return loads(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error instanceof JSONDecodeError) throw new SystemExit(`That is not valid JSON (line ${error.lineno}); nothing was changed`);
      throw error;
    }
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// Commands

/** The `setup bot` arguments (argparse's Namespace). */
export interface BotArgs {
  edit: string | null; from_run: string | null; name: string | null; schedule: string | null; dev: string | null; yes: boolean;
}

export async function create(args: BotArgs, console: Console): Promise<number> {
  ncbiEmail({ required: true });
  const hermes = hermesPath();
  const source = await chooseRun(console, args.from_run);
  const name = args.name || (await console.text("\nName for the bot project", `${source.project} (bot)`));
  print(`\nQuestion: ${pyStr(Object.hasOwn(source.question, "question") ? source.question.question : null)}`);
  print(`Criteria: include ${pyStr(source.criteria.include)}; exclude ${pyStr(source.criteria.exclude)}`);
  print(`Sources: ${source.sources.join(", ")}`);
  const schedule = args.schedule || (await askSchedule(console));
  print("\nBot settings (Enter keeps the default):");
  const changes = await askBotSettings(console, settings.newSettings("bot"));
  if (!(await console.confirm(`\nCreate '${name}', running ${scheduleText(schedule)}?`))) return 1;
  const project = await bot.createBot(name, source.question, source.sources, source.criteria, { schedule, changes });
  for (const note of await hooks.ensureProfile(hermes, serverCommand(args.dev))) print(`- ${note}`);
  const jobId = await hooks.createJob(hermes, project.name, schedule);
  await bot.setHermes(project, { profile: PROFILE, job_id: jobId, schedule });
  print(`\nCreated the bot project at ${project.root}`);
  print(`Scheduled ${scheduleText(schedule)} as Hermes job ${jobId} (profile ${PROFILE}).`);
  print(`Reports go to ${path.join(project.root, bot.UPDATES)}; open the folder in Obsidian to read the wiki.`);
  // 2.2 exception: was "Change it later with: uvx med-lit-mcp setup bot --edit \"{name}\""
  print(`Change it later with: ${COMMAND} setup bot --edit "${project.name}"`);
  if (await console.confirm("Run it once now? It runs in this terminal until it finishes (can take an hour or more).", false)) {
    print("Running…");
    print(await hooks.jobCommand(hermes, "run", jobId, [], { timeout: null }));
    print(`The report is in ${path.join(project.root, bot.UPDATES)} and in ${BOT_TITLE}'s chat in Hermes Desktop; `
      + `past runs: hermes -p ${PROFILE} cron runs ${jobId}`);
  }
  return 0;
}

/** str() of a value in an f-string. */
const pyStr = (v: unknown): string => (typeof v === "string" ? v : repr(v));

export async function edit(args: BotArgs, console: Console): Promise<number> {
  const hermes = hermesPath();
  const project = projects.getProject(args.edit);
  let state = bot.readState(project);
  const jobId = (state.hermes || {}).job_id ?? null;
  if (jobId) {
    // Keep the job's instructions, routine name and delivery current with this version of med-lit.
    await hooks.jobCommand(hermes, "edit", jobId, ["--prompt", bot.cronPrompt(project.name), "--name", jobName(project.name), "--deliver", DELIVER]);
    for (const note of await desktopBot(hermes)) print(`- ${note}`);
  }
  for (;;) {
    state = bot.readState(project);
    print(`\n${project.name}: ${state.status}, ${scheduleText(state.schedule)}`);
    print("  1. schedule   2. caps and look-back   3. screening criteria");
    print("  4. search question   5. pause or resume   6. archive   7. done");
    const choice = await console.text("Change", "7");
    if (choice === "1") {
      const schedule = await askSchedule(console, state.schedule);
      if (jobId) await hooks.jobCommand(hermes, "edit", jobId, ["--schedule", schedule]);
      await bot.setHermes(project, { schedule });
    } else if (choice === "2") {
      const current = settings.loadSettings(project.root);
      const changes = await askBotSettings(console, current);
      if (Object.keys(changes).length) {
        settings.writeSettings(project.root, settings.applyChanges(current, changes));
        print("  saved; applies from the next run");
      }
    } else if (choice === "3") {
      const latest = state.criteria[state.criteria.length - 1];
      const edited = editJson({ include: latest.include, exclude: latest.exclude }, "Edit the criteria, save and close the editor.");
      const criteria = screening.normalizeCriteria(
        Object.hasOwn(edited, "include") ? edited.include : [], Object.hasOwn(edited, "exclude") ? edited.exclude : [],
      );
      if (same(criteria, { include: latest.include, exclude: latest.exclude })) {
        print("  unchanged");
        continue;
      }
      const collected = Object.keys(readJson(path.join(project.runs, state.run_id, RUN_FILE)).articles).length;
      if (await console.confirm(`  Save? The next runs re-screen all ${collected} collected articles; new excludes leave the wiki.`)) {
        await bot.setCriteria(project, criteria.include, criteria.exclude);
        print("  saved");
      }
    } else if (choice === "4") {
      const latest = state.questions[state.questions.length - 1];
      let source: Record<string, any> | null = null;
      if (await console.confirm("  Copy the question from another search? (No opens it in your editor)", false)) {
        source = await chooseRun(console, null);
      }
      const question = source ? source.question : editJson(latest.question, "Edit the question, save and close.");
      const sources = source ? source.sources : latest.sources;
      if (await console.confirm(`  Save? The next run searches again from ${state.start_date} with it (known articles are skipped).`)) {
        const result = await bot.setQuestion(project, question, sources);
        for (const warning of result.warnings as string[]) print(`  warning: ${warning}`);
        print(`  saved as question version ${result.version}`);
      }
    } else if (choice === "5") {
      const paused = state.status === "paused";
      if (jobId) await hooks.jobCommand(hermes, paused ? "resume" : "pause", jobId);
      await bot.setStatus(project, paused ? "active" : "paused");
      print(paused ? "  resumed" : "  paused");
    } else if (choice === "6") {
      if (await console.confirm("  Archive? The schedule is removed; the folder, wiki and history stay.", false)) {
        if (jobId) await hooks.jobCommand(hermes, "remove", jobId);
        await bot.setStatus(project, "archived");
        await bot.setHermes(project, { job_id: null });
        print("  archived");
        return 0;
      }
    } else {
      return 0;
    }
  }
}

export async function main(args: BotArgs, console: Console): Promise<number> {
  const keys = await import("./keys.ts");
  keys.loadIntoEnviron();
  return args.edit ? edit(args, console) : create(args, console);
}

/** Functions tests replace (Python patched cli_bot.job_command, ensure_profile, find_job, create_job, _hermes and find_hermes). */
export const hooks = {
  findHermes: () => findHermesDefault(),
  hermes: hermesProfile,
  ensureProfile,
  findJob,
  createJob,
  jobCommand,
};
