/** Optional integration test. MED_LIT_TEST_CODEX must point to a Codex with exec-server support. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { listen } from "../src/mcp/http.ts";
import * as onboarding from "../src/onboarding.ts";
import { dialogHooks } from "../src/work_dialog.ts";
import { patch, useCase } from "./helpers.ts";

const c = useCase({ project: false });
const codex = process.env.MED_LIT_TEST_CODEX;

test("Work executor discovers one compact HTTP server and calls settings on its first thread", {
  skip: !codex, timeout: 45_000,
}, async t => {
  const token = randomBytes(32).toString("hex");
  const server = await listen(token, 0);
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const machine = path.join(c.root, "machine");
  const coordinator = path.join(c.root, "coordinator");
  fs.mkdirSync(machine);
  fs.mkdirSync(coordinator);
  fs.writeFileSync(path.join(machine, "config.toml"), [
    "[mcp_servers.med-lit]",
    'url = "http://127.0.0.1:' + address.port + '/mcp"',
    'http_headers = { Authorization = "Bearer ' + token + '" }',
    "",
  ].join("\n"), { mode: 0o600 });

  const options = (home: string) => ({
    cwd: home, timeout: 40_000,
    env: { HOME: home, USERPROFILE: home, CODEX_HOME: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  const executor = spawn(codex!, ["exec-server", "--listen", "ws://127.0.0.1:0"], {
    ...options(machine), stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { executor.kill(); });
  const url = await new Promise<string>((resolve, reject) => {
    for (const input of [executor.stdout, executor.stderr]) {
      createInterface({ input }).on("line", line => {
        const match = line.match(/ws:\/\/127\.0\.0\.1:\d+/);
        if (match) resolve(match[0]);
      });
    }
    executor.once("error", reject);
    executor.once("exit", () => reject(new Error("Executor exited before listening")));
  });
  const app = spawn(codex!, ["app-server"], { ...options(coordinator), stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => { app.kill(); });
  const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method: string, params: object) {
    app.stdin.write(JSON.stringify({ id: ++id, method, params }) + "\n");
    while (true) {
      const line = await lines.next();
      if (line.done) throw new Error("app-server closed during " + method);
      const message = JSON.parse(line.value);
      if (message.id !== id) continue;
      if (message.error) throw new Error(method + " failed");
      return message.result;
    }
  }
  await rpc("initialize", { clientInfo: { name: "med-lit-test", version: "1" }, capabilities: { experimentalApi: true } });
  app.stdin.write('{"method":"initialized"}\n');
  await rpc("environment/add", { environmentId: "machine", execServerUrl: url });
  const { thread } = await rpc("thread/start", {
    cwd: coordinator, ephemeral: true, environments: [{ environmentId: "machine", cwd: machine }],
  });
  const { data } = await rpc("mcpServerStatus/list", { threadId: thread.id });
  const servers = data.filter((item: { name: string }) => item.name.includes("med-lit"));
  assert.equal(servers.length, 1);
  assert.deepEqual(Object.keys(servers[0].tools).sort(), ["med_lit_bot", "med_lit_read", "med_lit_run"]);
  const response = await rpc("mcpServer/tool/call", {
    threadId: thread.id, server: "med-lit", tool: "med_lit_read",
    arguments: { action: "med_lit_settings", args: { action: "status" } },
  });
  assert.equal(response.isError, false);
  assert.equal(typeof JSON.parse(response.content[0].text).email_configured, "boolean");

  let formUrl: URL | undefined;
  patch(c, onboarding.hooks, "openBrowser", async url => { formUrl = new URL(url); return true; });
  process.env.MED_LIT_CLIENT = "chatgpt";
  delete process.env.NCBI_EMAIL;
  const runSettings = (action: string) => rpc("mcpServer/tool/call", {
    threadId: thread.id, server: "med-lit", tool: "med_lit_run",
    arguments: { action: "med_lit_settings", args: { action } },
  });
  const opened = await runSettings("open");
  assert.ok(formUrl && !JSON.stringify(opened).includes(formUrl.hash.slice(1)));
  assert.equal(JSON.parse(opened.content[0].text).form, "open");
  const headers = { "Content-Type": "application/json", "X-Med-Lit-Token": formUrl.hash.slice(1) };
  const saved = await fetch(formUrl.origin + "/api/save", {
    method: "POST", headers, body: JSON.stringify({
      email: "contact@example.org", folder: path.join(c.root, "reviews"),
      keys: { scopus: { action: "set", value: "test-only-key" } },
    }),
  });
  assert.equal(saved.status, 200);
  assert.ok((await saved.json() as { complete: boolean }).complete);
  const status = await runSettings("status");
  const settings = JSON.parse(status.content[0].text);
  assert.ok(settings.email_configured && settings.providers.scopus);
  assert.doesNotMatch(JSON.stringify(status), /test-only-key|contact@example/);

  let requested = "";
  patch(c, dialogHooks, "launch", request => {
    requested = request;
    server.close();
  });
  const removal = await runSettings("turn_off");
  assert.equal(removal.isError, false, removal.content[0].text);
  assert.equal(JSON.parse(removal.content[0].text).ask_researcher, true);
  assert.equal(requested, "turn_off");
});
