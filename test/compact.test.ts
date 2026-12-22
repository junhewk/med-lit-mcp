import assert from "node:assert/strict";
import { test } from "node:test";
import { compactProfile } from "../src/mcp/compact.ts";
import { makeServer } from "../src/mcp/protocol.ts";
import { REPORT_RULES } from "../src/research.ts";
import { listProjects } from "../src/projects.ts";
import { setCriteria } from "../src/screening.ts";
import * as settings from "../src/settings.ts";
import { definition } from "../src/server.ts";
import surface from "../src/surface/surface.json" with { type: "json" };
import { addText, makeRun, record, useCase } from "./helpers.ts";

const c = useCase();

function client(def = definition()) {
  const profile = compactProfile(def);
  const server = makeServer(def, profile);
  const call = async (name: string, action: string, args?: object, error = false) => {
    const result: any = await server.callTool(name, { action, args });
    assert.equal(result.isError, error, result.content[0].text);
    assert.equal(result.content.length, 1);
    assert.equal(result.structuredContent, undefined);
    return JSON.parse(result.content[0].text);
  };
  return { profile, call };
}

test("compact lists only enabled actions and leaves the default surface and prompts intact", async () => {
  const full = makeServer(definition());
  const list: any = await full.handle({ method: "tools/list", id: 1 });
  assert.equal(JSON.stringify(list.result.tools), JSON.stringify(surface.tools));
  const { profile, call } = client();
  const tools = profile.tools as any[];
  assert.equal(tools.length, 3);
  assert.ok(profile.instructions.length < 1000);
  assert.ok(profile.instructions.length + JSON.stringify(tools).length <= 6700);
  const found = new Set<string>();
  for (const tool of tools) {
    assert.equal(tool.outputSchema, undefined);
    assert.equal(tool.annotations.readOnlyHint, tool.name === "med_lit_read");
    for (const action of tool.inputSchema.properties.action.enum) {
      const spec = surface.tools.find(t => t.name === action)!;
      if (action !== "med_lit_settings") assert.equal(spec.annotations.readOnlyHint, tool.annotations.readOnlyHint);
      assert.equal(tool.name === "med_lit_bot", ["create_bot", "manage_bot"].includes(action));
      const help = await call(tool.name, action, { help: true });
      assert.ok(help.signature.startsWith(action));
      found.add(action);
    }
  }
  assert.deepEqual(found, new Set(surface.tools.map(t => t.name)));
  const prompts: any = await makeServer(definition(), profile).handle({ method: "prompts/list", id: 1 });
  assert.deepEqual(prompts.result.prompts, surface.prompts);
  process.env.MED_LIT_SCOPE = "bot";
  process.env.MED_LIT_STAGES = "search";
  const restricted = client();
  await restricted.call("med_lit_run", "next_wiki_article", { help: true }, true);
  await restricted.call("med_lit_bot", "create_bot", { help: true }, true);
  await restricted.call("med_lit_read", "med_lit_settings", {}, true);
});

test("wrong tool, invalid arguments and missing arguments cannot start work", async () => {
  const { call } = client();
  await call("med_lit_read", "create_project", { name: "wrong" }, true);
  await call("med_lit_read", "med_lit_settings", { action: "open" }, true);
  await call("med_lit_run", "list_projects", {}, true);
  await call("med_lit_run", "create_bot", { confirmed: true }, true);
  await call("med_lit_read", "unknown", {}, true);
  const question = await call("med_lit_run", "validate_question", undefined, true);
  assert.match(question.signature, /framework:PICO\|PCC/);
  assert.equal(question.signature.match(/TermGroup=/g)?.length, 1);
  const error = await call("med_lit_run", "next_screening_batch", { run_id: "bad" }, true);
  assert.match(error.signature, /batch_size/);
  assert.equal((await listProjects()).length, 1);
});

test("compact stops at researcher checkpoints and leaves bot creation in preview", async () => {
  const { call } = client();
  const step = await call("med_lit_run", "research_next", { project: c.project.name, next: true });
  assert.equal(step.ask_researcher, true);
  assert.equal(step.batch, undefined);
  const preview = await call("med_lit_bot", "create_bot", {
    name: "Weekly", from_run: makeRun(c), schedule: "0 9 * * 1",
  });
  assert.equal(preview.ask_researcher, true);
  assert.equal((await listProjects()).length, 1);
});

