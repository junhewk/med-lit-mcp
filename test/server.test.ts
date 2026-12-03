/** tests/test_server.py: StdioTests (ServerToolTests are added with the search fakes). */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as config from "../src/config.ts";
import { VERSION } from "../src/version.ts";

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
        assert.equal(listed.tools.length, 42);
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
    assert.equal(names.size, 28);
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
      assert.deepEqual([report.database_schema, report.ncbi_email, report.tools], [2, false, 42]);
      assert.deepEqual(report.projects, []);
      assert.deepEqual(report.stages, ["search", "screening", "fetch", "wiki"]);
      assert.ok(completed.stderr.includes("NCBI_EMAIL"));
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});
