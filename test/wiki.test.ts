/** tests/test_wiki.py, plus comparisons with Python (port_* tests). */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, test } from "node:test";
import { dumps, loads } from "../src/compat/json.ts";
import { ValueError, isOSError, pyLen } from "../src/compat/py.ts";
import { encodedSize, responseBytes } from "../src/limits.ts";
import { ENTITY_TYPES, MENTION_ROLES } from "../src/ontology.ts";
import { runDir } from "../src/projects.ts";
import { summary } from "../src/runs.ts";
import * as settings from "../src/settings.ts";
import { MIGRATIONS, RUN_FILE, database, readJson } from "../src/store.ts";
import * as wiki from "../src/wiki.ts";
import * as wikiExport from "../src/wiki_export.ts";
import { addText, makeRun, patch, record, useCase } from "./helpers.ts";
import { type PyCase, pyCall, repo } from "./oracle.ts";
import { levelled, sinceWorkPlan, withoutFullText } from "./since-python.ts";

// useCase clears MED_LIT_* variables before each test, the oracle's too: keep it for pyCall.
const ORACLE_PYTHON = process.env.MED_LIT_ORACLE_PYTHON;
const c = useCase();

function py(cases: PyCase[]) {
  if (ORACLE_PYTHON) process.env.MED_LIT_ORACLE_PYTHON = ORACLE_PYTHON;
  try {
    return pyCall(cases);
  } finally {
    delete process.env.MED_LIT_ORACLE_PYTHON;
  }
}

const TEXT_A = (
  "Large language models (LLMs) supported shared decision-making (SDM) in oncology clinics. "
  + "Clinicians reviewed the LLM output with patients.\n\n"
  + "The chatbot improved patient understanding of treatment options."
);
const TEXT_B = (
  "In cardiology, LLMs drafted decision aids. The large language models were checked by "
  + "clinicians before shared decision-making conversations."
);
const TEXT_C = (
  "A randomized trial compared large language models with standardized patients for history-taking "
  + "practice. The large language models gave immediate feedback.\n\n"
  + "Oncology clinics hosted the sessions."
);

type Dict = Record<string, any>;

function entity(name: string, mention: string, kind = "TECHNOLOGY", extra: Dict = {}): Dict {
  return { name, entity_type: kind, description: `${name} in this study.`, mention, ...extra };
}

function relation(source: string, target: string, evidence: string): Dict {
  return { source, target, relationship: "supports", detail: "", evidence };
}

/** assertRaisesRegex(ValueError, pattern) for a call that may be async. */
async function raisesValue(body: () => unknown, pattern: RegExp): Promise<void> {
  await assert.rejects(async () => { await body(); }, (error: unknown) => {
    assert.ok(error instanceof ValueError, `expected ValueError, got ${String(error)}`);
    assert.match(error.message, pattern);
    return true;
  });
}

const scalar = (sql: string, params: unknown[] = []): any => database(c.project.db, conn => conn.execute(sql, params as any).scalar());

/** root.rglob("*.md") */
function markdownFiles(root: string): string[] {
  return (fs.readdirSync(root, { recursive: true }) as string[]).filter(name => name.endsWith(".md")).map(name => path.join(root, name));
}

const entityNames = (): string[] => fs.readdirSync(path.join(c.project.root, "entities")).filter(name => name.endsWith(".md")).sort();

