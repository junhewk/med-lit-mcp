/**
 * Test support, as tests/helpers.py: each test gets its own temporary state, config, projects and
 * home folders through the environment, an "example" NCBI contact, and a project "Test review".
 * No network: Unpaywall, identifier lookups and MeSH checks are replaced (see `setUp`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach } from "node:test";
import { deepcopy } from "../src/compat/py.ts";
import { type Project, createProject, runDir } from "../src/projects.ts";
import { RUN_FILE, atomicJson, database, lockedRun, now, saveRun } from "../src/store.ts";

export const RECORD = {
  source: "pubmed",
  source_id: "123",
  pmid: "123",
  pmcid: null,
  title: "Communication training with language models",
  abstract: "Medical students practised shared decision making with a chatbot.",
  authors: ["A Researcher"],
  journal: "Medical Education",
  publication_date: "2026-01-01",
  url: "https://pubmed.ncbi.nlm.nih.gov/123/",
  doi: "10.1/example",
};
export const QUESTION = {
  framework: "PCC",
  question: "How are LLMs used in shared decision making?",
  components: {
    population: { groups: [{ text: "patients", synonyms: ["clinicians"] }] },
    concept: { groups: [{ text: "large language models", synonyms: ["LLM"] }] },
    context: { groups: [{ text: "shared decision making" }] },
  },
};

export function record(number: number, fields: Record<string, unknown> = {}): Record<string, any> {
  return { ...RECORD, source_id: String(number), pmid: String(number), doi: `10.1/example.${number}`, ...fields };
}

export interface Case {
  root: string;
  project: Project;
  /** Undo functions run after each test (Python's addCleanup). */
  cleanups: (() => void)[];
}

/** Hooks a module offers tests in place of Python's unittest.mock.patch, restored after each test. */
export function patch<T extends object, K extends keyof T>(c: Case, target: T, key: K, value: T[K]): void {
  const old = target[key];
  target[key] = value;
  c.cleanups.push(() => { target[key] = old; });
}

/**
 * Register the per-test fixture of tests/helpers.py's Case in the calling test file, and return
 * the live case (its fields are replaced before each test).
 */
export function useCase(options: { project?: boolean } = {}): Case {
  const c = {} as Case;
  const savedEnv = { ...process.env };
  beforeEach(async () => {
    // .native, as the code resolves paths: on Windows it also expands 8.3 short names (RUNNER~1).
    c.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "med-lit-test-")));
    c.cleanups = [];
    for (const key of Object.keys(process.env)) {
      // MED_LIT_ORACLE_PYTHON is test infrastructure (test/oracle.ts), not a med-lit setting.
      if (key === "MED_LIT_ORACLE_PYTHON") continue;
      if (key.startsWith("NCBI_") || key.startsWith("MED_LIT_") || key.startsWith("PI_CODING_AGENT_DIR")) delete process.env[key];
    }
    Object.assign(process.env, {
      MED_LIT_STATE_DIR: path.join(c.root, "state"),
      MED_LIT_CONFIG_DIR: path.join(c.root, "config"),
      MED_LIT_PROJECTS_DIR: path.join(c.root, "projects"),
      NCBI_EMAIL: "tester@example.org",
      CODEX_HOME: path.join(c.root, "codex"),
      PI_CODING_AGENT_DIR: path.join(c.root, "pi-agent"),
      // Setup also looks for Hermes Desktop's launchers under the home folder; never the real one.
      HOME: path.join(c.root, "home"),
      USERPROFILE: path.join(c.root, "home"),
    });
    for (const setUp of setUps) await setUp(c);
    if (options.project ?? true) c.project = await createProject("Test review");
    // No network in tests: Unpaywall knows no open-access copy unless a test says otherwise.
    patch(c, (await import("../src/fetch.ts")).hooks, "unpaywallLocations", async () => []);
  });
  afterEach(() => {
    for (const cleanup of c.cleanups.reverse()) cleanup();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(c.root, { recursive: true, force: true });
  });
  after(() => undefined);
  return c;
}

/**
 * Network replacements every test gets (helpers.py patches unpaywall_locations, find_identifiers
 * and _resolve_mesh). Modules register theirs here when they are ported: see test/setup-hooks.ts.
 */
export const setUps: ((c: Case) => void | Promise<void>)[] = [];

// Nor do title lookups for records without a DOI, PMID or PMCID find anything, nor do MeSH checks
// during validation reach NCBI: every suggested heading is taken as valid.
setUps.push(async c => {
  const { hooks } = await import("../src/search.ts");
  patch(c, hooks, "findIdentifiers", async () => [null, "no DOI or PMID found in PubMed or Crossref"]);
  patch(c, hooks, "resolveMesh", async (candidates: string[]) => Object.fromEntries(candidates.map(x => [x, x])));
});

export function makeRun(c: Case, records?: Record<string, any>[] | null, options: { include?: boolean; runId?: string } = {}): string {
  const include = options.include ?? true;
  const runId = options.runId ?? "a".repeat(32);
  records = records && records.length ? records : [RECORD];
  const dir = path.join(c.project.runs, runId);
  fs.mkdirSync(dir, { recursive: true });
  atomicJson(path.join(dir, "question.json"), { ...deepcopy(QUESTION), schema_version: "2" });
  const articles: Record<string, any> = {};
  for (const value of records) {
    const item: Record<string, any> = { record: deepcopy(value), fetch: "pending", wiki: "pending" };
    if (include) {
      item.screening = { decision: "include", reason: "Relevant", evidence: value.title, revision: 1, method: "agent" };
    }
    articles[`pubmed:${value.pmid}`] = item;
  }
  atomicJson(path.join(dir, RUN_FILE), {
    schema_version: 1,
    run_id: runId,
    created_at: now(),
    search_status: "complete",
    sources: ["pubmed"],
    limit_per_source: 20,
    selection_revision: include ? 1 : null,
    selection_criteria: include ? { include: ["communication training"], exclude: [] } : null,
    articles,
  });
  return runId;
}

/** Store article text as fetch would and mark it fetched in the manifest. */
export async function addText(c: Case, runId: string, uid: string, text: string, contentType = "full_text"): Promise<string> {
  const { saveArticle } = await import("../src/fetch.ts");
  const dir = runDir(runId);
  return lockedRun(dir, manifest => database(c.project.db, conn => {
    const item = manifest.articles[uid];
    const saved = saveArticle(conn, runId, uid, item.record, [text, contentType, "https://example.org", "test"]);
    const digest = saved[saved.length - 1];
    Object.assign(item, { fetch: contentType, content_sha256: digest });
    saveRun(dir, manifest);
    return digest;
  }));
}
