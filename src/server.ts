/**
 * med-lit-mcp: stdio MCP server for staged medical literature review (server.py).
 *
 * The tool and prompt surface (names, descriptions, argument and output schemas, annotations,
 * instructions) is Python 0.4.0's, published from src/surface/surface.json; this file supplies
 * what each tool does.
 */
import path from "node:path";
import { dumps } from "./compat/json.ts";
import { ValueError, truthy } from "./compat/py.ts";
import * as config from "./config.ts";
import * as keys from "./keys.ts";
import { type CallContext, type PromptHandler, type ServerDefinition, type TextContent, type ToolHandler, serve } from "./mcp/protocol.ts";
import * as projects from "./projects.ts";
import * as runs from "./runs.ts";
import * as settings from "./settings.ts";
import { MIGRATIONS, database, questionText } from "./store.ts";
import surface from "./surface/surface.json" with { type: "json" };
import { VERSION } from "./version.ts";

export const INSTRUCTIONS: string = surface.instructions;

// 2.2 exception: was "... or `uvx med-lit-mcp setup bot --edit` to change its question and criteria"
const BOT_ONLY = (name: string) =>
  `'${name}' is a bot project: it searches on its schedule; use manage_bot in normal chat or \`${config.COMMAND} setup bot --edit\` to change its question and criteria`;

function notBot(project: projects.Project): projects.Project {
  if (project.mode === "bot") throw new ValueError(BOT_ONLY(project.name));
  return project;
}

/**
 * question.model_dump(mode="json", exclude_none=True) on the validated ResearchQuestion. pydantic drops
 * None only from model fields; ResearchQuestion's lists hold strings or models and it has no dict
 * field, so dropping every null is the same here.
 */
export function questionDump(question: unknown): any {
  const strip = (v: any): any => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined).map(([k, x]) => [k, strip(x)]));
    return v;
  };
  return strip(question);
}

/** _page: a JSON header plus the page text, or the done result as one JSON block. */
function page(result: Record<string, any>): TextContent[] {
  if (truthy(result.done)) return [{ type: "text", text: dumps(result, { ensureAscii: false }) }];
  const header = result.header;
  const block = `<article uid="${header.uid}" page="${header.page + 1}/${header.page_count}" `
    + `content_type="${header.content_type}">\n${result.text}\n</article>`;
  return [{ type: "text", text: dumps(header, { ensureAscii: false }) }, { type: "text", text: block }];
}

/** _run: saved settings reach the environment before every tool, as Python's did. */
const run = <T>(fn: () => T | Promise<T>): Promise<T> => {
  keys.loadIntoEnviron();
  return Promise.resolve().then(fn);
};

// Modules other than the foundation load on first use, so a server with stages left out (or a
// `--check`) does not read what it does not need.
const mod = {
  onboarding: () => import("./onboarding.ts"),
  botManagement: () => import("./bot_management.ts"),
  bot: () => import("./bot.ts"),
  research: () => import("./research.ts"),
  search: () => import("./search.ts"),
  screening: () => import("./screening.ts"),
  triage: () => import("./triage.ts"),
  fetch: () => import("./fetch.ts"),
  wiki: () => import("./wiki.ts"),
  wikiExport: () => import("./wiki_export.ts"),
  guides: () => import("./guides.ts"),
};

