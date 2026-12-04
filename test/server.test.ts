/** tests/test_server.py */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as config from "../src/config.ts";
import * as fetch from "../src/fetch.ts";
import { makeServer } from "../src/mcp/protocol.ts";
import * as search from "../src/search.ts";
import { definition } from "../src/server.ts";
import * as settings from "../src/settings.ts";
import { VERSION } from "../src/version.ts";
import { QUESTION, RECORD, makeRun, patch, useCase } from "./helpers.ts";
import { FakeProcess } from "./search-fakes.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** `python -m med_lit_mcp` becomes the entry run through tsx. */
const SERVER = [process.execPath, "--import", "tsx", path.join(ROOT, "src", "main.ts")];

export function assertCompleteAnnotations(tools: any[]): void {
  for (const tool of tools) {
    const annotations = tool.annotations ?? {};
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof annotations[hint], "boolean", `${tool.name}.${hint}`);
    }
    if (annotations.readOnlyHint) {
      assert.equal(annotations.destructiveHint, false, tool.name);
      assert.equal(annotations.idempotentHint, true, tool.name);
    }
  }
}

/** The structured result of a successful call; a list result unwrapped from {result}. */
function structured(result: any): any {
  assert.ok(!result.isError, result.content?.[0]?.text);
  const value = result.structuredContent;
  return Object.keys(value).length === 1 && "result" in value ? value.result : value;
}

/** create_connected_server_and_client_session: the server's own request handler, in process. */
function connect() {
  const server = makeServer(definition());
  let id = 0;
  const request = async (method: string, params: unknown = {}) => ((await server.handle({ jsonrpc: "2.0", id: ++id, method, params } as any)) as any).result;
  return {
    listTools: async () => (await request("tools/list")).tools as any[],
    listPrompts: async () => (await request("prompts/list")).prompts as any[],
    callTool: (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args }),
  };
}

/** A minimal stdio MCP client, as mcp.client.stdio with ClientSession. */
async function stdioClient<T>(env: Record<string, string>, body: (request: (method: string, params?: unknown) => Promise<any>) => Promise<T>): Promise<T> {
  const child = spawn(SERVER[0], SERVER.slice(1), { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, (message: any) => void>();
  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = JSON.parse(line); // clean JSON-RPC: every stdout line parses
      waiting.get(message.id)?.(message);
    }
  });
  child.stderr.resume();
  let next = 0;
  const request = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
    const id = ++next;
    waiting.set(id, message => (message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result)));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    return await body(request);
  } finally {
    child.stdin.end();
    await new Promise(resolve => child.once("exit", resolve));
  }
}

async function initialize(request: (method: string, params?: unknown) => Promise<any>): Promise<any> {
  return request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
}

const c = useCase();

