/**
 * Per-project settings: the visible <project>/med-lit.settings.json (settings.py).
 *
 * Layers, lowest first: built-in defaults, the user's defaults (~/.config/med-lit-mcp/defaults.json,
 * one set per mode), the project's file, and a one-off value passed to a single tool call. A new
 * project gets a copy of the defaults at creation, so later changes to the defaults never alter
 * existing reviews.
 *
 * The models are Python's pydantic models, as the JSON Schema they generated
 * (src/surface/settings-schema.json), validated by compat/pydantic.ts with the two field
 * validators below.
 */
import fs from "node:fs";
import path from "node:path";
import { JSONDecodeError, dumps, loads, toJson } from "./compat/json.ts";
import { ValueError, deepcopy } from "./compat/py.ts";
import { ValidationError, defaultFor, validateModel } from "./compat/pydantic.ts";
import schema from "./surface/settings-schema.json" with { type: "json" };
import { configDir } from "./keys.ts";
import { atomicText } from "./store.ts";

export const SETTINGS_FILE = "med-lit.settings.json";
export const SETTINGS_VERSION = 1;
export const BOT_PER_SOURCE = 100;
const YEARS = /^(?:all|(\d{4})-(\d{4})?)$/;
export const MAX_SESSION = 20; // articles screened per session; a bot's max_new_articles stays within it

export interface SearchSettings {
  sources: string[] | null; per_source: number; years: string | null; preprint_allow: boolean;
  languages: string[]; publication_types: string[];
}
export interface FetchSettings { limit: number | null; mode: "full_text" | "abstract_only" }
export interface WikiSettings { max_pages: number | null; min_sources: number; tasks_per_conversation: number; full_text_only: boolean }
export interface BotSettings { lookback_days: number; max_new_articles: number; max_syntheses: number }
export interface ResearchSettings { mode: "basic" | "full" | "deep" | null; max_screened: number | null; deep_rounds: number; round_articles: number }
/** ProjectSettings.model_dump(): the settings as plain data, in the model's field order. */
export interface ProjectSettings {
  version: number; mode: "interactive" | "bot"; search: SearchSettings; fetch: FetchSettings; wiki: WikiSettings;
  research: ResearchSettings | null; bot: BotSettings | null;
}

const OPTIONS = {
  after: {
    "search.years": (value: unknown) => {
      if (value === null) return null;
      const text = String(value).trim().toLowerCase();
      const found = YEARS.exec(text);
      if (!found) throw new ValueError("years must look like '2020-', '2010-2020' or 'all'");
      if (found[2] && Number(found[2]) < Number(found[1])) throw new ValueError("years: the end year is before the start year");
      return text;
    },
  },
  before: {
    // Settings saved before the 20-article session limit keep loading, at the limit.
    "bot.max_new_articles": (value: unknown) => (typeof value === "number" && Number.isInteger(value) ? Math.min(value, MAX_SESSION) : value),
  },
};

/** ProjectSettings.model_validate(data); raises ValidationError. */
export function validateSettings(data: unknown): ProjectSettings {
  return validateModel(schema, data, "ProjectSettings", OPTIONS) as ProjectSettings;
}

const def = (name: string): any => (schema as any).$defs[name];
export const searchDefaults = (): SearchSettings => defaultFor(def("SearchSettings")) as SearchSettings;
export const researchDefaults = (): ResearchSettings => defaultFor(def("ResearchSettings")) as ResearchSettings;
export const botDefaults = (): BotSettings => defaultFor(def("BotSettings")) as BotSettings;

function merge(base: Record<string, any>, update: Record<string, any>): Record<string, any> {
  const merged = deepcopy(base);
  for (const [key, value] of Object.entries(update)) {
    if (isDict(value) && isDict(merged[key])) merged[key] = merge(merged[key], value);
    else merged[key] = value;
  }
  return merged;
}
const isDict = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

const defaultsFile = (): string => path.join(configDir(), "defaults.json");

export function userDefaults(): Record<string, Record<string, any>> {
  const file = defaultsFile();
  if (!isFileSync(file)) return {};
  const data = loads(fs.readFileSync(file, "utf8"));
  return isDict(data) ? data : {};
}