export const TOOLS: Record<string, ToolHandler> = {
  med_lit_settings: ({ action }, { compact }) => run(async () => {
    const onboarding = await mod.onboarding();
    if (action === "open") return onboarding.openForm();
    const status = onboarding.status();
    if (compact) {
      const warning = (await import("./local_service.ts")).serviceWarning();
      if (warning) status.service_warning = warning;
    }
    return status;
  }),
  review_defaults: ({ mode, changes }) => run(async () => (await mod.onboarding()).defaults(mode, changes)),
  bot_sources: () => run(async () => (await mod.botManagement()).sources()),
  create_bot: ({ name, from_run, schedule, changes, confirmed }) =>
    run(async () => (await mod.botManagement()).create(name, from_run, schedule, changes, confirmed)),
  manage_bot: ({ project, action, schedule, changes, question, sources, include, exclude, confirmed }) =>
    run(async () => (await mod.botManagement()).manage(project, action, schedule, changes,
      question !== null ? questionDump(question) : null, sources, include, exclude, confirmed)),
  create_project: async ({ name, path }) => {
    if (projects.scope() === "bot") {
      // 2.2 exception: was "create them with `uvx med-lit-mcp setup bot`"
      throw new ValueError(`This server only runs bot projects; create them with \`${config.COMMAND} setup bot\``);
    }
    const project = await run(() => projects.createProject(name, path));
    return { ...project.summary(), note: "Search with start_search(project=...) once the question is approved." };
  },
  project_settings: ({ project, changes }) => run(() => {
    const owner = projects.getProject(project);
    let current = settings.loadSettings(owner.root);
    if (truthy(changes)) {
      if (current.mode === "bot") {
        // 2.2 exception: was "... or `uvx med-lit-mcp setup bot --edit` to change bot settings"
        throw new ValueError(`Use manage_bot in normal chat or \`${config.COMMAND} setup bot --edit\` to change bot settings`);
      }
      current = settings.applyChanges(current, changes);
      settings.writeSettings(owner.root, current);
    }
    return { ...owner.summary(), file: settings.settingsPath(owner.root), settings: current };
  }),
  list_projects: () => run(() => projects.listProjects()),
  open_project: async ({ path }) => (await run(() => projects.openProject(path))).summary(),
  research_next: async ({ project, run_id, confirm }) => {
    keys.loadIntoEnviron();
    if (!config.ncbiEmail()) {
      return { step: "setup", do: "med_lit_settings", action: "open", ask_researcher: true,
        message: "Complete the private settings form before starting a review. Never enter your email or API keys in chat." };
    }
    return run(async () => (await mod.research()).researchNext(project, run_id, confirm));
  },
  guide: async ({ topic }) => (await mod.guides()).GUIDES[topic],
  validate_question: ({ question, sources, project }) => run(async () => {
    const owner = project === null && !(await projects.listProjects()).length ? null : projects.getProject(project);
    return (await mod.search()).validateQuestion(questionDump(question), sources, owner);
  }),
  start_search: ({ question_id, project, limit_per_source, wait_seconds }) => run(async () => {
    const search = await mod.search();
    const draft = search.loadDraft(question_id);
    const name = truthy(project) ? project : (Object.hasOwn(draft, "project") ? draft.project : null);
    return search.startSearch(notBot(projects.getProject(name)), draft.question, draft.sources,
      { limitPerSource: limit_per_source, waitSeconds: wait_seconds });
  }),
  resume_search: ({ run_id, wait_seconds, retry_failed_sources }) =>
    run(async () => (await mod.search()).resumeSearch(run_id, wait_seconds, { retryFailedSources: retry_failed_sources })),
  add_skipped_articles: async ({ run_id, uids }) => {
    if (projects.scope() === "bot") throw new ValueError("Only the researcher can add skipped articles");
    return run(async () => (await mod.search()).addSkipped(run_id, uids));
  },
  set_screening_criteria: ({ run_id, include, exclude, replace, reasons }) => run(async () => {
    notBot(projects.locate(run_id)[0]);
    return (await mod.screening()).setCriteria(run_id, include, exclude, { replace, reasons });
  }),
  next_triage_batch: ({ run_id }, { compact }) => run(async () => (await mod.triage()).nextBatch(run_id, compact?.budget)),
  record_triage_scores: ({ run_id, revision, scores }) => run(async () => (await mod.triage()).recordScores(run_id, revision, scores)),
  next_screening_batch: ({ run_id, batch_size, new_round }, { compact }) =>
    run(async () => (await mod.screening()).nextBatch(run_id, batch_size, { newRound: new_round, compactBudget: compact?.budget })),
  record_screening_decisions: ({ run_id, revision, decisions }, context: CallContext) =>
    run(async () => (await mod.screening()).recordDecisions(run_id, revision, decisions, { client: context.client })),
  review_article: async ({ run_id, uid, decision, reason, criterion }, context: CallContext) => {
    if (projects.scope() === "bot") throw new ValueError("Uncertain articles wait for the researcher; a bot never decides them");
    return run(async () => (await mod.screening()).review(run_id, uid, decision, reason, { criterion, client: context.client }));
  },
  fetch_articles: ({ run_id, uids, max_items, retry_failed, retry_abstract_only }) =>
    run(async () => (await mod.fetch()).fetchBatch(run_id, uids, { maxItems: max_items, retryFailed: retry_failed, retryAbstractOnly: retry_abstract_only })),
  add_full_text: ({ run_id, uid, url, path, first_page, last_page, confirmed }) =>
    run(async () => (await mod.fetch()).addFullText(run_id, uid, { url, path, firstPage: first_page, lastPage: last_page, confirmed })),
  next_report: ({ run_id, offset }, { compact }) => run(async () => (await mod.research()).nextReport(run_id, offset, compact)),
  record_report: ({ run_id, answer, findings, body, limitations }) =>
    run(async () => (await mod.research()).recordReport(run_id, answer, body, findings, [...limitations])),
  record_evaluation: ({ run_id, sufficient, assessment, gaps, adequate, question }) =>
    run(async () => (await mod.research()).recordEvaluation(run_id, sufficient, assessment, [...gaps], [...adequate],
      question === null ? null : questionDump(question))),
  wiki_tasks: ({ run_id }, { compact }) => run(async () => (await mod.wiki()).workPlan(run_id, null, compact !== undefined)),
  next_wiki_article: async ({ run_id, max_pages, uid }, { compact }) => {
    const result = await run(async () => (await mod.wiki()).nextArticle(run_id, max_pages, uid));
    return compact ? result : page(result);
  },
  get_article_page: async ({ run_id, uid, page: index }, { compact }) => {
    const result = await run(async () => (await mod.wiki()).getPage(run_id, uid, index));
    return compact ? result : page(result);
  },
  record_extraction: ({ run_id, uid, content_sha256, page: index, entities, relationships }, context: CallContext) =>
    run(async () => (await mod.wiki()).recordExtraction(run_id, uid, content_sha256, index, entities, relationships, { client: context.client })),
  find_entities: ({ query, project, entity_type, limit }) =>
    run(async () => (await mod.wiki()).findEntities(projects.getProject(project), query, entity_type, limit)),
  list_duplicate_candidates: ({ project, run_id, limit }) =>
    run(async () => (await mod.wiki()).listDuplicateCandidates(projects.getProject(project), run_id, limit)),
  resolve_duplicates: ({ decisions, project }) =>
    run(async () => (await mod.wiki()).resolveDuplicates(projects.getProject(project), decisions)),
  merge_entities: ({ keep_id, merge_ids, reason, project, canonical_name, entity_type }) =>
    run(async () => (await mod.wiki()).mergeEntities(projects.getProject(project), keep_id, merge_ids,
      { canonicalName: canonical_name, entityType: entity_type, reason })),
  next_synthesis: ({ project, run_id, min_sources }, { compact }) => run(async () => {
    const owner = truthy(run_id) && project === null ? projects.locate(run_id)[0] : projects.getProject(project);
    return (await mod.wiki()).nextSynthesis(owner, run_id, min_sources, compact);
  }),
  record_synthesis: ({ entity_id, input_digest, summary, synthesis, sections, key_aspects, related_entities, project }, context: CallContext) =>
    run(async () => (await mod.wiki()).recordSynthesis(projects.getProject(project), entity_id, input_digest, summary, synthesis,
      key_aspects, related_entities, { sections, client: context.client })),
  export_wiki: ({ project }) => run(async () => (await mod.wikiExport()).exportWiki(projects.getProject(project))),
  list_runs: ({ project, limit }) => run(() => runs.listRuns(projects.getProject(project), limit)),
  get_run_status: ({ run_id }) => run(async () => {
    const [project, dir] = projects.locate(run_id);
    const manifest = runs.loadManifest(run_id);
    const [duplicates, stale] = database(project.db, conn => [
      conn.execute("SELECT COUNT(*) FROM kg_duplicate_candidates WHERE status='pending'").scalar(),
      conn.execute("SELECT COUNT(*) FROM kg_syntheses WHERE stale=1").scalar(),
    ]);
    return {
      ...project.summary(),
      ...runs.summary(manifest),
      question: questionText(dir),
      report: (await mod.research()).reportBrief(manifest),
      pending_duplicates: duplicates,
      stale_syntheses: stale,
      available_next_steps: runs.nextSteps(manifest),
    };
  }),
  list_articles: ({ run_id, decision, fetch_status, wiki_status, offset, limit }) =>
    run(() => runs.listArticles(run_id, { decision, fetch: fetch_status, wiki: wiki_status, offset, limit })),
  bot_start: ({ project }) => run(async () => (await mod.bot()).botStart(project)),
  bot_next: ({ project }) => run(async () => (await mod.bot()).botNext(project)),
  bot_finish: ({ project }) => run(async () => (await mod.bot()).botFinish(project)),
};

