import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { instancePath, NEW_PORTS, tokenPath } from "../src/local_token.ts";
import { request } from "node:http";
import { configDir } from "../src/keys.ts";
import { test, type TestContext } from "node:test";
import { listen, main } from "../src/mcp/http.ts";
import { definition } from "../src/server.ts";
import { useCase } from "./helpers.ts";

useCase({ project: false });

async function fixture(t: TestContext, options: Parameters<typeof listen>[3] = {}, token = randomBytes(32).toString("hex")) {
  const def = definition();
  def.toolHandlers = { ...def.toolHandlers,
    next_screening_batch: async (_, ctx) => ({ client: ctx.client, instructions: "first", items: [] }),
    list_projects: async () => ({ data: "x".repeat(50000) }),
  };
  const server = await listen(token, 0, def, options);
  t.after(() => { server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  assert.equal(address.address, "127.0.0.1");
  const port = address.port;
  function send(body: unknown, headers: Record<string, string> = {}, method = "POST") {
    return new Promise<{ status: number; id: string; instance?: string; body: any }>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port, path: "/mcp", method,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({
          instance: res.headers["x-med-lit-instance"] as string,
          status: res.statusCode!, id: String(res.headers["mcp-session-id"]), body: text ? JSON.parse(text) : null,
        }));
      });
      req.on("error", reject);
      req.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  }
  async function init(name: string) {
    const r = await send({ jsonrpc: "2.0", method: "initialize", id: 1,
      params: { protocolVersion: "2025-06-18", clientInfo: { name, version: "2" } } }, { Host: "localhost:" + port });
    assert.equal(r.status, 200);
    assert.equal(r.body.result.protocolVersion, "2025-06-18");
    assert.match(r.id, /^[a-f0-9]{64}$/);
    return { "Mcp-Session-Id": r.id, "Mcp-Protocol-Version": "2025-06-18" };
  }
  return { send, init, port, server };
}

test("HTTP requires authorization, a local Host with the right port and no Origin", async t => {
  const { send, port } = await fixture(t);
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal((await send("", { Authorization: "" }, method)).status, 401);
    assert.equal((await send("", { Authorization: "Bearer " + "0".repeat(64) }, method)).status, 401);
    assert.equal((await send("", { Origin: "http://localhost:" + port }, method)).status, 403);
    assert.equal((await send("", { Host: "untrusted.example:" + port }, method)).status, 403);
    assert.equal((await send("", { Host: "127.0.0.1:1" }, method)).status, 403);
  }
  assert.equal((await send("", {}, "GET")).status, 405);
  assert.equal((await send("{}", { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await send("{")).status, 400);
  assert.equal((await send("x".repeat(8 * 1024 * 1024 + 1))).status, 413);
  await assert.rejects(listen("dummy", port), /port/);
});

test("concurrent clients negotiate separate sessions, rule history and cursors", async t => {
  const { send, init } = await fixture(t);
  const [a, b] = await Promise.all([init("A"), init("B")]);
  assert.notEqual(a["Mcp-Session-Id"], b["Mcp-Session-Id"]);
  assert.equal((await send({ jsonrpc: "2.0", method: "notifications/initialized" }, a)).status, 202);
  const list = { jsonrpc: "2.0", method: "tools/list", id: 2 };
  assert.equal((await send(list)).status, 400);
  assert.equal((await send(list, { ...b, "Mcp-Protocol-Version": "unknown" })).status, 400);
  assert.equal((await send(list, a)).body.result.tools.length, 3);
  async function tool(headers: typeof a, name: string, action: string, args: object) {
    const { body } = await send({ jsonrpc: "2.0", method: "tools/call", id: 3,
      params: { name, arguments: { action, args } } }, headers);
    return JSON.parse(body.result.content[0].text);
  }
  const batch = (session: typeof a) => tool(session, "med_lit_run", "next_screening_batch", { run_id: "a".repeat(32) });
  assert.equal((await batch(a)).instructions, "first");
  const [again, first] = await Promise.all([batch(a), batch(b)]);
  assert.equal(again.client, "A 2");
  assert.equal(first.client, "B 2");
  assert.equal(first.instructions, "first");
  assert.equal(again.instructions, "first");
  const { cursor } = await tool(a, "med_lit_read", "list_projects", {});
  assert.ok(cursor);
  assert.match((await tool(b, "med_lit_read", "list_projects", { cursor })).error, /cursor/);
  assert.ok((await tool(a, "med_lit_read", "list_projects", { cursor })).fragment);
  assert.equal((await send("", a, "DELETE")).status, 200);
  assert.equal((await send(list, a)).status, 404);
  assert.equal((await send(list, b)).status, 200);
});

test("instance changes on restart and sessions expire and release capacity", async t => {
  let clock = 100;
  const token = randomBytes(32).toString("hex");
  const options = { publishInstance: true, now: () => clock, idleMs: 50, maxSessions: 1 };
  const first = await fixture(t, options, token);
  const probe = await first.send("", { Authorization: "" }, "GET");
  assert.equal(probe.status, 401);
  assert.match(probe.instance!, /^[a-f0-9]{32}$/);
  assert.equal(probe.instance, fs.readFileSync(instancePath(), "utf8"));
  if (process.platform !== "win32") assert.equal(fs.statSync(instancePath()).mode & 0o777, 0o600);
  const a = await first.init("first");
  assert.equal((await first.send({ jsonrpc: "2.0", method: "initialize", id: 1 })).status, 503);
  const list = { jsonrpc: "2.0", method: "tools/list", id: 2 };
  clock += 51;
  assert.equal((await first.send(list, a)).status, 404);
  const b = await first.init("second");
  await new Promise<void>(resolve => first.server.close(() => resolve()));
  const restarted = await fixture(t, options, token);
  assert.notEqual(fs.readFileSync(instancePath(), "utf8"), probe.instance);
  assert.equal((await restarted.send(list, b)).status, 404);
  assert.equal((await restarted.send(list, await restarted.init("third"))).status, 200);
});

test("serve listens on the port recorded in work-service.json", async t => {
  const directory = configDir();
  fs.mkdirSync(directory, { recursive: true });
  const token = randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath(), token + "\n");
  let port = 0;
  for (const candidate of NEW_PORTS) {
    const probe = net.createServer();
    const free = await new Promise<boolean>(resolve => {
      probe.once("error", () => resolve(false));
      probe.listen(candidate, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (free) { port = candidate; break; }
  }
  if (!port) return t.skip("every known port is busy");
  fs.writeFileSync(path.join(directory, "work-service.json"), JSON.stringify({
    entry: path.join(directory, "work-server", "med-lit-mcp.mjs"), node: process.execPath, port,
  }));
  // In-process listener only; never the installed service.
  const done = main([]);
  t.after(() => { process.emit("SIGINT"); return done; });
  const ask = () => new Promise<{ status?: number; instance?: string }>(resolve => {
    const req = request({ hostname: "127.0.0.1", port, path: "/mcp", method: "GET" }, res => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, instance: res.headers["x-med-lit-instance"] as string }));
    });
    req.on("error", () => resolve({}));
    req.end();
  });
  let answer: { status?: number; instance?: string } = {};
  for (let attempt = 0; attempt < 250; attempt++) {
    answer = await ask();
    if (answer.status === 401 && fs.existsSync(instancePath())) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(answer.status, 401);
  assert.match(answer.instance!, /^[a-f0-9]{32}$/);
  assert.equal(answer.instance, fs.readFileSync(instancePath(), "utf8"));
  process.emit("SIGINT");
  assert.equal(await done, 0);
});
