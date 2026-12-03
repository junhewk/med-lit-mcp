/**
 * Reproducible PICO/PCC search, originating from hermes-medical-search 0.2.1 (MIT).
 * Copyright (c) 2026 Junhewk. See NOTICE for the original MIT terms and repository license.
 */
import { cpCompare } from "../compat/json.ts";
import { ValueError, pyStrip, repr, squash, truthy } from "../compat/py.ts";
import { casefold, dateIso, isDict, pyDict, pyIterable, pyStr } from "./semantics.ts";

export const SCHEMA_VERSION = "2";
export const LEGACY_SCHEMA_VERSION = "1";
export const SOURCES = ["pubmed", "pmc", "openalex", "semantic-scholar", "scopus"] as const;
export const CORE_SOURCES = SOURCES.slice(0, -1);

// ISO 639-1, full English name, and ISO 639-2/B and /T aliases.
const LANGUAGE_ALIASES: [string, string, string[]][] = [
  ["af", "afrikaans", ["afr"]], ["am", "amharic", ["amh"]], ["ar", "arabic", ["ara"]],
  ["az", "azerbaijani", ["aze"]], ["bg", "bulgarian", ["bul"]], ["bn", "bengali", ["ben"]],
  ["bs", "bosnian", ["bos"]], ["ca", "catalan", ["cat"]], ["cs", "czech", ["cze", "ces"]],
  ["cy", "welsh", ["wel", "cym"]], ["da", "danish", ["dan"]], ["de", "german", ["ger", "deu"]],
  ["el", "greek", ["gre", "ell"]], ["en", "english", ["eng"]], ["eo", "esperanto", ["epo"]],
  ["es", "spanish", ["spa"]], ["et", "estonian", ["est"]], ["fa", "persian", ["per", "fas"]],
  ["fi", "finnish", ["fin"]], ["fr", "french", ["fre", "fra"]], ["gd", "scottish gaelic", ["gla"]],
  ["he", "hebrew", ["heb"]], ["hi", "hindi", ["hin"]], ["hr", "croatian", ["hrv"]],
  ["hu", "hungarian", ["hun"]], ["hy", "armenian", ["arm", "hye"]], ["id", "indonesian", ["ind"]],
  ["is", "icelandic", ["ice", "isl"]], ["it", "italian", ["ita"]], ["ja", "japanese", ["jpn"]],
  ["ka", "georgian", ["geo", "kat"]], ["ko", "korean", ["kor"]], ["la", "latin", ["lat"]],
  ["lt", "lithuanian", ["lit"]], ["lv", "latvian", ["lav"]], ["mi", "maori", ["mao", "mri"]],
  ["mk", "macedonian", ["mac", "mkd"]], ["ml", "malayalam", ["mal"]], ["ms", "malay", ["may", "msa"]],
  ["nl", "dutch", ["dut", "nld"]], ["no", "norwegian", ["nor"]], ["pl", "polish", ["pol"]],
  ["ps", "pushto", ["pus"]], ["pt", "portuguese", ["por"]], ["ro", "romanian", ["rum", "ron"]],
  ["ru", "russian", ["rus"]], ["rw", "kinyarwanda", ["kin"]], ["sa", "sanskrit", ["san"]],
  ["sk", "slovak", ["slo", "slk"]], ["sl", "slovenian", ["slv"]], ["sq", "albanian", ["alb", "sqi"]],
  ["sr", "serbian", ["srp"]], ["sv", "swedish", ["swe"]], ["th", "thai", ["tha"]],
  ["tr", "turkish", ["tur"]], ["uk", "ukrainian", ["ukr"]], ["ur", "urdu", ["urd"]],
  ["vi", "vietnamese", ["vie"]], ["zh", "chinese", ["chi", "zho"]],
];
export const LANGUAGE_CODES: Record<string, string> = {};
export const LANGUAGE_NAMES: Record<string, string> = {};
for (const [code, name, aliases] of LANGUAGE_ALIASES) {
  for (const alias of [name, code, ...aliases]) {
    LANGUAGE_CODES[alias] = code;
    LANGUAGE_NAMES[alias] = name;
  }
}
Object.assign(LANGUAGE_CODES, { und: "", undetermined: "", mul: "", multiple: "" });