test("screening retains abstracts, criteria and verbatim checks, and repeats rules on request", async () => {
  const { call } = client();
  const run_id = makeRun(c, Array.from({ length: 20 }, (_, i) => record(i + 1)), { include: false });
  await setCriteria(run_id, ["teaching"], ["animals"]);
  const full: any = await makeServer(definition()).callTool("next_screening_batch", { run_id, batch_size: 20 });
  const batch = await call("med_lit_run", "next_screening_batch", { run_id });
  assert.equal(batch.items.length, 20);
  assert.deepEqual(batch.items.map((x: any) => x.abstract), full.structuredContent.items.map((x: any) => x.abstract));
  const repeat = await call("med_lit_run", "next_screening_batch", { run_id });
  assert.deepEqual(repeat.criteria, batch.criteria);
  assert.equal(repeat.instructions, batch.instructions);
  const rules = await call("med_lit_run", "next_screening_batch", { run_id, rules: true });
  assert.equal(rules.instructions, batch.instructions);
  const decision = { uid: "pubmed:1", decision: "include", reason: "Teaching", evidence: "missing quote" };
  const result = await call("med_lit_run", "record_screening_decisions", { run_id, revision: 1, decisions: [decision] });
  assert.ok(result.downgraded[0].error);
  assert.equal(result.batch, undefined);
});

test("compact keeps the next screening session behind the researcher checkpoint", async () => {
  const { call } = client();
  const run_id = makeRun(c, Array.from({ length: 21 }, (_, i) => record(i + 1)), { include: false });
  await setCriteria(run_id, ["teaching"], ["animals"]);
  const titles = await call("med_lit_read", "next_triage_batch", { run_id });
  assert.ok(titles.scale["3"]);
  const scores = titles.items.map(({ uid }: any) => ({ uid, score: 2 }));
  await call("med_lit_run", "record_triage_scores", { run_id, revision: 1, scores });
  const session = await call("med_lit_run", "next_screening_batch", { run_id });
  const decisions = session.items.map(({ uid }: any) => ({
    uid, decision: "include", evidence: "Medical students", reason: "Training",
  }));
  const saved = await call("med_lit_run", "record_screening_decisions", { run_id, revision: 1, decisions });
  assert.equal(saved.recorded, 20);
  assert.equal(saved.remaining, 1);
  assert.equal(saved.batch, undefined);
  const stop = await call("med_lit_run", "next_screening_batch", { run_id });
  assert.equal(stop.session_complete, true);
});

test("compact report rules depend on the offset and explicit requests, even in a fresh session", async () => {
  const run_id = makeRun(c, [record(1), record(2)]);
  const { call } = client();
  const report = (offset: number, rules?: boolean) =>
    call("med_lit_run", "next_report", { run_id, offset, ...(rules === undefined ? {} : { rules }) });
  const later = await report(1);
  assert.match(later.rules, /not visible.*rules:true before acting/);
  assert.ok(later.rules.length < 120);
  assert.equal(later.articles.length, 1);
  const first = await report(0);
  assert.equal(first.rules, REPORT_RULES);
  assert.equal((await report(0, false)).rules, REPORT_RULES);
  assert.equal((await report(1, true)).rules, REPORT_RULES);
  assert.deepEqual(await report(1), later);
  const full: any = await makeServer(definition()).callTool("next_report", { run_id, offset: 1 });
  assert.equal(full.structuredContent.rules, undefined);
});

test("basic report keeps abstracts and compact full reports can request them beside wiki evidence", async () => {
  const { call } = client();
  const run_id = makeRun(c);
  const uid = "pubmed:123";
  const basic = await call("med_lit_run", "next_report", { run_id });
  assert.ok(basic.articles[0].abstract);
  const current = settings.loadSettings(c.project.root);
  settings.writeSettings(c.project.root, settings.applyChanges(current, { "research.mode": "full" }));
  const content_sha256 = await addText(c, run_id, uid, "Medical students practised teaching.");
  await call("med_lit_run", "record_extraction", {
    run_id, uid, content_sha256, page: 0, next: false, relationships: [],
    entities: [{ name: "Medical students", entity_type: "PERSON", mention: "Medical students",
      role: "population", description: "Students learning to teach" }],
  });
  const full = await call("med_lit_run", "next_report", { run_id });
  assert.ok(full.articles[0].roles.length);
  assert.equal(full.articles[0].abstract, undefined);
  const extra = await call("med_lit_run", "next_report", { run_id, abstracts: true });
  assert.equal(extra.articles[0].abstract, basic.articles[0].abstract);
});

test("compact sends complete pages and verifies each submitted page before advancing", async () => {
  const run_id = makeRun(c);
  const uid = "pubmed:123";
  const content_sha256 = await addText(c, run_id, uid, "Long sentence with data. ".repeat(700));
  const { call } = client();
  const full = makeServer(definition());
  const { pages } = await call("med_lit_run", "next_wiki_article", { run_id });
  assert.equal(pages.length, 2);
  const batch = [];
  for (const entry of pages) {
    const page = entry.page;
    const normal: any = await full.callTool("get_article_page", { run_id, uid, page });
    const article = normal.content[1].text;
    assert.equal(entry.text, article.slice(article.indexOf("\n") + 1, -"\n</article>".length));
    batch.push({ uid, content_sha256, page, entities: [], relationships: [] });
  }
  const result = await call("med_lit_run", "record_extraction", { run_id, batch });
  assert.equal(result.results.length, 2);
  assert.equal(result.batch.done, true);
});

