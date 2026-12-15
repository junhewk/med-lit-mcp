/** Researcher-requested bot management, shared with the existing Hermes scheduling adapter (bot_management.py). */
import fs from "node:fs";
import path from "node:path";
import { JSONDecodeError, loads } from "./compat/json.ts";
import { SystemExit, ValueError, pyLen, same, squash, truthy } from "./compat/py.ts";
import * as bot from "./bot.ts";
import * as cliBot from "./cli_bot.ts";
import { serverCommand } from "./cli_setup.ts";
import { ncbiEmail, stateDir } from "./config.ts";
import { selfCommand } from "./entry.ts";
import { requireInteractive } from "./onboarding.ts";
import * as projects from "./projects.ts";
import * as screening from "./screening.ts";
import * as search from "./search.ts";
import * as settings from "./settings.ts";
import { withFileLock } from "./store.ts";

export function validateSchedule(schedule: string): string {
  const parts = schedule.split(/\s+/u).filter(Boolean);
  if (parts.length !== 5 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])
    || !(Number(parts[0]) >= 0 && Number(parts[0]) <= 59) || !(Number(parts[1]) >= 0 && Number(parts[1]) <= 23)
    || parts[2] !== "*" || parts[3] !== "*" || !["*", "0", "1", "2", "3", "4", "5", "6"].includes(parts[4])) {
    throw new ValueError("Use a daily 'M H * * *' or weekly 'M H * * D' schedule; D=0 is Sunday. Times use this machine's local clock.");
  }
  return parts.join(" ");
}

/** CLI adapters signal errors with SystemExit; never let one terminate the MCP server. */
async function call<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SystemExit) throw new ValueError(typeof error.code === "string" ? error.code : String(error.code));
    throw error;
  }
}

/** Keep the installer's launcher, so bots follow updates and development checkouts alike. */
export function launcher(): string[] {
  const raw = process.env.MED_LIT_LAUNCH_COMMAND ?? "";
  if (raw) {
    let command: unknown;
    try {
      command = loads(raw);
    } catch (error) {
      if (error instanceof JSONDecodeError) {
        throw new ValueError("Invalid med-lit launch configuration. Reconnect med-lit using setup --client for your agent.");
      }
      throw error;
    }
    if (!Array.isArray(command) || !command.length || !command.every(p => typeof p === "string" && p)) {
      throw new ValueError("Invalid med-lit launch configuration. Reconnect med-lit using setup --client for your agent.");
    }
    return command as string[];
  }
  try {
    return serverCommand(null);
  } catch (error) {
    if (!(error instanceof SystemExit)) throw error;
    // Port: Python fell back to [sys.executable, "-m", "med_lit_mcp"]; this program started again.
    return selfCommand("mcp");
  }
}

export async function sources(): Promise<Record<string, any>[]> {
  requireInteractive();
  return cliBot.approvedRuns();
}

/**
 * str(datetime.now().astimezone().tzinfo): the local time zone's abbreviation as the C library
 * gives it (KST, CET, EDT, UTC). On Unix it is read from the zone's rule (the footer of the TZif
 * file, or a POSIX TZ string), since ICU names many zones only "GMT+9"; on Windows, or when the
 * rule cannot be read, ICU's name is used (Windows Python gave names like "Korea Standard Time").
 */
export function timezoneName(date: Date = new Date()): string {
  if (process.platform !== "win32") {
    try {
      const name = posixAbbreviation(date);
      if (name) return name;
    } catch {
      // unreadable zone file: ICU below
    }
  }
  const style = process.platform === "win32" ? "long" : "short";
  const part = new Intl.DateTimeFormat("en-US", { timeZoneName: style }).formatToParts(date).find(p => p.type === "timeZoneName");
  return part?.value ?? "UTC";
}

function posixAbbreviation(date: Date): string | null {
  let file = "/etc/localtime";
  const tz = process.env.TZ;
  if (tz !== undefined) {
    const name = tz.startsWith(":") ? tz.slice(1) : tz;
    if (!name) return "UTC";
    if (path.isAbsolute(name)) file = name;
    else if (fs.existsSync(path.join("/usr/share/zoneinfo", name))) file = path.join("/usr/share/zoneinfo", name);
    else return fromRule(name, date);
  }
  const data = fs.readFileSync(file);
  if (data.subarray(0, 4).toString("latin1") !== "TZif" || data[4] < 0x32) return null; // no footer before version 2
  const text = data.toString("latin1");
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  const start = text.lastIndexOf("\n", end - 1);
  return start < 0 ? null : fromRule(text.slice(start + 1, end), date);
}