export const PROMPTS: Record<string, PromptHandler> = {
  research_question: ({ question }) =>
    `Research question: ${question}\n\nRun a med-lit review of this question. Call research_next and `
    + "follow it step by step. Where a step asks me (mode and search settings, the question, the criteria "
    + "and their reasons, whether to screen on, the uncertain articles), show me what it lists in plain "
    + "words and wait for my answer. Keep me posted in one or two lines between steps. At the end, reply "
    + "with the report's answer and where the full report is.",
  plan_search: ({ question }) =>
    `Research question: ${question}\n\nDraft a PICO or PCC question in my terms: one group per `
    + "separately required facet, only true synonyms within a group, no ambiguous bare acronyms, "
    + "and PCC context only for a setting. Suggest candidate MeSH headings. Call "
    + "validate_question and show me the normalized question, sources, date range, and warnings. "
    + "Do not start the search until I approve it.",
  screen_run: ({ run_id }) =>
    `Screen run ${run_id}. If no criteria are set, ask me for inclusion and exclusion criteria `
    + "first. Then repeat next_screening_batch and record_screening_decisions until the session is "
    + "complete (triage the titles first when it asks), and summarize the include/exclude/uncertain counts.",
  build_wiki: ({ run_id }) => `Build the wiki for run ${run_id}: call wiki_tasks and follow it until the wiki is exported.`,
};