export class ValidationError extends ValueError { override readonly pyType: string = "ValidationError"; }

export function languageCode(value: string): string {
  const normalized = casefold(squash(value));
  return Object.hasOwn(LANGUAGE_CODES, normalized) ? LANGUAGE_CODES[normalized] : normalized;
}

export function languageName(value: string): string {
  const normalized = casefold(squash(value));
  return Object.hasOwn(LANGUAGE_NAMES, normalized) ? LANGUAGE_NAMES[normalized] : normalized;
}

function strings(value: unknown, fieldName: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === "string")) {
    throw new ValidationError(`${fieldName} must be an array of strings`);
  }
  return dedupe(value);
}

function boolean(value: unknown, fieldName: string): boolean {
  if (value == null) return false;
  if (typeof value !== "boolean") throw new ValidationError(`${fieldName} must be true or false`);
  return value;
}

function date(value: unknown, fieldName: string): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new ValidationError(`${fieldName} must be an ISO date`);
  const normalized = dateIso(value);
  if (normalized === null) throw new ValidationError(`${fieldName} must be YYYY-MM-DD`);
  return normalized;
}

export class ConceptGroup {
  label: string;
  text: string;
  synonyms: string[];
  candidate_mesh: string[];
  resolved_mesh: string[];

  constructor(data: { label: string; text: string; synonyms?: string[]; candidate_mesh?: string[]; resolved_mesh?: string[] }) {
    this.label = data.label;
    this.text = data.text;
    this.synonyms = data.synonyms ?? [];
    this.candidate_mesh = data.candidate_mesh ?? [];
    this.resolved_mesh = data.resolved_mesh ?? [];
  }

  static fromDict(data: any, fieldName: string): ConceptGroup {
    if (!isDict(data)) throw new ValidationError(`${fieldName} must be an object`);
    const label = squash(pyStr(Object.hasOwn(data, "label") ? data.label : ""));
    const text = squash(pyStr(Object.hasOwn(data, "text") ? data.text : ""));
    if (!label) throw new ValidationError(`${fieldName}.label is required`);
    if (!text) throw new ValidationError(`${fieldName}.text is required`);
    return new ConceptGroup({
      label, text,
      synonyms: strings(data.synonyms, `${fieldName}.synonyms`),
      candidate_mesh: strings(data.candidate_mesh, `${fieldName}.candidate_mesh`),
      resolved_mesh: strings(data.resolved_mesh, `${fieldName}.resolved_mesh`),
    });
  }

  freeTerms(): string[] { return dedupe([this.text, ...this.synonyms]); }
  allTerms(): string[] { return dedupe([...this.freeTerms(), ...this.resolved_mesh]); }
  toDict(): Record<string, any> {
    return { label: this.label, text: this.text, synonyms: [...this.synonyms], candidate_mesh: [...this.candidate_mesh], resolved_mesh: [...this.resolved_mesh] };
  }
}

export class ConceptBlock {
  constructor(public groups: ConceptGroup[]) {}

  static fromDict(data: any, name: string, { schemaVersion }: { schemaVersion: string }): ConceptBlock {
    const fieldName = `components.${name}`;
    if (!isDict(data)) throw new ValidationError(`${fieldName} must be an object`);
    if (schemaVersion === LEGACY_SCHEMA_VERSION) {
      return new ConceptBlock([ConceptGroup.fromDict({ ...data, label: name }, fieldName)]);
    }
    if (!Array.isArray(data.groups) || !data.groups.length) throw new ValidationError(`${fieldName}.groups must be a non-empty array`);
    const groups = data.groups.map((value: unknown, index: number) => ConceptGroup.fromDict(value, `${fieldName}.groups[${index}]`));
    if (new Set(groups.map(group => casefold(group.label))).size !== groups.length) {
      throw new ValidationError(`${fieldName}.groups labels must be unique`);
    }
    return new ConceptBlock(groups);
  }