describe("WikiTests", () => {
  let runId: string;
  let sha: Record<string, string>;

  beforeEach(async () => {
    runId = makeRun(c, [record(1, { title: "Oncology SDM" }), record(2, { title: "Cardiology aids" })]);
    sha = {
      "pubmed:1": await addText(c, runId, "pubmed:1", TEXT_A),
      "pubmed:2": await addText(c, runId, "pubmed:2", TEXT_B, "abstract_only"),
    };
  });

  const extract = (uid: string, entities: Dict[], relationships: Dict[] | null = null, page = 0) =>
    wiki.recordExtraction(runId, uid, sha[uid], page, entities, relationships ?? []);

  const counts = (): number[] => database(c.project.db, conn =>
    ["kg_entities", "kg_mentions", "kg_relationship_evidence"].map(table => conn.execute(`SELECT COUNT(*) FROM ${table}`).scalar()));

  test("test_paging_covers_long_text_deterministically", () => {
    const paragraphs = Array.from({ length: 60 }, (_, n) => `Paragraph ${n} ` + "word ".repeat(180));
    const text = paragraphs.join("\n\n") + "\n\nFinal sentence here.";
    const pages = wiki.paginate("Title", text);
    assert.ok(pages.length > 3);
    assert.ok(pages.every(page => pyLen(page) <= wiki.PAGE_CHARS));
    assert.ok(pages[pages.length - 1].includes("Final sentence here."));
    assert.deepEqual(pages, wiki.paginate("Title", text));
    const hard = wiki.paginate("T", "x".repeat(30_000));
    assert.equal(hard.reduce((sum, page) => sum + page.split("x").length - 1, 0), 30_000);
    assert.ok(hard.every(page => pyLen(page) <= wiki.PAGE_CHARS));
  });

  test("test_next_article_serves_pages_with_vocabulary", async () => {
    const first = await wiki.nextArticle(runId);
    const header = first.header;
    assert.deepEqual([header.uid, header.page, header.page_count], ["pubmed:1", 0, 1]);
    assert.ok(first.text.includes("Large language models (LLMs)"));
    assert.equal(header.research_question, "How are LLMs used in shared decision making?");
    await extract("pubmed:1", [entity("large language model", "Large language models")]);
    const second = await wiki.nextArticle(runId);
    assert.equal(second.header.uid, "pubmed:2");
    assert.ok(second.header.notice.includes("abstract"));
    assert.equal(second.header.known_entities[0].name, "large language model");
  });

  test("test_wiki_tasks_walk_extract_duplicates_synthesize_export", async () => {
    let plan = wiki.workPlan(runId);
    assert.deepEqual([plan.step, plan.tasks.length], ["extract", 2]);
    assert.ok(plan.tasks[0].includes("uid='pubmed:1'"));
    await extract("pubmed:1", [entity("decision aid", "treatment options", "CONCEPT"), entity("chatbot", "The chatbot")]);
    await extract("pubmed:2", [entity("patient decision aid", "decision aids", "CONCEPT"), entity("chatbot", "cardiology")]);
    assert.equal(wiki.workPlan(runId).step, "duplicates");
    const pair = wiki.listDuplicateCandidates(c.project, runId).pairs[0];
    wiki.resolveDuplicates(c.project, [{ entity_id: pair.entity.id, candidate_id: pair.candidate.id, action: "distinct" }]);
    plan = wiki.workPlan(runId);
    assert.deepEqual([plan.step, plan.tasks.length], ["synthesize", 1]);
    const context = await wiki.nextSynthesis(c.project, runId);
    const body = "## Overview\n\n" + "Chatbots helped [pubmed:1] and [pubmed:2]. ".repeat(6);
    await wiki.recordSynthesis(c.project, context.id, context.input_digest, "Chatbots.", body, ["support"], []);
    assert.equal(wiki.workPlan(runId).step, "export");
  });

  test("full_text_only_takes_abstract_evidence_out_of_the_wiki_and_back", async () => {
    const change = (changes: Record<string, unknown>) =>
      settings.writeSettings(c.project.root, settings.applyChanges(settings.loadSettings(c.project.root), changes));
    const manifest = () => readJson(path.join(runDir(runId), RUN_FILE));
    const sources = () => fs.readdirSync(path.join(c.project.root, "sources")).filter(name => name.endsWith(".md"));
    change({ "wiki.min_sources": 1 });
    await extract("pubmed:1", [entity("chatbot", "The chatbot")]);
    await extract("pubmed:2", [entity("chatbot", "cardiology")]);
    const first = await wiki.nextSynthesis(c.project, runId);
    const body = "## Overview\n\n" + "Chatbots helped [pubmed:1] and [pubmed:2]. ".repeat(6);
    await wiki.recordSynthesis(c.project, first.id, first.input_digest, "Chatbots.", body, ["support"], []);
    await wikiExport.exportWiki(c.project);
    assert.equal(sources().length, 2);

    // On: the abstract's mentions leave the graph, and the page that cited it is due for an update.
    change({ "wiki.full_text_only": true });
    let plan = wiki.workPlan(runId);
    assert.equal(scalar("SELECT COUNT(*) FROM kg_mentions WHERE article_uid='pubmed:2'"), 0);
    assert.equal(scalar("SELECT COUNT(*) FROM kg_extraction_pages WHERE article_uid='pubmed:2'"), 0);
    assert.equal(plan.step, "synthesize");
    const update = await wiki.nextSynthesis(c.project, runId);
    assert.deepEqual([update.mode, update.removed_sources, update.sources.map((s: Dict) => s.uid)], ["update", ["pubmed:2"], ["pubmed:1"]]);
    await wiki.recordSynthesis(c.project, update.id, update.input_digest, "Chatbots.", "## Overview\n\n" + "Chatbots helped [pubmed:1]. ".repeat(8), ["support"], []);
    plan = wiki.workPlan(runId);
    assert.equal(plan.step, "export");
    assert.ok(plan.next.includes("1 included article(s) with only an abstract are left out of it (wiki.full_text_only)"), plan.next);
    await raisesValue(() => wiki.nextArticle(runId, null, "pubmed:2"), /only an abstract.*wiki\.full_text_only/);
    const exported = await wikiExport.exportWiki(c.project);
    assert.equal(exported.source_pages, 1);
    assert.deepEqual(sources().length, 1);
    assert.ok(fs.readFileSync(path.join(c.project.root, "index.md"), "utf8").includes("Built from articles read in full only: 1 stored article(s) with only an abstract are left out."));
    const graph = JSON.parse(fs.readFileSync(exported.graph, "utf8"));
    assert.deepEqual(graph.articles.map((a: Dict) => a.uid), ["pubmed:1"]);
    assert.equal(manifest().articles["pubmed:2"].wiki, "skipped");
    assert.equal(summary(manifest()).wiki.skipped, 1);

    // Off again: the abstract is extracted afresh.
    change({ "wiki.full_text_only": false });
    plan = wiki.workPlan(runId);
    assert.equal(plan.step, "extract");
    assert.ok(plan.tasks[0].includes("article pubmed:2"));
    await wikiExport.exportWiki(c.project);
    assert.equal(manifest().articles["pubmed:2"].wiki, "pending");
    assert.ok(!("skipped" in summary(manifest()).wiki));
  });

  test("test_next_article_can_be_scoped_to_one_article", async () => {
    const scoped = await wiki.nextArticle(runId, null, "pubmed:2");
    assert.equal(scoped.header.uid, "pubmed:2");
    await extract("pubmed:2", []);
    assert.equal((await wiki.nextArticle(runId, null, "pubmed:2")).uid, "pubmed:2");
    assert.equal((await wiki.nextArticle(runId, null, "pubmed:2")).done, true);
    assert.equal((await wiki.nextArticle(runId)).header.uid, "pubmed:1");
    await raisesValue(() => wiki.nextArticle(runId, null, "pubmed:9"), /not a fetched/);
  });

  test("test_extraction_validates_and_resolves_acronyms", async () => {
    const result = await extract(
      "pubmed:1",
      [
        entity("large language model (LLM)", "Large language models (LLMs)"),
        entity("shared decision-making", "shared decision-making (SDM)", "CONCEPT"),
        entity("Clinician", "clinicians", "PERSON"),
        entity("GPT-5", "GPT-5 was used"),
        entity("PMC12345", "oncology clinics", "CONCEPT"),
      ],
      [
        relation("LLM", "Shared Decision-Making", "supported shared decision-making"),
        relation("large language model", "GPT-5", "supported"),
        relation("LLM", "SDM", "not in the text"),
      ],
    );
    assert.deepEqual(result.accepted.map((item: Dict) => item.action), ["created", "created", "created"]);
    const reasons: Dict = {};
    for (const item of result.rejected) reasons[item.name] = item.reason;
    assert.ok(reasons["GPT-5"].includes("verbatim"));
    assert.ok(reasons.PMC12345.includes("metadata"));
    assert.ok(reasons.supports.includes("accepted entities"));
    assert.equal(result.relationships_recorded, 1);
    assert.equal(result.article_wiki_status, "kg_complete");
    const second = await extract(
      "pubmed:2",
      [entity("LLMs", "LLMs drafted"), entity("SDM", "shared decision-making", "CONCEPT")],
    );
    assert.deepEqual(second.accepted.map((item: Dict) => item.action), ["alias", "alias"]);
    assert.equal(second.accepted[0].canonical_name, "large language model");
    const found = wiki.findEntities(c.project, "LLM");
    assert.equal(found[0].name, "large language model");
    assert.equal(found[0].source_count, 2);
  });

  test("test_rerecording_preserves_graph_counts_and_text_changes_reset", async () => {
    const payload = [entity("large language model", "Large language models"), entity("chatbot", "The chatbot")];
    const rels = [relation("chatbot", "large language model", "The chatbot improved")];
    await extract("pubmed:1", payload, rels);
    const before = counts();
    await extract("pubmed:1", payload, rels);
    assert.deepEqual(counts(), before);
    sha["pubmed:1"] = await addText(c, runId, "pubmed:1", TEXT_A + "\n\nAn added paragraph.");
    await raisesValue(() => wiki.recordExtraction(runId, "pubmed:1", "stale", 0, payload, []), /changed/);
    const page = await wiki.nextArticle(runId);
    assert.deepEqual(page.header.pages_recorded, []);
    assert.deepEqual(counts().slice(1), [0, 0]);
  });

  test("test_duplicates_are_queued_merged_or_kept_distinct", async () => {
    await extract("pubmed:1", [entity("decision aid", "treatment options", "CONCEPT"), entity("chatbot", "The chatbot")]);
    const result = await extract(
      "pubmed:2",
      [entity("patient decision aid", "decision aids", "CONCEPT"), entity("chat bot", "cardiology", "TECHNOLOGY")],
    );
    const names: Dict = {};
    for (const item of result.possible_duplicates) names[item.name] = item.candidates.map((candidate: Dict) => candidate.name);
    assert.deepEqual(names, { "patient decision aid": ["decision aid"], "chat bot": ["chatbot"] });
    const pairs = wiki.listDuplicateCandidates(c.project, runId).pairs;
    assert.equal(pairs.length, 2);
    const byName: Dict = {};
    for (const pair of pairs) byName[pair.entity.name] = pair;
    const merge = byName["chat bot"];
    const distinct = byName["patient decision aid"];
    const outcome = wiki.resolveDuplicates(
      c.project,
      [
        { entity_id: merge.entity.id, candidate_id: merge.candidate.id, action: "merge", keep: "candidate", reason: "spelling" },
        { entity_id: distinct.entity.id, candidate_id: distinct.candidate.id, action: "distinct", reason: "different" },
      ],
    );
    assert.equal(outcome.pending_duplicates, 0);
    const chatbot = wiki.findEntities(c.project, "chat bot")[0];
    assert.deepEqual([chatbot.name, chatbot.source_count], ["chatbot", 2]);
    // A distinct pair is not proposed again when the page is re-recorded.
    const again = await extract("pubmed:2", [entity("patient decision aid", "decision aids", "CONCEPT")]);
    assert.deepEqual(again.possible_duplicates, []);
  });

  test("test_merge_rewires_relationships_and_renames", async () => {
    await extract(
      "pubmed:1",
      [entity("chatbot", "The chatbot"), entity("patient understanding", "patient understanding", "CONCEPT")],
      [relation("chatbot", "patient understanding", "The chatbot improved patient understanding")],
    );
    await extract(
      "pubmed:2",
      [entity("conversational agent", "LLMs drafted"), entity("clinician review", "checked by clinicians", "METHOD")],
      [relation("conversational agent", "clinician review", "checked by clinicians")],
    );
    const keep = wiki.findEntities(c.project, "chatbot")[0].id;
    const other = wiki.findEntities(c.project, "conversational agent")[0].id;
    const merged = wiki.mergeEntities(c.project, keep, [other], { canonicalName: "Chatbot", reason: "same system" });
    assert.ok(merged.aliases.includes("conversational agent"));
    assert.deepEqual([merged.name, merged.source_count], ["Chatbot", 2]);
    const sources = database(c.project.db, conn =>
      new Set(conn.execute("SELECT source_entity_id FROM kg_relationships").fetchall().map(r => r.source_entity_id)));
    assert.deepEqual(sources, new Set([keep]));
    const otherId = wiki.findEntities(c.project, "patient understanding")[0].id;
    await raisesValue(
      () => wiki.mergeEntities(c.project, keep, [], { canonicalName: "patient understanding", reason: "rename" }),
      /already names entity/,
    );
    assert.notEqual(otherId, keep);
  });

  test("test_synthesis_requires_fresh_digest_and_valid_citations_then_exports", async () => {
    const wikiRoot = c.project.root;
    await extract("pubmed:1", [entity("large language model", "Large language models"), entity("chatbot", "The chatbot")]);
    await extract("pubmed:2", [entity("large language model", "large language models")]);
    assert.equal((await wiki.nextArticle(runId)).done, true);
    const context = await wiki.nextSynthesis(c.project, runId);
    assert.deepEqual([context.name, context.remaining], ["large language model", 1]);
    assert.deepEqual(new Set(context.sources.map((s: Dict) => s.uid)), new Set(["pubmed:1", "pubmed:2"]));
    const body = "## Overview\n\n" + "LLMs supported decisions [pubmed:1] and drafted aids [pubmed:2]. ".repeat(4);
    const save = (digest: string, synthesis: string) =>
      wiki.recordSynthesis(c.project, context.id, digest, "LLMs in SDM.", synthesis, ["decision support"], [{ name: "chatbot" }]);
    await raisesValue(() => save("stale", body), /changed/);
    await raisesValue(() => save(context.input_digest, "no citations ".repeat(30)), /Cite at least one/);
    await raisesValue(() => save(context.input_digest, body + "[pubmed:9]"), /pubmed:9/);
    const saved = await save(context.input_digest, body + " See [[chatbot]] and [[unknown thing]].");
    assert.equal(saved.version, 1);
    assert.ok(saved.warnings[0].includes("unknown thing"));
    const page = fs.readFileSync(saved.page, "utf8");
    assert.ok(page.startsWith("---\ngenerator: med-lit-mcp\n"));
    assert.equal(saved.page, path.join(c.project.root, "entities", "large language model.md"));
    assert.ok(page.includes("[pubmed:1](../sources/Researcher%202026%20-%20Oncology%20SDM.md)"));
    assert.ok(page.includes("[chatbot](../entities/chatbot.md)"));
    assert.ok(page.includes("(abstract only)"));
    assert.equal((await wiki.nextSynthesis(c.project, runId)).done, true);
    const status = readJson(path.join(runDir(runId), RUN_FILE)).articles;
    assert.deepEqual(new Set(Object.values<Dict>(status).map(item => item.wiki)), new Set(["complete"]));
    assert.ok(fs.readFileSync(path.join(wikiRoot, "log.md"), "utf8").includes("Oncology SDM"));
    // New evidence marks the synthesis stale and queues it again.
    await extract("pubmed:1", [entity("large language model", "LLM output")]);
    assert.equal((await wiki.nextSynthesis(c.project, runId)).name, "large language model");
  });

  test("test_roles_and_relationships_reach_the_exported_pages", async () => {
    await extract(
      "pubmed:1",
      [
        entity("large language model", "Large language models", "TECHNOLOGY", { role: "intervention" }),
        entity("shared decision-making", "shared decision-making (SDM)", "CONCEPT", { role: "outcome" }),
        entity("chatbot", "The chatbot"),
      ],
      [relation("large language model", "shared decision-making", "supported shared decision-making")],
    );
    const context = await wiki.nextSynthesis(c.project, runId, 1);
    assert.deepEqual(context.sources[0].roles, ["intervention"]);
    assert.equal(context.mentions[0].role, "intervention");
    await wikiExport.exportWiki(c.project);
    const root = c.project.root;
    const page = fs.readFileSync(path.join(root, "entities", "large language model.md"), "utf8");
    assert.ok(page.includes('sgb_type: "TOOL"'));
    assert.ok(page.includes('ontology: "med-lit/1"'));
    assert.ok(page.includes("## Relationships"));
    assert.ok(page.includes(
      "- supports [shared decision-making](../entities/shared%20decision-making.md) — “supported shared decision-making”",
    ));
    assert.ok(page.includes("(as intervention)"));
    const target = fs.readFileSync(path.join(root, "entities", "shared decision-making.md"), "utf8");
    assert.ok(target.includes('aliases: ["SDM"]'));
    assert.match(target, /- \[large language model\]\(.*\) supports this/);
    const source = fs.readFileSync(path.join(root, "sources", "Researcher 2026 - Oncology SDM.md"), "utf8");
    assert.ok(source.includes("- TECHNOLOGY - intervention"));
  });

  test("test_duplicates_are_proposed_across_types_with_the_same_parent", async () => {
    await extract("pubmed:1", [entity("patient understanding", "patient understanding", "CONCEPT")]);
    const result = await extract("pubmed:2", [entity("patient understandings scale", "decision aids", "CONDITION")]);
    assert.equal(result.possible_duplicates[0].candidates[0].name, "patient understanding");
    const other = await extract("pubmed:2", [entity("patient understanding survey", "decision aids", "METHOD")]);
    assert.deepEqual(other.possible_duplicates, []); // METHOD and CONCEPT have different parents
  });

  test("test_export_writes_pages_and_removes_only_generated_files", async () => {
    await extract("pubmed:1", [entity("chatbot", "The chatbot")]);
    const root = c.project.root;
    fs.mkdirSync(path.join(root, "entities"), { recursive: false });
    fs.writeFileSync(path.join(root, "entities", "my-notes.md"), "# mine");
    fs.writeFileSync(path.join(root, "entities", "old page.md"), "---\ngenerator: med-lit-mcp\n---\n# old");
    fs.writeFileSync(path.join(root, "index.md"), "# My own index");
    const result = await wikiExport.exportWiki(c.project);
    assert.deepEqual([result.entity_pages, result.source_pages, result.removed_files], [1, 2, 1]);
    assert.ok(fs.existsSync(path.join(root, "entities", "my-notes.md")));
    assert.equal(fs.readFileSync(path.join(root, "index.md"), "utf8"), "# My own index");
    assert.deepEqual(result.not_overwritten, ["index.md"]);
    const source = fs.readFileSync(path.join(root, "sources", "Researcher 2026 - Cardiology aids.md"), "utf8");
    assert.ok(source.includes("Only the abstract was available"));
    assert.ok(fs.readFileSync(path.join(root, "entities", "chatbot.md"), "utf8").includes("No synthesis yet"));
    assert.ok(!markdownFiles(root).some(file => path.basename(path.dirname(file)) === ".med-lit"));
    // Orphaned entities disappear once their only page is re-recorded without them.
    await extract("pubmed:1", []);
    assert.equal((await wikiExport.exportWiki(c.project)).removed_orphan_entities, 1);
    assert.ok(!fs.existsSync(path.join(root, "entities", "chatbot.md")));
  });

  test("test_page_names_are_readable_unique_and_follow_renames", async () => {
    await extract("pubmed:1", [entity("C#", "The chatbot"), entity("C", "patient understanding", "CONCEPT")]);
    await wikiExport.exportWiki(c.project);
    assert.deepEqual(entityNames(), ["C (concept).md", "C.md"]); // "#" is not allowed in file names
    const keep = wiki.findEntities(c.project, "C#")[0].id;
    wiki.mergeEntities(c.project, keep, [], { canonicalName: "C sharp", reason: "rename" });
    await wikiExport.exportWiki(c.project);
    assert.deepEqual(entityNames(), ["C (concept).md", "C sharp.md"]);
  });

  const graph = (): Dict => readJson(path.join(c.project.work, wikiExport.GRAPH_FILE));

  function assertPagesExist(value: Dict): void {
    for (const row of [...value.entities, ...value.articles]) {
      assert.notEqual(row.page, null, JSON.stringify(row));
      assert.ok(fs.statSync(path.join(c.project.root, row.page), { throwIfNoEntry: false })?.isFile(), row.page);
    }
  }

  async function buildGraph(): Promise<void> {
    await extract(
      "pubmed:1",
      [
        entity("large language model", "Large language models (LLMs)", "TECHNOLOGY", { role: "intervention" }),
        entity("shared decision-making", "shared decision-making (SDM)", "CONCEPT", { role: "outcome" }),
        entity("chatbot", "The chatbot"),
      ],
      [relation("large language model", "shared decision-making", "supported shared decision-making")],
    );
    await extract(
      "pubmed:2",
      [entity("large language model", "LLMs drafted"), entity("clinician review", "checked by clinicians", "METHOD")],
      [relation("large language model", "clinician review", "checked by clinicians")],
    );
  }

  test("test_graph_export_matches_the_database_and_pages", async () => {
    await buildGraph();
    const result = await wikiExport.exportWiki(c.project);
    assert.equal(result.graph_written, true);
    const value = graph();
    assert.deepEqual([value.format, value.project.id], ["med-lit-sgb/1", c.project.id]);
    assert.equal(value.bot_update, null);
    assertPagesExist(value);
    const mentions = scalar("SELECT COUNT(*) FROM (SELECT DISTINCT article_uid, entity_id, role FROM kg_mentions)");
    const relationships = scalar("SELECT COUNT(*) FROM kg_relationships");
    const evidence = scalar("SELECT COUNT(*) FROM kg_relationship_evidence");
    const entities = scalar("SELECT COUNT(*) FROM kg_entities");
    assert.equal(value.mentions.length, mentions);
    assert.equal(value.relationships.length, relationships);
    assert.equal(value.relationships.reduce((sum: number, r: Dict) => sum + r.evidence.length, 0), evidence);
    assert.deepEqual([value.entities.length, value.articles.length], [entities, 2]);
    const llm = value.entities.find((e: Dict) => e.name === "large language model");
    assert.deepEqual([llm.type, llm.sgb_type, llm.page], ["TECHNOLOGY", "TOOL", "entities/large language model.md"]);
    assert.ok(llm.aliases.some((a: Dict) => a.alias === "LLM" && a.source === "acronym" && Object.keys(a).length === 2));
    assert.ok(!llm.aliases.map((a: Dict) => a.alias).includes("large language model"));
    assert.ok(value.mentions.some((m: Dict) => m.article === "pubmed:1" && m.entity === llm.id && m.role === "intervention"));
    assert.deepEqual(value.relationships[0].evidence, [{ article: "pubmed:1", quote: "supported shared decision-making" }]);
    assert.deepEqual(
      new Set(value.articles.flatMap((a: Dict) => Object.keys(a))),
      new Set(["uid", "title", "doi", "published", "content_type", "page"]),
    );
  });

  test("test_graph_export_is_unchanged_without_data_changes", async () => {
    await buildGraph();
    await wikiExport.exportWiki(c.project);
    const file = path.join(c.project.work, wikiExport.GRAPH_FILE);
    const before = fs.readFileSync(file);
    assert.equal((await wikiExport.exportWiki(c.project)).graph_written, false);
    assert.deepEqual(fs.readFileSync(file), before);
  });

  test("test_an_interrupted_graph_export_keeps_the_previous_file", async () => {
    await buildGraph();
    await wikiExport.exportWiki(c.project);
    const file = path.join(c.project.work, wikiExport.GRAPH_FILE);
    const before = fs.readFileSync(file);
    const keep = wiki.findEntities(c.project, "chatbot")[0].id;
    wiki.mergeEntities(c.project, keep, [], { canonicalName: "Chat assistant", reason: "rename" });
    // Python patches store's os.replace; store.ts renames with fs.renameSync.
    patch(c, fs, "renameSync", () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); });
    await assert.rejects(() => wikiExport.exportWiki(c.project), (error: unknown) => isOSError(error));
    assert.deepEqual(fs.readFileSync(file), before);
    assertPagesExist(loads(before.toString("utf8")));
    assert.deepEqual(fs.readdirSync(c.project.work).filter(name => name.startsWith(`.${wikiExport.GRAPH_FILE}.`)), []);
  });

  test("test_graph_export_shows_merges", async () => {
    await buildGraph();
    const keep = wiki.findEntities(c.project, "large language model")[0].id;
    const other = wiki.findEntities(c.project, "chatbot")[0].id;
    wiki.mergeEntities(c.project, keep, [other], { reason: "same system" });
    await wikiExport.exportWiki(c.project);
    const value = graph();
    const ids = value.entities.map((e: Dict) => e.id);
    assert.ok(ids.includes(keep));
    assert.ok(!ids.includes(other));
    assert.deepEqual(value.merges.map((m: Dict) => [m.kept, m.merged, m.name]), [[keep, other, "chatbot"]]);
    assertPagesExist(value);
  });

  test("test_a_withdrawn_article_leaves_the_graph_export", async () => {
    await buildGraph();
    database(c.project.db, conn => wiki.withdrawArticle(conn, "pubmed:2", 2));
    await wikiExport.exportWiki(c.project);
    const text = fs.readFileSync(path.join(c.project.work, wikiExport.GRAPH_FILE), "utf8");
    assert.ok(!text.includes("pubmed:2"));
    const value = loads(text);
    assert.deepEqual(value.articles.map((a: Dict) => a.uid), ["pubmed:1"]);
    assert.ok(!value.entities.map((e: Dict) => e.name).includes("clinician review"));
    assertPagesExist(value);
  });

  test("test_a_synthesis_writes_the_graph_export_with_every_page", async () => {
    await buildGraph();
    const context = await wiki.nextSynthesis(c.project, runId);
    assert.equal(context.name, "large language model");
    const body = "## Overview\n\n" + "LLMs supported decisions [pubmed:1] and drafted aids [pubmed:2]. ".repeat(4);
    await wiki.recordSynthesis(c.project, context.id, context.input_digest, "LLMs.", body, ["aid"]);
    const value = graph();
    assert.equal(value.entities.length, 4); // entities without a synthesis get their pages too
    assertPagesExist(value);
    assert.ok(fs.statSync(path.join(c.project.root, "entities", "chatbot.md")).isFile());
  });
});

