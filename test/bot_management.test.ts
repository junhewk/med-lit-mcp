/** tests/test_bot_management.py */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import * as bot from "../src/bot.ts";
import * as botManagement from "../src/bot_management.ts";
import * as cliBot from "../src/cli_bot.ts";
import { dumps } from "../src/compat/json.ts";
import { SystemExit, ValueError } from "../src/compat/py.ts";
import { makeServer } from "../src/mcp/protocol.ts";
import * as projects from "../src/projects.ts";
import { definition } from "../src/server.ts";
import * as settings from "../src/settings.ts";
import { type Case, QUESTION, makeRun, patch, record, useCase } from "./helpers.ts";
import { fakeHermes } from "./hermes-fake.ts";

/** create_connected_server_and_client_session: the server's own request handler, in process. */
function connect() {
  const server = makeServer(definition());
  let id = 0;
  const request = async (method: string, params: unknown = {}) => ((await server.handle({ jsonrpc: "2.0", id: ++id, method, params } as any)) as any).result;
  return { callTool: (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args }) };
}

const valueError = (pattern?: RegExp) => (e: Error) => e instanceof ValueError && (!pattern || pattern.test(e.message));

describe("BotManagementTests", { skip: process.platform === "win32" && "Hermes fixture uses a Unix shell" }, () => {
  const c = useCase() as Case & { runId: string };
  const log = () => path.join(c.root, "hermes.log");

  function setUp(failure?: "timeout" | "disabled"): void {
    c.runId = makeRun(c, [record(1)]);
    fakeHermes(c.root, { timeoutFlag: failure !== "timeout", failure });
  }

  const create = () => botManagement.create("Weekly watch", c.runId, "0 9 * * 1", null, true);

  test("test_preview_has_no_side_effects_and_invalid_values_never_create_a_bot", async () => {
    setUp();
    const preview = await botManagement.create("Weekly watch", c.runId, "0 9 * * 1");
    assert.ok(preview.ask_researcher);
    assert.equal((await projects.listProjects()).length, 1);
    assert.ok(!fs.existsSync(log()));
    for (const schedule of ["0 29 * * *", "99 9 * * 1", "0 9 * * 9", "* * * * *"]) {
      await assert.rejects(botManagement.create("Bad", c.runId, schedule, null, true), valueError(), schedule);
    }
    await assert.rejects(botManagement.create("Bad", c.runId, "0 9 * * 1", { "bot.max_new_articles": 21 }, true), valueError());
    await assert.rejects(botManagement.create("Bad", c.runId, "0 9 * * 1", { bot: { max_new_articles: 21 } }, true), valueError());
    assert.equal((await projects.listProjects()).length, 1);
  });

  test("test_create_and_manage_through_real_mcp_dispatch", async () => {
    setUp();
    const client = connect();
    const sources = await client.callTool("bot_sources", {});
    assert.ok(JSON.stringify(sources).includes(c.runId));
    const result = await client.callTool("create_bot", { name: "Weekly watch", from_run: c.runId, schedule: "0 9 * * 1", confirmed: true });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(result.structuredContent.job_id, "0123456789ab");
    const updated = await client.callTool("manage_bot", {
      project: "Weekly watch", action: "update", schedule: "30 8 * * *",
      changes: { "bot.max_new_articles": 10 }, include: ["communication training"],
      exclude: ["benchmarks"], confirmed: true,
    });
    assert.ok(!updated.isError, JSON.stringify(updated));
    assert.equal(updated.structuredContent.schedule, "30 8 * * *");
    assert.equal(updated.structuredContent.settings.bot.max_new_articles, 10);
    assert.equal(updated.structuredContent.criteria.version, 2);
    for (const [action, expected] of [["pause", "paused"], ["resume", "active"], ["archive", "archived"]]) {
      const changed = await client.callTool("manage_bot", { project: "Weekly watch", action, confirmed: true });
      assert.equal(changed.structuredContent.status, expected, JSON.stringify(changed));
    }
    assert.ok(fs.existsSync(projects.getProject("Weekly watch").root));
    const text = fs.readFileSync(log(), "utf8");
    assert.ok(text.includes("--env MED_LIT_SCOPE=bot"), text);
    assert.ok(text.includes(" MED_LIT_CONFIG_DIR="));
    const registration = text.split("\n").find(line => line.includes("mcp add med-lit"))!;
    assert.equal(registration.split("--env").length - 1, 1);
    assert.match(text, /-p medlitbot mcp add --help\n-p medlitbot mcp add med-lit .*--connect-timeout 180 /);
    assert.doesNotMatch(text, /config set mcp_servers\.med-lit\.connect_timeout/);
    assert.ok(text.includes("--deliver bot-chat"));
    assert.ok(text.includes("--schedule 30 8 * * *"));
  });

  for (const [failure, message] of [
    ["timeout", /Hermes saved med-lit\. Setting mcp_servers\.med-lit\.connect_timeout failed\.\nCould not write config/],
    ["disabled", /Hermes saved med-lit as disabled/],
  ] as const) {
    test(`create_bot stops before cron when registration reports ${failure}`, async () => {
      setUp(failure);
      const client = connect();
      const result = await client.callTool("create_bot", { name: "Weekly watch", from_run: c.runId, schedule: "0 9 * * 1", confirmed: true });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, message);
      const text = fs.readFileSync(log(), "utf8");
      assert.match(text, /-p medlitbot mcp add --help\n-p medlitbot mcp add med-lit /);
      if (failure === "timeout") {
        assert.match(text, /mcp add med-lit [^\n]*\n-p medlitbot config set mcp_servers\.med-lit\.connect_timeout 180\n/);
        assert.doesNotMatch(text, /--connect-timeout/);
      }
      assert.doesNotMatch(text, /\bcron /);
      assert.equal(bot.readState(projects.getProject("Weekly watch")).status, "paused");
    });
  }

  test("test_repeated_creation_does_not_duplicate_the_scheduled_job", async () => {
    setUp();
    await create();
    const repeat = await create();
    assert.equal(repeat.created, false);
    assert.equal(fs.readFileSync(log(), "utf8").split("cron create").length - 1, 1);
  });

  test("test_schedule_failure_keeps_saved_settings_unchanged", async () => {
    setUp();
    await create();
    const owner = projects.getProject("Weekly watch");
    const before = settings.loadSettings(owner.root);
    patch(c, cliBot.hooks, "jobCommand", async () => { throw new SystemExit("scheduler unavailable"); });
    await assert.rejects(botManagement.manage("Weekly watch", "update", "15 7 * * *", { "bot.max_new_articles": 10 }, null, null, null, null, true),
      valueError(/scheduler unavailable/));
    assert.equal(bot.readState(owner).schedule, "0 9 * * 1");
    assert.deepEqual(settings.loadSettings(owner.root), before);
  });

  test("test_failed_creation_can_be_retried_without_duplicate_project", async () => {
    setUp();
    const real = cliBot.hooks.ensureProfile;
    patch(c, cliBot.hooks, "ensureProfile", async () => { throw new SystemExit("profile unavailable"); });
    await assert.rejects(create(), valueError());
    const owner = projects.getProject("Weekly watch");
    assert.equal(bot.readState(owner).status, "paused");
    cliBot.hooks.ensureProfile = real;
    assert.ok((await create()).created);
    assert.equal((await projects.listProjects()).length, 2);
  });

  test("test_retry_recovers_a_created_routine_without_creating_another", async () => {
    setUp();
    const found = [null, "0123456789ab"];
    let calls = 0;
    patch(c, cliBot.hooks, "findJob", async () => found.shift() ?? null);
    patch(c, cliBot.hooks, "createJob", async () => { calls += 1; throw new SystemExit("lost response"); });
    await assert.rejects(create(), valueError());
    const recovered = await create();
    assert.equal(recovered.job_id, "0123456789ab");
    assert.equal(calls, 1);
  });

  test("test_existing_routine_lookup_matches_the_full_name", async () => {
    setUp();
    const listing = "  0123456789ab [active]\n    Name:      [bot:medlitbot] Weekly watch\n";
    patch(c, cliBot.hooks, "hermes", async () => ({ args: [], returncode: 0, stdout: listing, stderr: "" }));
    assert.equal(await cliBot.findJob("hermes", "Weekly watch"), "0123456789ab");
    assert.equal(await cliBot.findJob("hermes", "Weekly"), null);
  });

  test("test_bot_keeps_the_connected_servers_launcher", () => {
    setUp();
    const command = ["/a path/uv", "run", "--directory", "/checkout", "med-lit-mcp"];
    process.env.MED_LIT_LAUNCH_COMMAND = dumps(command);
    assert.deepEqual(botManagement.launcher(), command);
  });

  test("test_bot_scope_rejects_all_management_and_preview_does_not_apply", async () => {
    setUp();
    await create();
    const preview = await botManagement.manage("Weekly watch", "pause");
    assert.ok(preview.ask_researcher);
    assert.equal(bot.readState(projects.getProject("Weekly watch")).status, "active");
    process.env.MED_LIT_SCOPE = "bot";
    for (const call of [
      () => botManagement.sources(),
      () => botManagement.create("Other", c.runId, "0 5 * * *"),
      () => botManagement.manage("Weekly watch", "pause"),
    ]) {
      await assert.rejects(call(), valueError(/normal researcher chat/));
    }
  });

  test("test_question_changes_are_versioned_and_retries_keep_the_same_version", async () => {
    setUp();
    await create();
    const changedQuestion = { ...QUESTION, question: "How do language models help shared decisions?" };
    const result = await botManagement.manage("Weekly watch", "update", null, null, changedQuestion, null, null, null, true) as any;
    assert.equal(result.question.version, 2);
    const owner = projects.getProject("Weekly watch");
    assert.ok(bot.readState(owner).backfill);
    const repeat = await botManagement.manage("Weekly watch", "update", null, null, changedQuestion, null, null, null, true) as any;
    assert.equal(repeat.question.version, 2);
    await assert.rejects(botManagement.manage("Weekly watch", "update", null, null, null, [], null, null, true), valueError(/at least one/));
  });

  test("test_archived_bot_cannot_be_recreated_by_replaying_a_creation_call", async () => {
    setUp();
    await create();
    await botManagement.manage("Weekly watch", "archive", null, null, null, null, null, null, true);
    await assert.rejects(create(), valueError(/archived/));
  });
});