  freeTerms(): string[] { return dedupe(this.groups.flatMap(group => group.freeTerms())); }
  allTerms(): string[] { return dedupe(this.groups.flatMap(group => group.allTerms())); }
  toDict(): Record<string, any> { return { groups: this.groups.map(group => group.toDict()) }; }
}

export class SearchFilters {
  from_date: string | null;
  to_date: string | null;
  languages: string[];
  publication_types: string[];
  exclude_preprints: boolean;

  constructor(data: Partial<SearchFilters> = {}) {
    this.from_date = data.from_date ?? null;
    this.to_date = data.to_date ?? null;
    this.languages = data.languages ?? [];
    this.publication_types = data.publication_types ?? [];
    this.exclude_preprints = data.exclude_preprints ?? false;
  }

  static fromDict(data: any): SearchFilters {
    if (data == null) data = {};
    if (!isDict(data)) throw new ValidationError("filters must be an object");
    const result = new SearchFilters({
      from_date: date(data.from_date, "filters.from_date"),
      to_date: date(data.to_date, "filters.to_date"),
      languages: strings(data.languages, "filters.languages"),
      publication_types: strings(data.publication_types, "filters.publication_types"),
      exclude_preprints: boolean(data.exclude_preprints, "filters.exclude_preprints"),
    });
    if (result.from_date && result.to_date && result.from_date > result.to_date) {
      throw new ValidationError("filters.from_date must not be after filters.to_date");
    }
    return result;
  }

  toDict(): Record<string, any> {
    return { from_date: this.from_date, to_date: this.to_date, languages: [...this.languages], publication_types: [...this.publication_types], exclude_preprints: this.exclude_preprints };
  }
}

export class Question {
  schema_version: string;
  framework: string;
  question: string;
  components: Record<string, ConceptBlock>;
  filters: SearchFilters;
  sources: string[];
  exclude_sources: string[];
  migrated_from_schema: string | null;

  constructor(data: { schema_version: string; framework: string; question: string; components: Record<string, ConceptBlock>; filters?: SearchFilters; sources?: string[]; exclude_sources?: string[]; migrated_from_schema?: string | null }) {
    this.schema_version = data.schema_version;
    this.framework = data.framework;
    this.question = data.question;
    this.components = data.components;
    this.filters = data.filters ?? new SearchFilters();
    this.sources = data.sources ?? [];
    this.exclude_sources = data.exclude_sources ?? [];
    this.migrated_from_schema = data.migrated_from_schema ?? null;
  }

  static fromDict(data: any): Question {
    if (!isDict(data)) throw new ValidationError("question input must be a JSON object");
    const inputVersion = pyStr(Object.hasOwn(data, "schema_version") ? data.schema_version : "");
    if (![LEGACY_SCHEMA_VERSION, SCHEMA_VERSION].includes(inputVersion)) {
      throw new ValidationError(`unsupported schema_version ${repr(inputVersion)}; expected '1' or '2'`);
    }
    const framework = pyStr(Object.hasOwn(data, "framework") ? data.framework : "").toUpperCase();
    if (!["PICO", "PCC"].includes(framework)) throw new ValidationError("framework must be PICO or PCC");
    const question = pyStrip(pyStr(Object.hasOwn(data, "question") ? data.question : ""));
    if (!question) throw new ValidationError("question is required");
    const raw = data.components;
    if (!isDict(raw)) throw new ValidationError("components must be an object");
    const required = framework === "PICO" ? ["population", "intervention"] : ["population", "concept"];
    const optional = framework === "PICO" ? ["comparison", "outcome"] : ["context"];
    const components: Record<string, ConceptBlock> = {};
    for (const name of [...required, ...optional]) {
      if (Object.hasOwn(raw, name) && raw[name] != null && raw[name] !== "") {
        components[name] = ConceptBlock.fromDict(raw[name], name, { schemaVersion: inputVersion });
      } else if (required.includes(name)) {
        throw new ValidationError(`components.${name} is required for ${framework}`);
      }
    }
    const sources = validateSources(Object.hasOwn(data, "sources") ? data.sources : [], "sources");
    const excluded = validateSources(Object.hasOwn(data, "exclude_sources") ? data.exclude_sources : [], "exclude_sources");
    return new Question({ schema_version: SCHEMA_VERSION, framework, question, components, filters: SearchFilters.fromDict(data.filters), sources, exclude_sources: excluded, migrated_from_schema: inputVersion !== SCHEMA_VERSION ? inputVersion : null });
  }

