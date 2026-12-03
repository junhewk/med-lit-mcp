/**
 * Projects: one self-contained folder per literature review (projects.py).
 *
 * A project folder holds the wiki at its top level and everything else under a hidden work
 * folder, so the folder can be moved, copied or backed up as a whole:
 *
 *     <project>/index.md, log.md, entities/, sources/    the wiki
 *     <project>/.med-lit/project.json                    identity
 *     <project>/.med-lit/med-lit.sqlite3                 articles and knowledge graph
 *     <project>/.med-lit/runs/<run-id>/                  searches, screening, fetched text
 *
 * The registry of known projects is only a convenience; open_project re-registers a moved folder.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cpCompare, loads } from "./compat/json.ts";
import { exists, globChildFiles, isFile, resolvePath } from "./compat/paths.ts";
import { ValueError, same, squash, stripChars } from "./compat/py.ts";
import { projectsDir, stateDir, userPath } from "./config.ts";
import { ONTOLOGY_VERSION } from "./ontology.ts";
import { newSettings, settingsPath, writeSettings } from "./settings.ts";
import { RUN_FILE, RUN_ID, atomicJson, now, readJson, withFileLock } from "./store.ts";

export const WORK = ".med-lit";
export const LAYOUT_VERSION = 1;

export class Project {
  constructor(readonly id: string, readonly name: string, readonly root: string) {}
  get work(): string { return path.join(this.root, WORK); }
  get db(): string { return path.join(this.work, "med-lit.sqlite3"); }
  get runs(): string { return path.join(this.work, "runs"); }
  /** interactive or bot, read cheaply from the settings file. */
  get mode(): string {
    try {
      const data = loads(fs.readFileSync(settingsPath(this.root), "utf8"));
      const mode = data && typeof data === "object" && !Array.isArray(data) && Object.hasOwn(data, "mode") ? data.mode : "interactive";
      return pyStr(mode);
    } catch {
      return "interactive";
    }
  }
  summary(): { project: string; path: string } {
    return { project: this.name, path: this.root };
  }
}

/** str() of a JSON value as Python prints it (the settings "mode" is normally a str). */
const pyStr = (v: unknown): string => (typeof v === "string" ? v : v === null ? "None" : v === true ? "True" : v === false ? "False" : String(v));

/** MED_LIT_SCOPE=bot: the server of the bot's Hermes profile sees only bot projects. */
export function scope(): "bot" | "all" {
  return (process.env.MED_LIT_SCOPE ?? "").trim().toLowerCase() === "bot" ? "bot" : "all";
}

const registryFile = (): string => path.join(stateDir(), "projects.json");

type Entries = Record<string, { id: string; path: string }>;

/** Locked read-modify-write of {name: {"id", "path"}}. */
async function withRegistry<T>(body: (entries: Entries) => T | Promise<T>): Promise<T> {
  const file = registryFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLock(file.replace(/\.json$/, ".lock"), async () => {
    const entries: Entries = exists(file) ? (readJson(file).projects ?? {}) : {};
    const before = structuredClone(entries);
    const result = await body(entries);
    if (!same(entries, before)) atomicJson(file, { projects: entries });
    return result;
  });
}

function readIdentity(root: string): any {
  const marker = path.join(root, WORK, "project.json");
  if (!isFile(marker)) throw new ValueError(`${root} is not a med-lit project (no ${WORK}/project.json)`);
  return readJson(marker);
}