describe("PageUpdateTests", () => {
  let runId: string;
  let sha: Record<string, string>;

  beforeEach(async () => {
    runId = makeRun(c, [record(1, { title: "Oncology SDM" }), record(2, { title: "Cardiology aids" }), record(3, { title: "Trial" })]);
    sha = {};
    for (const [uid, text] of [["pubmed:1", TEXT_A], ["pubmed:2", TEXT_B], ["pubmed:3", TEXT_C]]) sha[uid] = await addText(c, runId, uid, text);
  });

  const extract = (uid: string, entities: Dict[]) => wiki.recordExtraction(runId, uid, sha[uid], 0, entities, []);

  async function writeFirstPage(): Promise<Dict> {
    await extract("pubmed:1", [entity("large language model", "Large language models", "TECHNOLOGY", { role: "intervention" })]);
    await extract("pubmed:2", [entity("large language model", "LLMs drafted", "TECHNOLOGY", { role: "intervention" })]);
    const context = await wiki.nextSynthesis(c.project, runId);
    assert.deepEqual([context.mode, context.mentions.length], ["new", 2]);
    const body = (
      "## Overview\n\nLLMs supported decisions [pubmed:1] and drafted aids [pubmed:2].\n\n"
      + "## Recurring Themes\n\nClinicians checked the output [pubmed:2].\n"
    );
    return wiki.recordSynthesis(c.project, context.id, context.input_digest, "LLMs.", body, ["support"], []);
  }

  const staleAndVersion = (entityId?: number): number[] => database(c.project.db, conn => {
    const row = entityId === undefined
      ? conn.execute("SELECT stale, version FROM kg_syntheses").fetchone()!
      : conn.execute("SELECT stale, version FROM kg_syntheses WHERE entity_id=?", [entityId]).fetchone()!;
    return [row.stale, row.version];
  });

  test("test_rerecording_a_page_reopens_its_synthesis", async () => {
    const saved = await writeFirstPage();
    assert.deepEqual(staleAndVersion(saved.entity_id), [0, 1]);

    await extract("pubmed:1", [entity("large language model", "Large language models", "TECHNOLOGY", { role: "intervention" })]);

    assert.deepEqual(staleAndVersion(saved.entity_id), [1, 1]);
    const context = await wiki.nextSynthesis(c.project, runId);
    assert.equal(context.mode, "update");
    assert.deepEqual(context.mentions.map((mention: Dict) => mention.uid), ["pubmed:1"]);
  });

  test("test_new_evidence_updates_only_the_changed_sections", async () => {
    await writeFirstPage();
    await extract("pubmed:3", [entity("large language model", "large language models gave immediate feedback", "TECHNOLOGY", { role: "intervention" })]);
    const context = await wiki.nextSynthesis(c.project, runId);
    assert.equal(context.mode, "update");
    assert.deepEqual(context.mentions.map((m: Dict) => m.uid), ["pubmed:3"]); // only the new evidence
    assert.deepEqual(
      Object.fromEntries(context.sources.map((s: Dict) => [s.uid, s.new])),
      { "pubmed:1": false, "pubmed:2": false, "pubmed:3": true },
    );
    assert.ok(context.current_synthesis.includes("Clinicians checked the output"));
    assert.deepEqual(context.current_sections, ["Overview", "Recurring Themes"]);
    assert.ok(context.instructions.includes("Update it; do not rewrite it"));
    await raisesValue(() => wiki.recordSynthesis(c.project, context.id, context.input_digest), /changed sections/);
    const saved = await wiki.recordSynthesis(
      c.project, context.id, context.input_digest, null, null, null, null,
      { sections: { "Recurring Themes": "## Recurring Themes\n\nClinicians checked the output [pubmed:2]; a trial added feedback [pubmed:3]." } },
    );
    assert.deepEqual([saved.mode, saved.version], ["update", 2]);
    const row = database(c.project.db, conn => conn.execute("SELECT summary, synthesis, stale, sources_json FROM kg_syntheses").fetchone()!);
    assert.equal(row.summary, "LLMs."); // kept
    assert.ok(row.synthesis.includes("## Overview\n\nLLMs supported decisions [pubmed:1] and drafted aids [pubmed:2]."));
    assert.ok(row.synthesis.includes("a trial added feedback [pubmed:3]"));
    assert.equal(row.synthesis.split("## Recurring Themes").length - 1, 1);
    assert.deepEqual([row.stale, loads(row.sources_json)], [0, ["pubmed:1", "pubmed:2", "pubmed:3"]]);
    assert.equal((await wiki.nextSynthesis(c.project, runId)).done, true);
  });

  test("test_setting_only_evidence_does_not_reopen_a_page", async () => {
    await writeFirstPage();
    await extract("pubmed:3", [entity("large language model", "large language models", "TECHNOLOGY", { role: "context" })]);
    assert.equal((await wiki.nextSynthesis(c.project, runId)).done, true);
    assert.deepEqual(staleAndVersion(), [0, 1]);
  });

  test("test_withdrawn_sources_must_leave_the_page", async () => {
    await writeFirstPage();
    database(c.project.db, conn => wiki.withdrawArticle(conn, "pubmed:2", 1));
    const context = await wiki.nextSynthesis(c.project, runId, 1);
    assert.deepEqual([context.mode, context.removed_sources, context.mentions], ["update", ["pubmed:2"], []]);
    await raisesValue(
      () => wiki.recordSynthesis(c.project, context.id, context.input_digest, null, null, null, null, { sections: { "Recurring Themes": "" } }),
      /pubmed:2 withdrawn from the review\); fix sections: Overview$/,
    );
    const saved = await wiki.recordSynthesis(
      c.project, context.id, context.input_digest, null, null, null, null,
      { sections: { Overview: "LLMs supported decisions [pubmed:1].", "Recurring Themes": "" } },
    );
    const text: string = scalar("SELECT synthesis FROM kg_syntheses");
    assert.deepEqual([saved.version, text.includes("pubmed:2"), text.includes("Recurring Themes")], [2, false, false]);
  });

  test("test_new_pages_come_before_updates", async () => {
    await writeFirstPage();
    await extract("pubmed:3", [
      entity("large language model", "large language models gave immediate feedback", "TECHNOLOGY", { role: "intervention" }),
      entity("standardized patient", "standardized patients", "METHOD", { role: "comparator" }),
    ]);
    await extract("pubmed:1", [
      entity("large language model", "Large language models", "TECHNOLOGY", { role: "intervention" }),
      entity("standardized patient", "shared decision-making", "METHOD"),
    ]);
    const context = await wiki.nextSynthesis(c.project, runId);
    assert.deepEqual([context.name, context.mode], ["standardized patient", "new"]);
  });

  test("test_existing_pages_are_backfilled_by_the_migration", () => {
    const file = path.join(c.root, "old.sqlite3");
    const conn = new DatabaseSync(file);
    conn.exec(MIGRATIONS[0] + "; PRAGMA user_version=1;");
    conn.exec(
      `INSERT INTO articles VALUES ('pubmed:1','T',NULL,NULL,NULL,'2026',NULL,NULL,NULL,'x','full_text','s1',NULL,NULL,NULL,NULL,NULL,NULL,NULL,'2026');
               INSERT INTO kg_entities VALUES (1,'LLM','llm','TECHNOLOGY',NULL,NULL,'2026','2026');
               INSERT INTO kg_extraction_pages VALUES ('pubmed:1','s1',0,1,'{}',NULL,'2026-01-01T00:00:00');
               INSERT INTO kg_mentions VALUES (1,'pubmed:1',1,0,'LLM','LLM text',NULL,'intervention');
               INSERT INTO kg_syntheses VALUES (1,'s','## Overview [pubmed:1]','[]','[]','d',1,0,1,NULL,'2026-02-01T00:00:00');`,
    );
    conn.close();
    database(file, migrated => {
      assert.equal(migrated.execute("SELECT mention_id FROM kg_synthesis_mentions").fetchall()[0].mention_id, 1);
      assert.deepEqual(loads(migrated.execute("SELECT sources_json FROM kg_syntheses").scalar()), ["pubmed:1"]);
    });
  });
});