/** The abbreviation in force from a POSIX TZ rule such as "KST-9" or "EST5EDT,M3.2.0,M11.1.0". */
function fromRule(rule: string, date: Date): string | null {
  const found = /^(<[^>]+>|[A-Za-z]{3,})([+-]?\d{1,2})(?::(\d{2}))?(?::\d{2})?(<[^>]+>|[A-Za-z]{3,})?/.exec(rule);
  if (!found) return null;
  const bare = (name: string) => name.replace(/^<|>$/g, "");
  if (!found[4]) return bare(found[1]);
  const hours = Number(found[2]);
  const standard = -(Math.abs(hours) * 60 + Number(found[3] ?? 0)) * Math.sign(hours || 1); // minutes east of UTC
  return -date.getTimezoneOffset() === standard ? bare(found[1]) : bare(found[4]);
}

function show(project: projects.Project): Record<string, unknown> {
  const state = bot.readState(project);
  return {
    ...project.summary(),
    status: state.status,
    schedule: state.schedule,
    schedule_text: cliBot.scheduleText(state.schedule),
    timezone: timezoneName(),
    question: state.questions[state.questions.length - 1],
    criteria: state.criteria[state.criteria.length - 1],
    settings: settings.loadSettings(project.root),
    job_id: (Object.hasOwn(state, "hermes") ? state.hermes : {}).job_id ?? null,
    running: truthy(state.active),
  };
}

const withChanges = (current: settings.ProjectSettings, changes: Record<string, unknown> | null): settings.ProjectSettings =>
  (truthy(changes) ? settings.applyChanges(current, changes!) : current);

export async function create(
  name: string, fromRun: string, schedule: string, changes: Record<string, unknown> | null = null, confirmed = false,
): Promise<Record<string, unknown>> {
  requireInteractive();
  ncbiEmail({ required: true });
  name = squash(name);
  if (!name || pyLen(name) > 80) throw new ValueError("Choose a bot name of 1-80 characters.");
  schedule = validateSchedule(schedule);
  const candidates = (await sources()).filter(r => r.run_id === fromRun);
  if (!candidates.length) {
    throw new ValueError("Choose a run from bot_sources: a normal review with a saved question and screening criteria.");
  }
  const source = candidates[0];
  if (!truthy(source.sources)) throw new ValueError("This search has no bot-compatible sources.");
  const proposed = withChanges(settings.newSettings("bot"), changes);
  const preview = {
    project: name, from_run: fromRun, source_project: source.project,
    question: source.question, criteria: source.criteria, sources: source.sources,
    schedule, schedule_text: cliBot.scheduleText(schedule),
    timezone: timezoneName(), settings: proposed,
  };
  if (!confirmed) return { ...preview, ask_researcher: true, message: "Show these settings and ask before creating the scheduled bot." };
  return withFileLock(path.join(stateDir(), ".bot-management.lock"), async () => {
    const existing = (await projects.listProjects()).find(r => r.project === name) ?? null;
    let owner: projects.Project;
    if (existing) {
      owner = projects.getProject(name);
      const state = bot.readState(owner);
      const hermes = Object.hasOwn(state, "hermes") ? state.hermes : {};
      if (state.status === "archived") throw new ValueError("This bot is archived. Choose a new bot name.");
      if ((hermes.source_run_id ?? null) !== fromRun) {
        throw new ValueError("A project with this name already exists; choose another name or use manage_bot.");
      }
      if (truthy(hermes.job_id)) {
        return { ...show(owner), created: false, message: "This bot is already scheduled; use manage_bot to change it." };
      }
      if (state.schedule !== schedule || !same(settings.loadSettings(owner.root), proposed)) {
        throw new ValueError("An unfinished bot with different settings exists; use manage_bot to repair it.");
      }
    } else {
      owner = await bot.createBot(name, source.question, source.sources, source.criteria, { schedule, changes });
      await bot.setStatus(owner, "paused");
      await bot.setHermes(owner, { source_run_id: fromRun });
    }
    const hermes = await call(() => cliBot.hermesPath());
    const notes = await call(() => cliBot.hooks.ensureProfile(hermes, launcher()));
    let jobId = await call(() => cliBot.hooks.findJob(hermes, name));
    if (jobId) {
      await call(() => cliBot.hooks.jobCommand(hermes, "edit", jobId!, [
        "--schedule", schedule, "--prompt", bot.cronPrompt(name), "--name", cliBot.jobName(name), "--deliver", cliBot.DELIVER,
      ]));
    } else {
      jobId = await call(() => cliBot.hooks.createJob(hermes, name, schedule));
    }
    await bot.setHermes(owner, { profile: cliBot.PROFILE, job_id: jobId, schedule });
    await bot.setStatus(owner, "active");
    return {
      ...show(owner), created: true, notes,
      message: `Scheduled. Reports appear in the '${cliBot.BOT_TITLE}' chat under Chats → Agents in Hermes Desktop (Bots in older versions) `
        + "and in the project updates folder. Hermes Desktop or its gateway must be running.",
    };
  });
}