function folderName(name: string): string {
  let cleaned = name.replace(/[\\/:*?"<>|#^[\]]+/g, " ");
  cleaned = stripChars(squash(cleaned), " .");
  if (!cleaned) throw new ValueError("Project name has no usable characters");
  return [...cleaned].slice(0, 80).join("");
}


export async function createProject(name: string, folder?: string | null, options: { mode?: string } = {}): Promise<Project> {
  const mode = options.mode ?? "interactive";
  name = squash(name);
  if (!name) throw new ValueError("Give the project a name, e.g. the review topic");
  let root = folder ? userPath(folder, projectsDir()) : path.join(projectsDir(), folderName(name));
  root = resolvePath(root);
  if (exists(path.join(root, WORK, "project.json"))) throw new ValueError(`${root} is already a project; use open_project`);
  return withRegistry(entries => {
    if (Object.hasOwn(entries, name)) throw new ValueError(`A project named '${name}' already exists at ${entries[name].path}`);
    const project = new Project(randomUUID().replace(/-/g, ""), name, root);
    fs.mkdirSync(project.runs, { recursive: true });
    atomicJson(path.join(project.work, "project.json"), {
      id: project.id,
      name,
      created_at: now(),
      layout_version: LAYOUT_VERSION,
      ontology: `med-lit/${ONTOLOGY_VERSION}`,
    });
    writeSettings(root, newSettings(mode));
    entries[name] = { id: project.id, path: root };
    return project;
  });
}

export async function openProject(folder: string): Promise<Project> {
  const root = resolvePath(userPath(folder, projectsDir()));
  const identity = readIdentity(root);
  const project = new Project(identity.id, identity.name, root);
  return withRegistry(entries => {
    const existing = entries[project.name];
    if (existing && existing.id !== project.id && exists(existing.path)) {
      throw new ValueError(`Another project is already registered as '${project.name}' at ${existing.path}`);
    }
    entries[project.name] = { id: project.id, path: root };
    return project;
  });
}

function registered(): Entries {
  const file = registryFile();
  let entries: Entries = exists(file) ? (readJson(file).projects ?? {}) : {};
  if (scope() === "bot") {
    entries = Object.fromEntries(Object.entries(entries).filter(([name, entry]) => {
      const project = load(name, entry);
      return project !== null && project.mode === "bot";
    }));
  }
  return entries;
}

function load(name: string, entry: { id: string; path: string }): Project | null {
  const root = entry.path;
  let identity: any;
  try {
    identity = readIdentity(root);
  } catch {
    return null;
  }
  return identity.id === entry.id ? new Project(identity.id, name, root) : null;
}

export async function listProjects(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const entries = Object.entries(registered()).sort(([a], [b]) => cpCompare(a, b));
  for (const [name, entry] of entries) {
    const project = load(name, entry);
    const row: Record<string, unknown> = {
      project: name,
      path: entry.path,
      available: project !== null,
      mode: project ? project.mode : null,
      runs: project ? globChildFiles(project.runs, RUN_FILE).length : 0,
    };
    if (project && project.mode === "bot") {
      const { botBrief } = await import("./bot.ts");
      row.bot = await botBrief(project);
    }
    rows.push(row);
  }
  return rows;
}

/** Names of registered projects (the registry as this scope sees it), sorted. */
export const projectNames = (): string[] => Object.keys(registered()).sort(cpCompare);

/** A registered project by name; with no name, the only project there is. */
export function getProject(name?: string | null): Project {
  const entries = registered();
  if (name === null || name === undefined) {
    const names = Object.keys(entries);
    if (names.length === 1) name = names[0];
    else if (!names.length) throw new ValueError("No project yet; call create_project with a name for this review");
    else throw new ValueError(`Several projects exist (${names.sort(cpCompare).join(", ")}); pass project`);
  }
  const entry = Object.hasOwn(entries, name) ? entries[name] : undefined;
  if (entry === undefined) {
    throw new ValueError(`Unknown project '${name}'; known: ${Object.keys(entries).sort(cpCompare).join(", ") || "none"}`);
  }
  const project = load(name, entry);
  if (project === null) {
    throw new ValueError(`Project '${name}' is no longer at ${entry.path}; if it moved, call open_project with its new path`);
  }
  return project;
}

/** The project holding a run, and the run's folder. */
export function locate(runId: string): [Project, string] {
  if (!RUN_ID.test(runId)) throw new ValueError("Invalid run ID");
  for (const [name, entry] of Object.entries(registered())) {
    const project = load(name, entry);
    if (project && exists(path.join(project.runs, runId, RUN_FILE))) return [project, path.join(project.runs, runId)];
  }
  throw new ValueError(`Run ${runId} was not found in any available project (list_projects shows them)`);
}

export const runDir = (runId: string): string => locate(runId)[1];

export function newRunDir(project: Project): [string, string] {
  const runId = randomUUID().replace(/-/g, "");
  const dir = path.join(project.runs, runId);
  fs.mkdirSync(project.runs, { recursive: true });
  fs.mkdirSync(dir);
  return [runId, dir];
}
