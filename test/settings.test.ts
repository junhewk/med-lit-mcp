/** tests/test_settings.py (SettingsFileTests, SettingsToolTests; SettingsAppliedTests are in settings_applied.test.ts) */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { isPreprint } from "../src/medsearch/preprints.ts";
import { makeServer } from "../src/mcp/protocol.ts";
import * as projects from "../src/projects.ts";
import { definition } from "../src/server.ts";
import * as settings from "../src/settings.ts";
import { useCase } from "./helpers.ts";

const c = useCase();

describe("SettingsFileTests", () => {
  test("test_new_projects_copy_user_defaults_for_their_mode", async () => {
    assert.equal(settings.loadSettings(c.project.root).search.years, null);
    settings.saveUserDefaults("interactive", { search: { years: "2020-", per_source: 40 } });
    settings.saveUserDefaults("bot", { bot: { lookback_days: 30 } });
    const review = await projects.createProject("Review");
    const watch = await projects.createProject("Watch", null, { mode: "bot" });
    const reviewSettings = settings.loadSettings(review.root);
    assert.deepEqual([reviewSettings.search.years, reviewSettings.search.per_source], ["2020-", 40]);
    assert.equal(reviewSettings.bot, null);
    const watchSettings = settings.loadSettings(watch.root);
    assert.deepEqual([watchSettings.mode, watchSettings.bot!.lookback_days], ["bot", 30]);
    assert.equal(watchSettings.search.years, null); // bot projects do not inherit interactive defaults
    settings.saveUserDefaults("interactive", { search: { years: "2025-" } });
    assert.equal(settings.loadSettings(review.root).search.years, "2020-"); // a copy, not a link
    assert.ok(fs.statSync(path.join(review.root, "med-lit.settings.json")).isFile());
  });

  test("test_changes_are_validated", () => {
    const current = settings.loadSettings(c.project.root);
    const changed = settings.applyChanges(current, { "search.years": "2010-2020", "fetch.limit": 30 });
    assert.deepEqual([changed.search.years, changed.fetch.limit], ["2010-2020", 30]);
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ "search.years": "2020" }, /years must look like/],
      [{ "search.years": "2020-2010" }, /end year/],
      [{ "search.per_source": 500 }, /per_source/],
      [{ "search.colour": "red" }, /Unknown setting/],
      [{ mode: "bot" }, /cannot be changed/],
      [{ "bot.lookback_days": 10 }, /only in bot projects/],
    ];
    for (const [changes, message] of bad) assert.throws(() => settings.applyChanges(current, changes), message, JSON.stringify(changes));
    assert.deepEqual(settings.yearFilters("2010-2020"), { from_date: "2010-01-01", to_date: "2020-12-31" });
    assert.deepEqual(settings.yearFilters("all"), { from_date: "1800-01-01" });
    assert.deepEqual(settings.yearFilters(null), {});
  });

  test("test_preprint_detection", () => {
    assert.ok(isPreprint({ publication_types: ["preprint"] }));
    assert.ok(isPreprint({ journal: "medRxiv" }));
    assert.ok(isPreprint({ doi: "10.1101/2026.01.01.123" }));
    assert.ok(isPreprint({ doi: "10.64898/2026.09.18.26363419" }));
    assert.ok(isPreprint({ source_id: "PPR1328732" }));
    assert.ok(!isPreprint({ journal: "JAMA", doi: "10.1001/jama.2026.1", publication_types: ["Journal Article"] }));
  });
});

describe("SettingsToolTests", () => {
  test("test_project_settings_tool_shows_changes_and_protects_bots", async () => {
    await projects.createProject("Watch", null, { mode: "bot" });
    const client = makeServer(definition());
    const call = (args: Record<string, unknown>) => client.callTool("project_settings", args) as Promise<any>;
    const shown = await call({ project: "Test review" });
    assert.equal(shown.structuredContent.settings.search.per_source, 20);
    const changed = await call({ project: "Test review", changes: { "search.years": "2018-" } });
    assert.equal(changed.structuredContent.settings.search.years, "2018-");
    const onDisk = JSON.parse(fs.readFileSync(path.join(c.project.root, "med-lit.settings.json"), "utf8"));
    assert.equal(onDisk.search.years, "2018-");
    const invalid = await call({ project: "Test review", changes: { "search.years": "soon" } });
    assert.equal(invalid.isError, true);
    const bot = await call({ project: "Watch", changes: { "search.years": "2018-" } });
    assert.equal(bot.isError, true);
    assert.match(bot.content[0].text, /setup bot --edit/);
  });
});