describe("ServerToolTests", () => {
  test("test_query_annotations_include_lazy_database_creation", async () => {
    assert.ok(!fs.existsSync(c.project.db));
    const client = connect();
    const listed = await client.listTools();
    assertCompleteAnnotations(listed);
    const tools = Object.fromEntries(listed.map(tool => [tool.name, tool]));
    for (const name of ["get_article_page", "find_entities", "list_duplicate_candidates", "get_run_status"]) {
      assert.equal(tools[name].annotations.readOnlyHint, false, name);
      assert.equal(tools[name].annotations.destructiveHint, false, name);
      assert.equal(tools[name].annotations.idempotentHint, true, name);
      assert.equal(tools[name].annotations.openWorldHint, false, name);
    }
    const result = structured(await client.callTool("find_entities", { query: "chatbot" }));
    assert.deepEqual(result, []);
    assert.ok(fs.statSync(c.project.db).isFile());
  });

  test("test_full_workflow_through_mcp_tools", async () => {
    const { GUIDES } = await import("../src/guides.ts");
    const client = connect();
    const listed = await client.listTools();
    assertCompleteAnnotations(listed);
    const tools: Record<string, any> = Object.fromEntries(listed.map(tool => [tool.name, tool]));
    assert.equal(Object.keys(tools).length, 43);
    assert.ok(JSON.stringify(tools.validate_question.inputSchema).includes("semantic-scholar"));
    assert.ok(!JSON.stringify(tools.start_search.inputSchema).includes("components"));
    // Clients that load tools on demand find tools by name: every tool is named in the
    // instructions or in a guide the instructions point to.
    const findable = definition().instructions + " " + Object.values(GUIDES as Record<string, string>).join(" ");
    assert.deepEqual(Object.keys(tools).filter(name => !findable.includes(name)), []);
    // Every argument states its own type: no $ref for a client to pass to the model unresolved.
    assert.deepEqual(Object.entries(tools).filter(([, tool]) => JSON.stringify(tool.inputSchema).includes("$ref")).map(([name]) => name), []);
    assert.equal(tools.validate_question.inputSchema.properties.question.type, "object");
    const ontology = await client.callTool("guide", { topic: "ontology" });
    assert.ok(ontology.content[0].text.includes("CONDITION"));
    assert.equal(tools.validate_question.annotations.readOnlyHint, false);
    assert.equal(tools.validate_question.annotations.idempotentHint, false);
    assert.equal(tools.wiki_tasks.annotations.readOnlyHint, false);
    assert.equal(tools.record_extraction.annotations.idempotentHint, false);
    assert.equal(tools.record_extraction.annotations.destructiveHint, true);
    assert.equal(tools.export_wiki.annotations.destructiveHint, true);
    assert.equal(tools.export_wiki.annotations.idempotentHint, true);
    assert.equal(tools.start_search.annotations.openWorldHint, true);
    assert.equal(tools.start_search.annotations.destructiveHint, false);
    assert.equal(tools.resume_search.annotations.destructiveHint, true);

    const bad = await client.callTool("validate_question", { question: { ...QUESTION, framework: "SPIDER" } });
    assert.equal(bad.isError, true);
    const checked = structured(await client.callTool("validate_question", { question: QUESTION }));
    assert.equal(checked.normalized_question.schema_version, "2");

    patch(c, search.hooks, "spawn", (argv: string[], options: any) => new FakeProcess(argv, options));
    const run = structured(await client.callTool("start_search", { question_id: checked.question_id, wait_seconds: 0 }));
    assert.equal(run.project, "Test review"); // the only project is used by default
    const created = structured(await client.callTool("create_project", { name: "Second review" }));
    assert.ok(created.path.endsWith("Second review"));
    const ambiguous = await client.callTool("list_runs", {});
    assert.equal(ambiguous.isError, true);
    assert.ok(ambiguous.content[0].text.includes("Several projects"));
    const runId = run.run_id;
    assert.equal(run.candidates, 1);

    await client.callTool("set_screening_criteria", { run_id: runId, include: ["chatbot"], exclude: [] });
    const batch = structured(await client.callTool("next_screening_batch", { run_id: runId }));
    const recorded = structured(await client.callTool("record_screening_decisions", {
      run_id: runId, revision: batch.revision,
      decisions: [{ uid: batch.items[0].uid, decision: "include", reason: "Uses a chatbot", evidence: "with a chatbot" }],
    }));
    assert.equal(recorded.remaining, 0);

    patch(c, fetch.hooks, "safeHttp", async () => { throw new fetch.OSError_("offline"); });
    const fetched = structured(await client.callTool("fetch_articles", { run_id: runId }));
    assert.equal(fetched.fetch.abstract_only, 1);

    const page = await client.callTool("next_wiki_article", { run_id: runId });
    assert.equal(page.content.length, 2);
    const header = JSON.parse(page.content[0].text);
    assert.ok(page.content[1].text.startsWith(`<article uid="${header.uid}" page="1/1"`));
    const extraction = structured(await client.callTool("record_extraction", {
      run_id: runId, uid: header.uid, content_sha256: header.content_sha256, page: 0,
      entities: [{ name: "chatbot", entity_type: "TECHNOLOGY", description: "Practice partner.", mention: "a chatbot" }],
      relationships: [],
    }));
    assert.equal(extraction.article_wiki_status, "kg_complete");
    assert.equal(JSON.parse((await client.callTool("next_wiki_article", { run_id: runId })).content[0].text).done, true);
    const synthesis = structured(await client.callTool("next_synthesis", { run_id: runId, min_sources: 1 }));
    assert.equal(synthesis.project, "Test review");
    const saved = structured(await client.callTool("record_synthesis", {
      project: "Test review", entity_id: synthesis.id, input_digest: synthesis.input_digest,
      summary: "A chatbot used for practice.",
      synthesis: "## Overview\n\n" + `Students practised with a chatbot [${header.uid}]. `.repeat(6),
      key_aspects: ["practice"], related_entities: [],
    }));
    assert.ok(fs.statSync(saved.page).isFile());
    const exported = structured(await client.callTool("export_wiki", { project: "Test review" }));
    assert.equal(exported.synthesized_entities, 1);
    const status = structured(await client.callTool("get_run_status", { run_id: runId }));
    assert.equal(status.wiki.complete, 1);
    const articles = structured(await client.callTool("list_articles", { run_id: runId, decision: "include" }));
    assert.equal(articles.items[0].title, RECORD.title);
    assert.equal(structured(await client.callTool("list_runs", { project: "Test review" }))[0].run_id, runId);
    const listedProjects = structured(await client.callTool("list_projects", {}));
    assert.deepEqual(listedProjects.map((p: any) => p.project), ["Second review", "Test review"]);
    const prompts = new Set((await client.listPrompts()).map(prompt => prompt.name));
    assert.deepEqual(prompts, new Set(["plan_search", "screen_run", "build_wiki", "research_question"]));
  });

  test("test_basic_research_through_mcp_tools", async () => {
    const client = connect();
    const step = structured(await client.callTool("research_next", {}));
    assert.deepEqual([step.step, step.ask_researcher], ["parameters", true]);
    structured(await client.callTool("project_settings", { changes: { "research.mode": "basic" } }));
    assert.equal(structured(await client.callTool("research_next", {})).step, "question");
    const checked = structured(await client.callTool("validate_question", { question: QUESTION }));
    patch(c, search.hooks, "spawn", (argv: string[], options: any) => new FakeProcess(argv, options));
    const run = structured(await client.callTool("start_search", { question_id: checked.question_id, wait_seconds: 0 }));
    const runId = run.run_id;
    assert.equal(structured(await client.callTool("research_next", { run_id: runId })).step, "criteria");
    const refused = await client.callTool("set_screening_criteria", { run_id: runId, include: ["chatbot"], exclude: [] });
    assert.equal(refused.isError, true);
    assert.ok(refused.content[0].text.includes("reasons"));
    await client.callTool("set_screening_criteria", {
      run_id: runId, include: ["chatbot"], exclude: [], reasons: { I1: "The question is about chatbots" },
    });
    const batch = structured(await client.callTool("next_screening_batch", { run_id: runId }));
    const uid = batch.items[0].uid;
    await client.callTool("record_screening_decisions", {
      run_id: runId, revision: batch.revision,
      decisions: [{ uid, decision: "include", reason: "Uses a chatbot", evidence: "with a chatbot" }],
    });
    assert.equal(structured(await client.callTool("research_next", { run_id: runId })).step, "report");
    const context = structured(await client.callTool("next_report", { run_id: runId }));
    assert.equal(context.articles[0].uid, uid);
    const saved = structured(await client.callTool("record_report", {
      run_id: runId, answer: `One study used a chatbot for practice [${uid}].`,
      findings: [{ uid, finding: "Practice with a chatbot", quote: "practised shared decision making with a chatbot" }],
    }));
    assert.ok(saved.saved, JSON.stringify(saved));
    assert.ok(fs.statSync(saved.path).isFile());
    const done = structured(await client.callTool("research_next", { run_id: runId }));
    assert.equal(done.step, "done");
    assert.equal(structured(await client.callTool("get_run_status", { run_id: runId })).report.mode, "basic");
    assert.ok(structured(await client.callTool("guide", { topic: "research" })).includes("research_next"));
  });

  test("test_an_empty_question_in_record_evaluation_means_none", async () => {
    // Hermes sends {} for the optional question once the evidence is judged sufficient.
    const current = settings.loadSettings(c.project.root);
    settings.writeSettings(c.project.root, settings.applyChanges(current, { "research.mode": "deep" }));
    const runId = makeRun(c);
    const result = await connect().callTool("record_evaluation", {
      run_id: runId, sufficient: true, assessment: "The included study answers the question.",
      gaps: [], adequate: ["pubmed:123"], question: {},
    });
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(structured(result).sufficient, true);
  });
});