  toDict(): Record<string, any> {
    return { schema_version: this.schema_version, framework: this.framework, question: this.question, components: Object.fromEntries(Object.entries(this.components).map(([key, value]) => [key, value.toDict()])), filters: this.filters.toDict(), sources: this.sources, exclude_sources: this.exclude_sources };
  }
}

export class QueryDegradation {
  constructor(public feature: string, public reason: string, public fallback: string) {}
  static fromDict(data: any, fieldName: string): QueryDegradation {
    if (!isDict(data)) throw new ValidationError(`${fieldName} must be an object`);
    const values = ["feature", "reason", "fallback"].map(key => squash(pyStr(Object.hasOwn(data, key) ? data[key] : "")));
    for (const [index, key] of ["feature", "reason", "fallback"].entries()) {
      if (!values[index]) throw new ValidationError(`${fieldName}.${key} is required`);
    }
    return new QueryDegradation(values[0], values[1], values[2]);
  }
  toDict(): Record<string, string> { return { feature: this.feature, reason: this.reason, fallback: this.fallback }; }
}

export class SourceStrategy {
  source: string;
  query: string;
  precision_query: string | null;
  selected_variant: string;
  request_parameters: Record<string, any>;
  warnings: string[];
  degradations: QueryDegradation[];

  constructor(data: { source: string; query: string; precision_query: string | null; selected_variant: string; request_parameters: Record<string, any>; warnings?: string[]; degradations?: QueryDegradation[] }) {
    this.source = data.source;
    this.query = data.query;
    this.precision_query = data.precision_query;
    this.selected_variant = data.selected_variant;
    this.request_parameters = data.request_parameters;
    this.warnings = data.warnings ?? [];
    this.degradations = data.degradations ?? [];
  }

  static fromDict(data: any): SourceStrategy {
    if (!isDict(data)) throw new ValidationError("source strategy must be an object");
    const source = pyStr(Object.hasOwn(data, "source") ? data.source : "");
    if (!(SOURCES as readonly string[]).includes(source)) throw new ValidationError(`unsupported source ${repr(source)}`);
    const selected = pyStr(Object.hasOwn(data, "selected_variant") ? data.selected_variant : "sensitivity");
    if (!["sensitivity", "precision"].includes(selected)) throw new ValidationError("selected_variant must be sensitivity or precision");
    const query = pyStrip(pyStr(Object.hasOwn(data, "query") ? data.query : ""));
    const precision = data.precision_query;
    if (!query) throw new ValidationError(`empty query for ${source}`);
    if (selected === "precision" && !truthy(precision)) throw new ValidationError(`precision variant is unavailable for ${source}`);
    return new SourceStrategy({
      source,
      query,
      precision_query: truthy(precision) ? pyStrip(pyStr(precision)) : null,
      selected_variant: selected,
      request_parameters: pyDict(truthy(data.request_parameters) ? data.request_parameters : {}),
      warnings: strings(data.warnings, `strategies.${source}.warnings`),
      degradations: pyIterable(truthy(data.degradations) ? data.degradations : []).map((value, index) => QueryDegradation.fromDict(value, `strategies.${source}.degradations[${index}]`)),
    });
  }