export const STAGE_TOOLS: Record<string, string[]> = surface.stage_tools;
export const STAGE_PROMPTS: Record<string, string[]> = surface.stage_prompts;
const BOT_HIDDEN = ["med_lit_settings", "review_defaults", "bot_sources", "create_bot", "manage_bot"];

/**
 * record_evaluation's question: Hermes collapses the optional object to its object branch, so a
 * model with no question sends {} (pydantic BeforeValidator: {}, "" and "null" mean None).
 */
const BEFORE = {
  record_evaluation: {
    question: (value: unknown) => {
      const empty = value !== null && typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length;
      return empty || value === "" || value === "null" ? null : value;
    },
  },
};

/** The server's tools and prompts after MED_LIT_STAGES and MED_LIT_SCOPE (apply_stages). */
export function definition(): ServerDefinition & { stages: string[] } {
  const enabled: string[] = config.enabledStages();
  const hiddenTools = new Set<string>();
  const hiddenPrompts = new Set<string>();
  for (const stage of config.STAGES) {
    if (!enabled.includes(stage)) {
      for (const name of STAGE_TOOLS[stage]) hiddenTools.add(name);
      for (const name of STAGE_PROMPTS[stage] ?? []) hiddenPrompts.add(name);
    }
  }
  if (projects.scope() === "bot") for (const name of BOT_HIDDEN) hiddenTools.add(name);
  return {
    name: surface.name,
    version: VERSION,
    instructions: INSTRUCTIONS,
    tools: surface.tools.filter(t => !hiddenTools.has(t.name)),
    prompts: surface.prompts.filter(p => !hiddenPrompts.has(p.name)),
    toolHandlers: TOOLS,
    promptHandlers: PROMPTS,
    before: BEFORE,
    unstructured: new Set(["next_wiki_article", "get_article_page"]),
    stages: enabled,
  };
}