test("a small client budget splits oversized Unicode text losslessly", async () => {
  const run_id = makeRun(c);
  const uid = "pubmed:123";
  await addText(c, run_id, uid, "검토 자료".repeat(1500));
  process.env.MED_LIT_RESPONSE_BYTES = "11000";
  const { call } = client();
  let result = await call("med_lit_run", "get_article_page", { run_id, uid, page: 0 });
  assert.ok(result.cursor);
  let text = result.fragment;
  while (result.cursor) {
    const cursor = result.cursor;
    result = await call("med_lit_run", "get_article_page", { cursor });
    assert.deepEqual(await call("med_lit_run", "get_article_page", { cursor }), result);
    text += result.fragment;
  }
  const full: any = await makeServer(definition()).callTool("get_article_page", { run_id, uid, page: 0 });
  assert.ok(full.content[1].text.includes(JSON.parse(text).text));
});

test("compact preserves unlimited settings and empty array elements", async () => {
  const def = definition();
  const elements = [{}, [], null, "", false, 0, { nested: null }];
  def.toolHandlers = { ...def.toolHandlers, list_projects: async () => elements };
  const { call } = client(def);
  for (const action of ["project_settings", "review_defaults"]) {
    const changes = { "wiki.max_pages": null, "fetch.limit": null };
    const args = action === "project_settings" ? { project: c.project.name, changes } : { changes };
    const values = await call("med_lit_run", action, args);
    assert.equal(values.settings.wiki.max_pages, null);
    assert.equal(values.settings.fetch.limit, null);
  }
  assert.deepEqual(await call("med_lit_read", "list_projects", {}), elements);
});

test("fresh wiki delegates always get their contract and callable MCP tools", async () => {
  const run_id = makeRun(c);
  await addText(c, run_id, "pubmed:123", "Medical students practised teaching.");
  const { call, profile } = client();
  assert.match(profile.instructions, /NAME.*action:NAME,args/);
  const plan = await call("med_lit_run", "wiki_tasks", { run_id });
  const repeat = await call("med_lit_run", "wiki_tasks", { run_id });
  assert.ok(plan.contract.length > 100);
  assert.equal(repeat.contract, plan.contract);
  assert.ok(repeat.actions.includes("record_extraction"));
  assert.ok(repeat.tools.includes("med_lit_run"));
  for (const name of repeat.tools) assert.ok((profile.tools as any[]).some(tool => tool.name === name));
});

for (const failure of ["throw", "reject", "next_error", "oversize"]) {
  test("extraction batch identifies saved pages on " + failure, async () => {
    const def = definition();
    const pages: number[] = [];
    let reads = 0;
    def.toolHandlers = {
      ...def.toolHandlers,
      record_extraction: async ({ uid, page }) => {
        pages.push(page);
        if (page === 1 && failure === "throw") throw new Error("page failed");
        const rejected = page === 1 && failure === "reject" ? [{ error: "quote" }] : [];
        return { uid, page, rejected, accepted: [], relationships_recorded: 0, possible_duplicates: [],
          pages_remaining: [], article_wiki_status: "pending" };
      },
      next_wiki_article: async () => {
        reads++;
        if (failure === "next_error") throw new Error("read failed");
        return { text: "x".repeat(60000) };
      },
    };
    const { call } = client(def);
    const run_id = "a".repeat(32);
    const batch = [0, 1, 2].map(page => ({
      uid: "pubmed:123", page, content_sha256: "a".repeat(64), entities: [], relationships: [],
    }));
    const result = await call("med_lit_run", "record_extraction", { run_id, batch });
    assert.match(result.recovery, /Do not resend/);
    assert.equal(result.cursor, undefined);
    assert.equal(result.batch, undefined);
    if (failure === "reject" || failure === "throw") {
      assert.deepEqual(pages, [0, 1]);
      assert.equal(reads, 0);
      assert.equal(result.stopped_at_index, 1);
      assert.deepEqual(result.saved_indices, failure === "reject" ? [0, 1] : [0]);
      if (failure === "reject") assert.equal(result.results[1].rejected[0].error, "quote");
    } else {
      assert.equal(reads, 1);
      assert.equal(result.results.length, 3);
      assert.match(result.recovery, /All submitted items/);
      assert.deepEqual(result.next_action, { action: "next_wiki_article", args: { run_id } });
      assert.equal(result.next_error, failure === "next_error" ? "read failed" : undefined);
    }
  });
}

test("the run tool describes each background service action as it really is", () => {
  const runOf = (serviceAction: "turn_on" | "turn_off") =>
    compactProfile(definition(), serviceAction).tools.find((tool: any) => tool.name === "med_lit_run") as any;
  // Only turn_off asks for native confirmation; turn_on installs without one.
  const on = runOf("turn_on").description as string;
  assert.match(on, /args\.action="turn_on" installs the background service on this computer/);
  assert.doesNotMatch(on, /native confirmation/);
  const off = runOf("turn_off").description as string;
  assert.match(off, /args\.action="turn_off" asks for native confirmation/);
  assert.doesNotMatch(off, /installs the background service/);
});