export async function manage(
  project: string, action = "show", schedule: string | null = null,
  changes: Record<string, unknown> | null = null, question: Record<string, any> | null = null,
  sourceList: string[] | null = null, include: string[] | null = null,
  exclude: string[] | null = null, confirmed = false,
): Promise<Record<string, unknown>> {
  requireInteractive();
  const owner = projects.getProject(project);
  let state = bot.readState(owner);
  const given = [schedule, changes, question, sourceList, include, exclude].some(v => v !== null && v !== undefined);
  if (action === "show") {
    if (given) throw new ValueError("Use action='update' to change bot settings.");
    return show(owner);
  }
  if (!["update", "pause", "resume", "archive"].includes(action)) throw new ValueError("Choose show, update, pause, resume or archive.");
  if (action !== "update" && given) throw new ValueError("Settings belong to action='update'; pause, resume and archive take no changes.");
  if (schedule !== null && schedule !== undefined) schedule = validateSchedule(schedule);
  const current = settings.loadSettings(owner.root);
  const proposed = withChanges(current, changes);
  let criteria: { include: string[]; exclude: string[] } | null = null;
  if ((include !== null && include !== undefined) || (exclude !== null && exclude !== undefined)) {
    const latest = state.criteria[state.criteria.length - 1];
    criteria = screening.normalizeCriteria(include ?? latest.include, exclude ?? latest.exclude);
  }
  const latestQuestion = state.questions[state.questions.length - 1];
  if (sourceList !== null && sourceList !== undefined && !sourceList.length) {
    throw new ValueError("Choose at least one database source for the bot.");
  }
  if (sourceList && (question === null || question === undefined)) question = latestQuestion.question;
  if (question !== null && question !== undefined) {
    const checked = await search.validateQuestion(question, truthy(sourceList) ? sourceList : latestQuestion.sources, owner, { repairSentences: true });
    if (checked.sources.includes("europepmc")) throw new ValueError("Bots cannot search europepmc.");
    question = checked.normalized_question;
    sourceList = checked.sources;
  }
  const preview: Record<string, unknown> = {
    ...show(owner), action, proposed_schedule: schedule || state.schedule, proposed_settings: proposed,
  };
  if (question !== null && question !== undefined) {
    Object.assign(preview, {
      proposed_question: question, proposed_sources: sourceList,
      consequence: "The changed question searches back through the bot's collection window.",
    });
  }
  if (criteria !== null) {
    Object.assign(preview, {
      proposed_criteria: criteria,
      consequence: "The next runs re-screen collected articles and update affected wiki pages.",
    });
  }
  if (!confirmed) return { ...preview, ask_researcher: true, message: "Show the proposed change and ask before applying it." };
  await withFileLock(path.join(owner.work, ".management.lock"), async () => {
    state = bot.readState(owner);
    if (action === "update" && truthy(state.active) && bot.runAlive(owner, state)) {
      throw new ValueError("The bot is running. Wait for it to finish before changing its question, criteria or settings.");
    }
    if (state.status === "archived") throw new ValueError("This bot is archived. Create a new bot from an approved review.");
    const jobId = (Object.hasOwn(state, "hermes") ? state.hermes : {}).job_id ?? null;
    if (!jobId) {
      throw new ValueError("This bot has no scheduled job. Retry its creation with the original settings or repair it with setup bot.");
    }
    const hermes = await call(() => cliBot.hermesPath());
    if (action === "update") {
      if (schedule !== null && schedule !== undefined) {
        await call(() => cliBot.hooks.jobCommand(hermes, "edit", jobId, ["--schedule", schedule!]));
        await bot.setHermes(owner, { schedule });
      }
      const latest = state.questions[state.questions.length - 1];
      if (question !== null && question !== undefined && (!same(question, latest.question) || !same(sourceList, latest.sources))) {
        await bot.setQuestion(owner, question, sourceList!);
      }
      if (criteria !== null) await bot.setCriteria(owner, criteria.include, criteria.exclude);
      if (truthy(changes)) settings.writeSettings(owner.root, proposed);
    } else if (action === "archive") {
      await call(() => cliBot.hooks.jobCommand(hermes, "remove", jobId));
      await bot.setStatus(owner, "archived");
      await bot.setHermes(owner, { job_id: null });
    } else {
      await call(() => cliBot.hooks.jobCommand(hermes, action, jobId));
      await bot.setStatus(owner, action === "pause" ? "paused" : "active");
    }
  });
  return { ...show(owner), changed: true };
}
