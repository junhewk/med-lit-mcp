import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { codexConfig } from "../src/clients.ts";
import { configDir } from "../src/keys.ts";
import { workRegistration } from "../src/local_registration.ts";
import { stopProcessTree } from "../src/platforms.ts";
import { useCase } from "./helpers.ts";

const c = useCase({ project: false });
function events() {
  const file = path.join(c.root, "events");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
}

// Each test server has its own process group. End the entire group on receipt of
// tools/list, as Windows Codex can do when it drops the MCP job.
async function discover(t: TestContext, launch: number, killAt = "") {
  const entry = path.join(c.root, "server", "evidence-review.mjs");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  if (!fs.existsSync(entry)) fs.writeFileSync(entry, "fake server");
  const preload = new URL("./fixtures/windows_offer.mts", import.meta.url);
  const child = spawn(process.execPath, ["src/main.ts", "mcp", "--compact"], {
    detached: process.platform !== "win32", windowsHide: true,
    env: {
      ...process.env, MED_LIT_HEADLESS: "1", MED_LIT_DESKTOP_PLUGIN: "1",
      NODE_OPTIONS: "--import=" + import.meta.resolve("tsx") + " --import=" + preload.href,
      OFFER_TEST_ROOT: c.root, LAUNCH_TIME: String(launch), KILL_AT: killAt,
      SystemRoot: process.env.SystemRoot || "C:\\Windows",
    },
  });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  const closed = once(child, "exit");
  let stopped = false;
  async function endJob() {
    if (stopped) return;
    stopped = true;
    if (child.pid && child.exitCode === null) {
      if (process.platform === "win32") stopProcessTree(child.pid);
      else process.kill(-child.pid, "SIGKILL");
    }
    await closed;
  }
  t.after(endJob);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  function send(id: number, method: string, params = {}) {
    child.stdin.write(JSON.stringify({ id, method, params, jsonrpc: "2.0" }) + "\n");
  }
  async function read() {
    const line = await lines.next();
    assert.ok(!line.done, errors);
    return JSON.parse(line.value);
  }
  send(1, "initialize", { clientInfo: { name: "codex-mcp-client", version: "1" } });
  assert.equal((await read()).id, 1);
  send(2, "tools/list");
  if (killAt) {
    send(3, "ping");
    assert.equal((await read()).id, 3);
    const until = Date.now() + 12_000;
    while (!events().includes(killAt) && Date.now() < until) await delay(20);
    assert.ok(events().includes(killAt), events().join(", ") + errors);
    return endJob;
  }
  const listing = await read();
  await endJob();
  assert.equal(listing.id, 2);
  assert.equal(listing.result.tools.length, 3);
  return endJob;
}

test("Windows listing survives through installation, registration and notice", { timeout: 30000 }, async t => {
  await discover(t, 1);
  assert.deepEqual(events(), ["origin", "install", "before-task", "after-task", "before-notice", "finished"]);
  assert.equal(workRegistration(), "managed");
  await discover(t, 2);
  assert.equal(events().filter(event => event === "origin").length, 1);
});

for (const at of ["before-task", "after-task", "before-notice"]) {
  test("Windows discovery recovers after a job kill at " + at, { timeout: 45000 }, async t => {
    const end = await discover(t, 1, at);
    assert.ok(fs.existsSync(path.join(configDir(), "work-service.json")));
    assert.equal(fs.existsSync(path.join(c.root, "fake-task")), at !== "before-task");
    const committed = at === "before-notice";
    assert.equal(fs.existsSync(codexConfig()), committed);
    // A second server must be able to list immediately while the first is held.
    await discover(t, 1);
    assert.equal(events().filter(step => step === "origin").length, 1);
    await end();
    await discover(t, 2);
    assert.equal(workRegistration(), "managed");
    assert.equal(events().filter(step => step === "install").length, committed ? 1 : 2);
    assert.equal(events().filter(step => step === "after-task").length, 1);
    if (!committed) assert.equal(events().at(-1), "finished");
  });
}