  get selectedQuery(): string { return this.selected_variant === "precision" && this.precision_query ? this.precision_query : this.query; }
  toDict(): Record<string, any> {
    return { source: this.source, query: this.query, precision_query: this.precision_query, selected_variant: this.selected_variant, request_parameters: this.request_parameters, warnings: this.warnings, degradations: this.degradations.map(item => item.toDict()) };
  }
}

export class Strategy {
  schema_version: string;
  tool_version: string;
  mode: string;
  created_at: string;
  question: Question;
  limit_per_source: number | string;
  strategies: Record<string, SourceStrategy>;
  warnings: string[];

  constructor(data: { schema_version: string; tool_version: string; mode: string; created_at: string; question: Question; limit_per_source: number | string; strategies: Record<string, SourceStrategy>; warnings?: string[] }) {
    this.schema_version = data.schema_version;
    this.tool_version = data.tool_version;
    this.mode = data.mode;
    this.created_at = data.created_at;
    this.question = data.question;
    this.limit_per_source = data.limit_per_source;
    this.strategies = data.strategies;
    this.warnings = data.warnings ?? [];
  }

  static fromDict(data: any): Strategy {
    if (!isDict(data)) throw new ValidationError("strategy must be a JSON object");
    const version = pyStr(data.schema_version);
    if (version !== SCHEMA_VERSION) {
      if (version === LEGACY_SCHEMA_VERSION) throw new ValidationError("v0.1 run directories cannot be resumed by v0.2; re-plan the v1 question");
      throw new ValidationError("unsupported strategy schema_version");
    }
    const mode = pyStr(Object.hasOwn(data, "mode") ? data.mode : "");
    if (!["quick", "review"].includes(mode)) throw new ValidationError("mode must be quick or review");
    const limit = Object.hasOwn(data, "limit_per_source") ? data.limit_per_source : 0;
    if (limit !== "all" && (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0)) {
      throw new ValidationError("limit_per_source must be a positive integer or 'all'");
    }
    const strategies = Object.fromEntries(Object.entries(pyDict(truthy(data.strategies) ? data.strategies : {})).map(([name, value]) => [name, SourceStrategy.fromDict(value)]));
    if (!Object.keys(strategies).length) throw new ValidationError("at least one source strategy is required");
    return new Strategy({ schema_version: SCHEMA_VERSION, tool_version: pyStr(Object.hasOwn(data, "tool_version") ? data.tool_version : ""), mode, created_at: pyStr(Object.hasOwn(data, "created_at") ? data.created_at : ""), question: Question.fromDict(data.question), limit_per_source: limit, strategies, warnings: strings(data.warnings, "warnings") });
  }

  toDict(): Record<string, any> {
    return { schema_version: this.schema_version, tool_version: this.tool_version, mode: this.mode, created_at: this.created_at, question: this.question.toDict(), limit_per_source: this.limit_per_source, strategies: Object.fromEntries(Object.entries(this.strategies).map(([key, value]) => [key, value.toDict()])), warnings: this.warnings };
  }
}

function validateSources(value: unknown, fieldName: string): string[] {
  const names = strings(value, fieldName).map(casefold);
  const unknown = [...new Set(names)].filter(name => !(SOURCES as readonly string[]).includes(name)).sort(cpCompare);
  if (unknown.length) throw new ValidationError(`unsupported ${fieldName}: ${unknown.join(", ")}`);
  return [...new Set(names)];
}

function dedupe(values: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const cleaned = squash(value);
    const key = casefold(cleaned);
    if (cleaned && !seen.has(key)) { seen.add(key); result.push(cleaned); }
  }
  return result;
}