describe("StdioTests", () => {
  test("test_stdio_server_speaks_clean_json_rpc", async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "med-lit-test-"));
    try {
      // Python passed the real HOME; this port keeps every test away from the user's folders.
      const env = { MED_LIT_STATE_DIR: data, MED_LIT_CONFIG_DIR: data, PATH: process.env.PATH!, HOME: data };
      await stdioClient(env, async request => {
        const initialized = await initialize(request);
        assert.ok(initialized.instructions.includes("search -> screening -> (fetch -> wiki)\n-> report"));
        assert.equal(initialized.serverInfo.version, VERSION);
        const listed = await request("tools/list");
        assertCompleteAnnotations(listed.tools);
        assert.equal(listed.tools.length, 43);
        const result = await request("tools/call", { name: "list_projects", arguments: {} });
        assert.equal(result.isError, false);
      });
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  test("test_stages_setting_hides_later_stage_tools", async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "med-lit-test-"));
    let names: Set<string>, prompts: Set<string>;
    try {
      const env = { MED_LIT_STATE_DIR: data, MED_LIT_CONFIG_DIR: data, MED_LIT_STAGES: "fetch", PATH: process.env.PATH!, HOME: data };
      [names, prompts] = await stdioClient(env, async request => {
        await initialize(request);
        const listed = await request("tools/list");
        assertCompleteAnnotations(listed.tools);
        const prompts = (await request("prompts/list")).prompts;
        return [new Set<string>(listed.tools.map((tool: any) => tool.name)), new Set<string>(prompts.map((prompt: any) => prompt.name))];
      });
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
    assert.equal(names.size, 29);
    assert.ok(names.has("create_project"));
    assert.ok(names.has("fetch_articles"));
    assert.ok(!names.has("next_wiki_article"));
    assert.deepEqual(prompts, new Set(["plan_search", "screen_run", "research_question"]));
    assert.ok(names.has("research_next"));
  });

  test("test_stage_names_are_validated_and_include_prerequisites", () => {
    const saved = process.env.MED_LIT_STAGES;
    try {
      process.env.MED_LIT_STAGES = "screening";
      assert.deepEqual(config.enabledStages(), ["search", "screening"]);
      process.env.MED_LIT_STAGES = "search,wikis";
      assert.throws(() => config.enabledStages(), /wikis/);
    } finally {
      if (saved === undefined) delete process.env.MED_LIT_STAGES;
      else process.env.MED_LIT_STAGES = saved;
    }
  });

  test("test_check_reports_configuration", () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "med-lit-test-"));
    try {
      const completed = spawnSync(SERVER[0], [...SERVER.slice(1), "--check"], {
        encoding: "utf8",
        env: { ...process.env, MED_LIT_STATE_DIR: data, MED_LIT_CONFIG_DIR: data, MED_LIT_PROJECTS_DIR: path.join(data, "projects"), HOME: data, USERPROFILE: data, NCBI_EMAIL: "" },
      });
      assert.equal(completed.status, 0, completed.stderr);
      const report = JSON.parse(completed.stdout);
      assert.deepEqual([report.database_schema, report.ncbi_email, report.tools], [2, false, 43]);
      assert.deepEqual(report.projects, []);
      assert.deepEqual(report.stages, ["search", "screening", "fetch", "wiki"]);
      assert.ok(completed.stderr.includes("NCBI_EMAIL"));
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});