describe("ContractTests", () => {
  // One method contract reaches every client: guide, task text and page header.

  test("test_the_contract_lists_every_schema_type_and_role", async () => {
    const { extractionContract } = await import("../src/contracts.ts");
    const contract = extractionContract();
    // schemas.EntityType and MentionRole are the ontology's names.
    for (const name of [...Object.keys(ENTITY_TYPES), ...Object.keys(MENTION_ROLES)]) {
      assert.ok(contract.includes(`- ${name}:`), name);
    }
  });

  test("test_guide_tasks_and_header_carry_the_same_contract", async () => {
    const { EXTRACTION_REMINDER, TASK_TOOLS, extractionContract } = await import("../src/contracts.ts");
    const { GUIDES } = await import("../src/guides.ts");
    const runId = makeRun(c, [record(1, { title: "Oncology SDM" })]);
    await addText(c, runId, "pubmed:1", TEXT_A);
    assert.ok(GUIDES.extraction.includes(extractionContract()));
    const plan = wiki.workPlan(runId);
    assert.deepEqual([plan.kind, plan.tools], ["extract", [...TASK_TOOLS.extract]]);
    assert.ok(plan.tasks[0].includes(extractionContract()));
    assert.ok(plan.tasks[0].includes("Use only these med-lit tools: next_wiki_article"));
    assert.equal((await wiki.nextArticle(runId)).header.instructions, EXTRACTION_REMINDER);
  });

  test("test_task_tools_never_include_settings_or_other_stages", async () => {
    const { TASK_TOOLS } = await import("../src/contracts.ts");
    const forbidden = new Set(["project_settings", "fetch_articles", "record_screening_decisions", "review_article", "set_screening_criteria", "export_wiki"]);
    assert.ok(!Object.values<readonly string[]>(TASK_TOOLS).flat().some(tool => forbidden.has(tool)));
    assert.ok(!TASK_TOOLS.extract.includes("resolve_duplicates"));
  });

  test("test_a_long_step_comes_in_portions_within_the_size_limit", async () => {
    const runId = makeRun(c, Array.from({ length: 12 }, (_, i) => record(i + 1, { title: `Study ${i + 1}` })));
    for (let n = 1; n <= 12; n++) await addText(c, runId, `pubmed:${n}`, TEXT_A);
    const plan = wiki.workPlan(runId);
    assert.ok(encodedSize(plan) <= responseBytes());
    assert.equal(plan.total_tasks, 12);
    assert.equal(plan.tasks.length + plan.remaining_tasks, 12);
    assert.ok(plan.remaining_tasks > 0);
  });
});

