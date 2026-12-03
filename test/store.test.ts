/** tests/test_store.py */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import * as config from "../src/config.ts";
import * as projects from "../src/projects.ts";
import { MIGRATIONS, database } from "../src/store.ts";
import { makeRun, useCase } from "./helpers.ts";

const c = useCase();

/** patch.dict(os.environ, values) for the duration of body. */
async function withEnv(values: Record<string, string>, body: () => unknown): Promise<void> {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    await body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("test_schema_enforces_ontology_and_cascades", () => {
  database(c.project.db, conn => {
    assert.equal(conn.execute("PRAGMA user_version").scalar(), MIGRATIONS.length);
    assert.equal(conn.execute("PRAGMA foreign_keys").scalar(), 1);
    conn.execute(
      "INSERT INTO articles (uid, full_text, content_type, content_sha256, updated_at) VALUES ('a', 't', 'full_text', 'x', 'n')",
    );
    conn.execute("INSERT INTO kg_entities VALUES (1, 'sepsis', 'sepsis', 'CONDITION', 'd', NULL, 'n', 'n')");
    conn.execute(
      "INSERT INTO kg_mentions (article_uid, entity_id, page_index, mention_text, context, role) VALUES ('a', 1, 0, 'x', 'x', 'outcome')",
    );
    assert.throws(() => conn.execute("INSERT INTO kg_entities VALUES (2, 'x', 'x', 'MEDICAL_CONDITION', 'd', NULL, 'n', 'n')"), /CHECK constraint/);
    assert.throws(() => conn.execute(
      "INSERT INTO kg_mentions (article_uid, entity_id, page_index, mention_text, context, role) VALUES ('a', 1, 1, 'x', 'x', 'bogus')",
    ), /CHECK constraint/);
    conn.execute("DELETE FROM kg_entities WHERE id=1");
    assert.equal(conn.execute("SELECT COUNT(*) FROM kg_mentions").scalar(), 0);
  });
});

test("test_projects_are_self_contained_folders", async () => {
  const project = c.project;
  assert.equal(project.root, path.join(c.root, "projects", "Test review"));
  assert.ok(fs.statSync(path.join(project.root, ".med-lit", "project.json")).isFile());
  assert.equal(projects.getProject().name, "Test review"); // the only project needs no name
  const second = await projects.createProject("Sepsis: prediction?", path.join(c.root, "vault", "Sepsis"));
  assert.equal(second.root, path.join(c.root, "vault", "Sepsis"));
  assert.throws(() => projects.getProject(), /Several projects/);
  await assert.rejects(projects.createProject("Test review", path.join(c.root, "another")), /already exists/);
  await assert.rejects(projects.createProject("Other", second.root), /already a project/);
  assert.equal(path.basename((await projects.createProject("a/b:c")).root), "a b c");
});

test("test_folder_settings_expand_variables_and_never_depend_on_the_working_directory", async () => {
  const home = path.join(c.root, "home");
  await withEnv({ HOME: home, USERPROFILE: home, MED_LIT_PROJECTS_DIR: "${HOME}/reviews" }, async () => {
    assert.equal(config.projectsDir(), path.join(home, "reviews"));
    const created = await projects.createProject("Desktop test");
    assert.equal(created.root, path.join(home, "reviews", "Desktop test"));
    const nested = await projects.createProject("Nested", "topics/nested");
    assert.equal(nested.root, path.join(home, "reviews", "topics", "nested"));
  });
  await withEnv({ HOME: home, USERPROFILE: home, MED_LIT_PROJECTS_DIR: "relative/reviews" }, () => {
    assert.equal(config.projectsDir(), path.join(home, "relative", "reviews"));
  });
  await withEnv({ HOME: home, USERPROFILE: home, MED_LIT_PROJECTS_DIR: "  " }, () => {
    assert.equal(config.projectsDir(), path.join(home, "med-lit"));
  });
});

test("test_moved_project_is_found_again_with_its_runs", async () => {
  const runId = makeRun(c);
  const moved = path.join(c.root, "elsewhere", "review");
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.renameSync(c.project.root, moved);
  assert.equal((await projects.listProjects())[0].available, false);
  assert.throws(() => projects.getProject("Test review"), /open_project/);
  assert.throws(() => projects.locate(runId), /not found/);
  const reopened = await projects.openProject(moved);
  assert.deepEqual([reopened.id, reopened.root], [c.project.id, moved]);
  assert.equal(projects.locate(runId)[1], path.join(moved, ".med-lit", "runs", runId));
  assert.equal((await projects.listProjects())[0].available, true);
});