/** Report configuration without starting stdio (safe to print). */
export async function check(def = definition(), toolCount = def.tools.length): Promise<number> {
  const report = {
    version: VERSION,
    projects_registry: path.join(config.stateDir(), "projects.json"),
    new_projects_in: config.projectsDir(),
    projects: await projects.listProjects(),
    database_schema: MIGRATIONS.length,
    config_dir: keys.configDir(),
    ncbi_email: Boolean(config.ncbiEmail()),
    keys: Object.fromEntries(keys.status().map(row => [row.key, row.source])),
    scope: projects.scope(),
    stages: def.stages,
    tools: toolCount,
  };
  process.stdout.write(dumps(report, { indent: 2 }) + "\n");
  const warning = (await import("./local_service.ts")).serviceWarning();
  if (warning) process.stderr.write(warning + "\n");
  if (!report.ncbi_email) process.stderr.write("warning: NCBI_EMAIL is not set; pubmed/pmc search and fetch need it\n");
  return 0;
}

const USAGE = "usage: evidence-review [-h] [--version] [--check]";
const OPTIONS = ["--help", "--version", "--check"];

/** argparse's reading of an option: exact, or an unambiguous prefix of a long option. */
function option(arg: string): string | null {
  if (arg === "-h") return "--help";
  if (!arg.startsWith("--") || arg.length < 3) return null;
  const matches = OPTIONS.filter(name => name.startsWith(arg));
  return matches.length === 1 ? matches[0] : null;
}

/**
 * The server command: `evidence-review [mcp] [--check] [--version]` (server.py main without setup/keys,
 * which src/cli.ts dispatches). argparse acts on -h and --version as it reaches them, before it
 * reports unrecognized arguments.
 */
export async function main(argv: string[]): Promise<number> {
  keys.loadIntoEnviron();
  const args = argv[0] === "mcp" ? argv.slice(1) : argv;
  let checkRequested = false;
  let compact = process.env.MED_LIT_COMPACT === "1";
  const unknown: string[] = [];
  for (const arg of args) {
    if (arg === "--compact" && argv[0] === "mcp") {
      compact = true;
      continue;
    }
    const name = option(arg);
    if (name === "--help") {
      // Description: Python's listed "setup, keys"; the port adds connect and remove.
      process.stdout.write(`${USAGE}\n\nevidence-review stdio MCP server. Other commands: setup, keys, connect, remove.\n\n`
        + "options:\n  -h, --help  show this help message and exit\n  --version   show program's version number and exit\n"
        + "  --check     Print configuration and exit\n");
      return 0;
    }
    if (name === "--version") {
      process.stdout.write(`evidence-review ${VERSION}\n`);
      return 0;
    }
    if (name === "--check") checkRequested = true;
    else unknown.push(arg);
  }
  if (unknown.length) {
    process.stderr.write(`${USAGE}\nevidence-review: error: unrecognized arguments: ${unknown.join(" ")}\n`);
    return 2;
  }
  const def = definition();
  const desktop = compact && process.env.MED_LIT_DESKTOP_PLUGIN === "1" && def.tools.some(t => t.name === "med_lit_settings");
  const profile = compact ? (await import("./mcp/compact.ts")).compactProfile(def, desktop ? "turn_on" : undefined) : undefined;
  if (checkRequested) return check(def, profile?.tools.length);
  const hooks = desktop ? (await import("./work_dialog.ts")).discoveryHooks() : undefined;
  await serve(def, profile, hooks);
  return 0;
}