// ---------------------------------------------------------------------------------------------
// Comparisons with Python

/** Assert TS answers equal Python's (same JSON text, so 1.0 and 1 differ). */
function samePython(cases: PyCase[], ours: unknown[]): void {
  const answers = py(cases);
  answers.forEach((answer, i) => {
    assert.ok("value" in answer, `${JSON.stringify(cases[i]).slice(0, 200)}: ${JSON.stringify(answer)}`);
    assert.equal(dumps(ours[i], { ensureAscii: false }), dumps(answer.value, { ensureAscii: false }), JSON.stringify(cases[i]).slice(0, 300));
  });
}

describe("PortComparisons", () => {
  test("port_paginate_matches_python", () => {
    const long = "Alpha beta gamma. ".repeat(150);
    const cases: [string, string, number?][] = [
      ["T", ""],
      ["", "One paragraph.\n\n\n\nTwo  paragraphs.\n\n   \n\nThree"],
      ["Title", long, 1000],
      ["Title", "Question? Answer! Statement.\u3000Next one.\u00a0Then. " .repeat(40), 300],
      ["Emoji", "😀".repeat(250) + "\n\nend", 100],
      ["Mixed", ["Short.", "x".repeat(400), "Why? Because! Yes."].join("\n\n"), 100],
      ["Hard", "a".repeat(950), 100],
      ["Sizes", Array.from({ length: 30 }, (_, n) => `Paragraph ${n}: ` + "word ".repeat(n * 7)).join("\n\n"), 500],
      ["Edge", "A.\u2028B.\u0085C.\x1cD. E", 4],
    ];
    samePython(
      cases.map(([title, text, size]) => ({ call: "med_lit_mcp.wiki.paginate", args: size === undefined ? [title, text] : [title, text, size] })),
      cases.map(([title, text, size]) => wiki.paginate(title, text, size)),
    );
  });

  test("port_junk_names_match_python", () => {
    const names = [
      "", "  ", "Article", "CC BY 4.0", "creative   commons", "Study", "this study", "PubMed", "pmc 12345", "PMID:999",
      "pmid : 12", "PMC12345", "10.1234/abc.def", "10.123/abc", "doi:10.1/x", "License: CC", "Volume 3", "issue 2",
      "https://example.org", "2020", "1999", "2100", "2101", "１９９９", "٢٠٢٠", "January 5, 2021", "5 march 2020",
      "march 2020", "May", "may 32 2020", "may 0 2020", "Published May 12, 2019 in the journal", "maybe 12 2019",
      "a very long name that mentions january 5 2021 among other things", "SPSS", "IBM SPSS Statistics", "R software",
      "large language model", "shared decision-making", "Ärzte", "pmc‐123", "ＰＭＣ 123",
    ];
    samePython(names.map(name => ({ call: "med_lit_mcp.wiki.is_junk_name", args: [name] })), names.map(wiki.isJunkName));
  });

  test("port_patch_sections_matches_python", () => {
    const page = "Preamble line\n\n## Overview\n\nOld overview [a:1].\n\n## Recurring Themes\n\nThemes.\n## Last\nno blank";
    const cases: [string, Record<string, string>][] = [
      [page, { Overview: "New overview." }],
      [page, { "## overview": "## OVERVIEW\n\nReplaced with heading in body." }],
      [page, { "Recurring Themes": "" }],
      [page, { "New Section": "Added at the end." }],
      [page, { "New Section": "" }],
      [page, { "  ### Last  ": "  trimmed  \n" }],
      ["## Only\n\nText", { Only: "# Only\nkept heading line differs" }],
      ["## Only\n\nText", { only: "## Other\nnot the same heading" }],
      ["No sections at all", { Overview: "First section." }],
      ["## Overview\nA\n## Overview\nB", { Overview: "Dup." }],
      ["## Straße\n\nText", { STRASSE: "Casefolded match." }],
      [page, { Overview: "One.", "Recurring Themes": "Two.", Extra: "Three." }],
      [page, { "#": "x" }],
    ];
    const ours = cases.map(([text, changes]) => {
      try {
        return { value: wiki.patchSections(text, changes) };
      } catch (error) {
        return { error: (error as ValueError).pyType, message: (error as Error).message };
      }
    });
    const answers = py(cases.map(([text, changes]) => ({ call: "med_lit_mcp.wiki._patch_sections", args: [text, changes] })));
    assert.deepEqual(ours, answers);
  });

  test("port_file_names_match_python", () => {
    const names: [string, number?][] = [
      ["C#"], ["  a  b  "], ['Why? "Quoted" <tag> | pipe: colon * star'], ["...dots..."], ["[[Link]] ^ caret"],
      ["A".repeat(150)], [("word ".repeat(30)).trim()], ["Title, with; punctuation - and more words here that run long", 30],
      ["한국어 제목: 대규모 언어 모델의 사용", 10], ["😀".repeat(120)], ["back\\slash/forward"], ["trailing.", 100],
      ["Researcher 2026 - Oncology SDM", 70], ["", 5], ["x ,.;- y", 4],
    ];
    samePython(
      names.map(([text, limit]) => ({ call: "med_lit_mcp.wiki_export._file_name", args: limit === undefined ? [text] : [text, limit] })),
      names.map(([text, limit]) => wikiExport.fileName(text, limit)),
    );
  });

  test("port_export_matches_python_end_to_end", async () => {
    const ours = await runScenario(SCENARIO);
    const theirs = pythonScenario(SCENARIO);
    assert.deepEqual(Object.keys(ours.files).sort(), Object.keys(theirs.files).sort());
    // Since Python (test/since-python.ts): nested synthesis sections, the full text on source pages
    // (both checked in export_nests_synthesis_sections_and_shows_full_text), the hand-off text.
    for (const name of Object.keys(theirs.files)) {
      // The current exporter uses hyphens between metadata fields. Keep the original recording intact.
      const expected = theirs.files[name].replaceAll("\u00B7", "-");
      assert.equal(levelled(withoutFullText(ours.files[name])), levelled(expected), name);
    }
    assert.equal(ours.steps.length, theirs.steps.length);
    ours.steps.forEach((step, i) => assert.equal(
      step, sinceWorkPlan(theirs.steps[i], "a".repeat(32)), `step ${i}: ${JSON.stringify(SCENARIO.steps[i]).slice(0, 120)}`,
    ));
  });

  test("export_nests_synthesis_sections_and_shows_full_text", async () => {
    const { files } = await runScenario(SCENARIO);
    const synthesized = Object.entries(files).filter(([name, text]) => name.startsWith("entities/") && text.includes("\n## Synthesis\n"));
    assert.ok(synthesized.length);
    for (const [name, text] of synthesized) {
      const body = text.split("\n## Synthesis\n")[1].split(/\n## /)[0];
      assert.match(body, /^### /m, name);
      assert.ok(text.split("\n## Relationships\n").length <= 2, `${name}: one Relationships section`);
    }
    let shown = 0;
    for (const [uid, fullText, kind] of SCENARIO.texts) {
      const [, page] = Object.entries(files).find(([name, text]) => name.startsWith("sources/") && text.includes(`uid: "${uid}"`)) ?? [];
      if (!page) continue; // withdrawn in the scenario
      if (kind === "full_text") {
        assert.ok(page.includes("\n## Full Text\n\n_Fetched from <https://example.org>. "), uid);
        assert.ok(page.endsWith(wikiExport.plainMarkdown(fullText) + "\n"), uid);
        shown++;
      } else {
        assert.ok(!page.includes("## Full Text"), uid);
      }
    }
    assert.equal(shown, 2);
  });

  test("synthesis_headings_nest_outside_code_and_article_text_stays_plain", () => {
    assert.equal(
      wikiExport.nestHeadings("## Overview\nText\n```\n## kept\n```\n#hashtag\n###### six\n## Relationships"),
      "### Overview\nText\n```\n## kept\n```\n#hashtag\n###### six\n### Relationships",
    );
    assert.equal(
      wikiExport.plainMarkdown("# 1 Introduction\n    indented\n> quoted\n---\nSee [[1]] and [2]."),
      "\\# 1 Introduction\nindented\n\\> quoted\n\\---\nSee [\\[1]] and [2].",
    );
  });
});

// ---------------------------------------------------------------------------------------------
// End-to-end scenario: the same steps run by Python 0.4.0 (test/oracle/wiki_scenario.py) and here;
// the results and every exported file must match once paths, the project id and times are masked.

type Step = Dict & { op: string };
interface Scenario { records: Dict[]; texts: [string, string, string][]; steps: Step[] }
interface Outcome { steps: string[]; files: Record<string, string> }

const LONG_NAME = "communication skills training programme for residents and attending physicians in tertiary care oncology departments";
const SCENARIO: Scenario = {
  records: [
    record(1, { title: "Oncology SDM: a pilot? [phase 1]", authors: ["Ana Researcher", "B Two", "C Three", "D Four", "E Five", "F Six", "G Seven"], journal: "J Ärzte", publication_date: "2025-03-01" }),
    record(2, { title: "Cardiology aids", abstract: "", authors: [], publication_date: "" }),
    record(3, { title: "한국어 연구: 대규모 언어 모델", authors: ["김 연구자"], publication_date: "2024" }),
  ],
  texts: [
    ["pubmed:1", TEXT_A + "\n\nThe électronique health record (EHR) helped; EHRs were reviewed.", "full_text"],
    ["pubmed:2", TEXT_B, "abstract_only"],
    ["pubmed:3", TEXT_C + "\n\n대규모 언어 모델 was used with the chatbot.", "full_text"],
  ],
  steps: [
    { op: "work_plan" },
    { op: "next_article" },
    {
      op: "extract", uid: "pubmed:1", page: 0, entities: [
        entity("large language model (LLM)", "Large language models (LLMs)", "TECHNOLOGY", { role: "intervention" }),
        entity("shared decision-making", "shared decision-making (SDM)", "CONCEPT", { role: "outcome" }),
        entity("chatbot", "The chatbot"),
        entity("C#", "patient understanding", "CONCEPT"),
        entity("électronique health record", "électronique health record (EHR)", "TECHNOLOGY", { role: "context" }),
        entity(LONG_NAME, "oncology clinics", "METHOD"),
        entity("2021", "oncology clinics", "CONCEPT"),
      ], relationships: [
        relation("LLM", "Shared Decision-Making", "supported shared decision-making"),
        { ...relation("chatbot", "C#", "The chatbot improved patient understanding"), relationship: "  Improves   ", detail: "in clinics" },
        relation("EHR", "chatbot", "not there"),
      ],
    },
    { op: "next_article" },
    {
      op: "extract", uid: "pubmed:2", page: 0, entities: [
        entity("LLMs", "LLMs drafted", "TECHNOLOGY", { role: "intervention" }),
        entity("chat bot", "decision aids", "TECHNOLOGY"),
        entity("decision aid", "decision aids", "CONCEPT"),
        entity("clinician review", "checked by clinicians", "METHOD"),
      ], relationships: [relation("LLMs", "clinician review", "checked by clinicians")],
    },
    { op: "get_page", uid: "pubmed:1", page: 0 },
    {
      op: "extract", uid: "pubmed:3", page: 0, entities: [
        entity("large language model", "large language models gave immediate feedback", "TECHNOLOGY", { role: "intervention" }),
        entity("standardized patient", "standardized patients", "METHOD", { role: "comparator" }),
        entity("대규모 언어 모델", "대규모 언어 모델", "TECHNOLOGY"),
        entity("chatbot", "the chatbot"),
      ], relationships: [relation("large language model", "standardized patient", "compared large language models with standardized patients")],
    },
    { op: "work_plan" },
    { op: "list_duplicates" },
    { op: "resolve_all", action: "distinct" },
    { op: "find", query: "LLM" },
    { op: "find", query: "chat", entity_type: "TECHNOLOGY", limit: 3 },
    { op: "merge", keep: "chatbot", merge: ["chat bot"], canonical_name: "Chatbot", reason: "spelling" },
    { op: "work_plan", max_syntheses: 3 },
    { op: "next_synthesis" },
    {
      op: "record_synthesis", summary: "LLMs in [[shared decision-making]] [pubmed:1].",
      synthesis: "Intro [pubmed:1].\n\n## Overview\n\nLLMs supported decisions [pubmed:1], drafted aids [pubmed:2] and gave feedback [pubmed:3]. "
        + "See [[Chatbot|the bot]], [[EHR]] and [[unknown thing]].\n\n## Recurring Themes\n\nClinicians checked output [pubmed:2].",
      key_aspects: ["decision support", "Ärzte"], related_entities: [{ name: "chatbot", why: "used together" }, { name: "nothing known" }],
    },
    { op: "next_synthesis" },
    { op: "record_synthesis", summary: "Chatbots [pubmed:1].", synthesis: "## Overview\n\nChatbots [pubmed:1] [pubmed:3].", key_aspects: ["bots"], related_entities: [] },
    { op: "write_file", path: "entities/my-notes.md", content: "# mine" },
    { op: "write_file", path: "entities/old page.md", content: "---\r\ngenerator: med-lit-mcp\r\n---\r\n# old" },
    { op: "export" },
    { op: "export" },
    { op: "extract", uid: "pubmed:3", page: 0, entities: [entity("large language model", "The large language models", "TECHNOLOGY", { role: "intervention" })], relationships: [] },
    { op: "next_synthesis" },
    { op: "record_synthesis", sections: { "recurring themes": "## Recurring Themes\n\nA trial added feedback [pubmed:3].", "New Part": "More [pubmed:1]." } },
    { op: "next_synthesis" },
    { op: "record_synthesis", sections: { Overview: "Chatbots [pubmed:1] [pubmed:3]." } },
    { op: "record_synthesis", sections: { Overview: "Chatbots [pubmed:1]." } },
    { op: "work_plan", max_syntheses: 0 },
    { op: "withdraw", uid: "pubmed:2", min_sources: 2 },
    { op: "next_synthesis", min_sources: 1 },
    { op: "export" },
  ],
};

/**
 * Mask what differs between two runs: the project folder, the project id, timestamps, and the
 * version in the graph export's generator (0.4.0 there, this package's version here).
 */
function mask(text: string, root: string, id: string): string {
  return text
    .replace(/"med-lit-mcp \d+\.\d+\.\d+"/g, '"med-lit-mcp <version>"')
    .replaceAll(JSON.stringify(root).slice(1, -1), "<root>")
    .replaceAll(root, "<root>")
    .replaceAll(id, "<id>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:\+00:00|Z)?/g, "<time>");
}

async function runScenario(scenario: Scenario): Promise<Outcome> {
  const runId = makeRun(c, scenario.records);
  const sha: Record<string, string> = {};
  for (const [uid, text, kind] of scenario.texts) sha[uid] = await addText(c, runId, uid, text, kind);
  const steps: string[] = [];
  let context: Dict = {};
  const find = (name: string) => wiki.findEntities(c.project, name)[0].id;
  for (const step of scenario.steps) {
    let result: unknown;
    try {
      switch (step.op) {
        case "work_plan": result = wiki.workPlan(runId, step.max_syntheses ?? null); break;
        case "next_article": result = await wiki.nextArticle(runId, step.max_pages ?? null, step.uid ?? null); break;
        case "get_page": result = wiki.getPage(runId, step.uid, step.page); break;
        case "extract": result = await wiki.recordExtraction(runId, step.uid, sha[step.uid], step.page, step.entities, step.relationships, { client: "test" }); break;
        case "list_duplicates": result = wiki.listDuplicateCandidates(c.project, runId); break;
        case "resolve_all": {
          const pairs = wiki.listDuplicateCandidates(c.project, runId).pairs;
          result = wiki.resolveDuplicates(c.project, pairs.map((pair: Dict) => ({ entity_id: pair.entity.id, candidate_id: pair.candidate.id, action: step.action })));
          break;
        }
        case "find": result = wiki.findEntities(c.project, step.query, step.entity_type ?? null, step.limit ?? 10); break;
        case "merge":
          result = wiki.mergeEntities(c.project, find(step.keep), step.merge.map(find), { canonicalName: step.canonical_name, reason: step.reason });
          break;
        case "next_synthesis": context = await wiki.nextSynthesis(c.project, runId, step.min_sources ?? null); result = context; break;
        case "record_synthesis":
          result = await wiki.recordSynthesis(
            c.project, context.id, context.input_digest, step.summary ?? null, step.synthesis ?? null, step.key_aspects ?? null,
            step.related_entities ?? null, { sections: step.sections ?? null, client: "test" },
          );
          break;
        case "write_file":
          fs.mkdirSync(path.dirname(path.join(c.project.root, step.path)), { recursive: true });
          fs.writeFileSync(path.join(c.project.root, step.path), step.content);
          result = null;
          break;
        case "export": result = await wikiExport.exportWiki(c.project); break;
        case "withdraw": result = [...database(c.project.db, conn => wiki.withdrawArticle(conn, step.uid, step.min_sources))].sort((a, b) => a - b); break;
        default: throw new Error(step.op);
      }
      // Python recorded POSIX paths: Windows separators in result paths become "/".
      const text = mask(dumps({ value: result }), c.project.root, c.project.id);
      steps.push(process.platform === "win32" ? text.replaceAll("\\\\", "/") : text);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      steps.push(mask(dumps({ error: error.pyType, message: error.message }), c.project.root, c.project.id));
    }
  }
  const files: Record<string, string> = {};
  const root = c.project.root;
  for (const name of fs.readdirSync(root, { recursive: true }) as string[]) {
    const relative = name.split(path.sep).join("/");
    if (!(relative.endsWith(".md") || relative === `.med-lit/${wikiExport.GRAPH_FILE}`)) continue;
    files[relative] = mask(fs.readFileSync(path.join(root, name), "utf8"), root, c.project.id);
  }
  return { steps, files };
}

/** Python's outcome for the scenario: recorded, or computed with MED_LIT_ORACLE_PYTHON. */
function pythonScenario(scenario: Scenario): Outcome {
  const file = path.join(repo, "test", "oracle", "recordings", "wiki_scenario.json");
  const input = JSON.stringify(scenario);
  const key = createHash("sha256").update(input).digest("hex").slice(0, 24);
  const recorded = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  if (recorded.key === key) return recorded.outcome;
  if (!ORACLE_PYTHON) throw new Error("oracle: the wiki scenario changed and is not recorded; set MED_LIT_ORACLE_PYTHON to record it");
  const [command, ...prefix] = ORACLE_PYTHON.split(" ");
  const result = spawnSync(command, [...prefix, path.join(repo, "test", "oracle", "wiki_scenario.py")], {
    input, encoding: "utf8", maxBuffer: 1 << 28, cwd: repo,
  });
  if (result.status !== 0) throw new Error(`oracle: python failed: ${result.stderr}`);
  const raw = JSON.parse(result.stdout);
  const outcome: Outcome = {
    steps: raw.steps.map((step: string) => mask(step, raw.root, raw.id)),
    files: Object.fromEntries(Object.entries<string>(raw.files).map(([name, text]) => [name, mask(text, raw.root, raw.id)])),
  };
  fs.writeFileSync(file, JSON.stringify({ key, outcome }, null, 1) + "\n");
  return outcome;
}