const isFileSync = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** Validate and store the defaults new projects of this mode start from. */
export function saveUserDefaults(mode: string, values: Record<string, any>): string {
  const data = userDefaults();
  const candidate = merge(data[mode] ?? {}, values);
  build(mode, candidate); // raises on invalid values
  data[mode] = candidate;
  const file = defaultsFile();
  atomicText(file, dumps(data, { indent: 2, ensureAscii: false }) + "\n");
  return file;
}

function build(mode: string, overrides: Record<string, any>): ProjectSettings {
  const base = validateSettings({ mode, research: mode === "bot" ? null : researchDefaults(), bot: mode === "bot" ? botDefaults() : null });
  if (mode === "bot") {
    // A bot re-searches its whole look-back window and skips what it knows, so new articles
    // are found only if the window's matches fit in the records requested per source.
    base.search.per_source = BOT_PER_SOURCE;
  }
  try {
    return validateSettings({ ...merge(base, overrides), mode });
  } catch (error) {
    if (error instanceof ValidationError) throw new ValueError(explain(error));
    throw error;
  }
}

export function explain(error: ValidationError): string {
  const problems = error.errors.map(e => `${e.loc.join(".")}: ${e.msg}`);
  return "Invalid settings: " + problems.join("; ");
}

/** A typed bot cap, refused outside 1-20 (saved files above 20 are clamped on load instead). */
export function sessionCap(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || !(value >= 1 && value <= MAX_SESSION)) {
    throw new ValueError(`Choose 1-${MAX_SESSION}: a run screens at most ${MAX_SESSION} articles`);
  }
  return value;
}

export function newSettings(mode = "interactive"): ProjectSettings {
  return build(mode, userDefaults()[mode] ?? {});
}

export const settingsPath = (root: string): string => path.join(root, SETTINGS_FILE);

export function writeSettings(root: string, settings: ProjectSettings): string {
  const file = settingsPath(root);
  atomicText(file, toJson(settings) + "\n");
  return file;
}

/** The project's settings; a project without the file gets defaults written to it. */
export function loadSettings(root: string): ProjectSettings {
  const file = settingsPath(root);
  if (!isFileSync(file)) {
    const settings = newSettings();
    writeSettings(root, settings);
    return settings;
  }
  let data: unknown;
  try {
    data = loads(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof JSONDecodeError) throw new ValueError(`${file} is not valid JSON (line ${error.lineno}): fix or delete it`);
    throw error;
  }
  try {
    return validateSettings(data);
  } catch (error) {
    if (error instanceof ValidationError) throw new ValueError(`${file}: ${explain(error)}`);
    throw error;
  }
}

/** Apply dotted-key changes such as {"search.years": "2015-", "fetch.limit": 30}. */
export function applyChanges(settings: ProjectSettings, changes: Record<string, unknown>): ProjectSettings {
  const data: Record<string, any> = deepcopy(settings);
  for (const [dotted, value] of Object.entries(changes)) {
    const parts = dotted.split(".");
    if (parts[0] === "mode" || parts[0] === "version") throw new ValueError(`'${dotted}' cannot be changed`);
    if (parts[0] === "bot" && settings.mode !== "bot") throw new ValueError("bot settings exist only in bot projects");
    if (parts[0] === "research") {
      if (settings.mode === "bot") throw new ValueError("research settings exist only in interactive projects");
      if (data.research === null || data.research === undefined) data.research = researchDefaults(); // a project created before research modes
    }
    let target = data;
    for (const part of parts.slice(0, -1)) {
      if (!isDict(target[part])) throw new ValueError(`Unknown setting '${dotted}'`);
      target = target[part];
    }
    if (!Object.hasOwn(target, parts[parts.length - 1])) throw new ValueError(`Unknown setting '${dotted}'`);
    target[parts[parts.length - 1]] = value;
  }
  if (settings.mode === "bot" && isDict(data.bot)) sessionCap(Object.hasOwn(data.bot, "max_new_articles") ? data.bot.max_new_articles : 5);
  try {
    return validateSettings(data);
  } catch (error) {
    if (error instanceof ValidationError) throw new ValueError(explain(error));
    throw error;
  }
}

/** Question filters for a years setting; empty for None (engine default) or 'all'. */
export function yearFilters(years: string | null): Record<string, string> {
  if (!years || years === "all") return years === "all" ? { from_date: "1800-01-01" } : {};
  const [, start, end] = YEARS.exec(years)!;
  const filters: Record<string, string> = { from_date: `${start}-01-01` };
  if (end) filters.to_date = `${end}-12-31`;
  return filters;
}
