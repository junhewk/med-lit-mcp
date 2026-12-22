/** med-lit-mcp connect / remove (new in the port): Codex and pi files in temporary homes; the upgrade from uvx. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { describe, test } from "node:test";
import * as setup from "../src/cli_setup.ts";
import { parse } from "smol-toml";
import { readState, serviceHooks } from "../src/local_service.ts";
import { workRegistration } from "../src/local_registration.ts";
import { ValueError } from "../src/compat/py.ts";
import { instancePath, tokenPath } from "../src/local_token.ts";
import { main } from "../src/connect.ts";
import { configDir, readConfig } from "../src/keys.ts";
import { check } from "../src/server.ts";
import { VERSION } from "../src/version.ts";
import { capture } from "./capture.ts";
import { patch, useCase } from "./helpers.ts";

const c = useCase({ project: false });

/** The consent markers of the automatic setup (src/work_dialog.ts). */
const optOutFile = () => path.join(configDir(), "work-opt-out");
const promptedFile = () => path.join(configDir(), "work-prompted");

/** Run main, capturing what it prints. */
async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const { value, out, err } = await capture(() => main(argv));
  return { code: value, out, err };
}

/** A fake npx on a fake PATH: a plain file is enough, since connect only writes its path. */
function fakeNpx(): string {
  const bin = path.join(c.root, "node", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const npx = path.join(bin, process.platform === "win32" ? "npx.cmd" : "npx");
  fs.writeFileSync(npx, "#!/bin/sh\n", { mode: 0o755 });
  patch(c, setup.hooks, "which", (name: string) => (name === "npx" ? npx : null));
  return npx;
}

const codexFile = () => path.join(c.root, "codex", "config.toml");
const piFile = () => path.join(c.root, "pi-agent", "mcp.json");

describe("connect", () => {
  function fakeService() {
    const calls: string[] = [];
    process.env.XDG_CONFIG_HOME = path.join(c.root, "xdg");
    patch(c, serviceHooks, "command", (program, args) => { calls.push([program, ...args].join(" ")); });
    patch(c, serviceHooks, "delay", async () => {});
    patch(c, serviceHooks, "ready", async () => true);
    patch(c, serviceHooks, "checkPort", async () => {});
    const entry = path.join(c.root, "server", "evidence-review.mjs");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "first");
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    return { entry, calls };
  }

  test("codex: HTTP install, upgrade and removal preserve other bytes and never print the token", async () => {
    const { entry, calls } = fakeService();
    const original = '# 한국어  \r\n[plugins."med-lit@med-lit"]\r\nenabled = true';
    fs.writeFileSync(codexFile(), original);
    const connect = () => run("connect", "codex", "--dev", c.root);
    const result = await connect();
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /connected.*new Work chat/);
    assert.match(result.out, /node server\/evidence-review\.mjs remove codex/);
    const text = fs.readFileSync(codexFile(), "utf8");
    assert.ok(text.startsWith(original));
    const token = fs.readFileSync(tokenPath(), "utf8").trim();
    assert.ok(/^[a-f0-9]{64}$/.test(token));
    assert.ok(!(result.out + result.err + calls.join(" ")).includes(token));
    const server = (parse(text) as any).mcp_servers["med-lit"];
    assert.equal(server.url, "http://127.0.0.1:17853/mcp");
    assert.ok(server.http_headers.Authorization === "Bearer " + token);
    assert.equal(server.startup_timeout_sec, 180);
    assert.equal(server.tool_timeout_sec, 600);
    if (process.platform !== "win32") {
      for (const file of [tokenPath(), codexFile()]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    const count = calls.length;
    assert.ok(count > 0);
    assert.equal((await connect()).code, 0);
    assert.equal(calls.length, count);
    const installed = () => JSON.parse(fs.readFileSync(path.join(c.root, "config", "work-service.json"), "utf8"));
    assert.equal(installed().node, process.execPath);
    assert.equal(installed().port, 17853);
    assert.equal(fs.readFileSync(installed().entry, "utf8"), "first");
    fs.writeFileSync(entry, "second");
    assert.equal((await connect()).code, 0);
    assert.ok(calls.length > count);
    assert.equal(fs.readFileSync(installed().entry, "utf8"), "second");
    // An upgrade keeps the port the installation already uses.
    assert.equal(installed().port, 17853);
    assert.ok(fs.readFileSync(codexFile(), "utf8") === text);
    const removed = await run("remove", "codex");
    assert.equal(removed.code, 0, removed.err);
    assert.ok(!fs.existsSync(tokenPath()));
    assert.equal(fs.readFileSync(codexFile(), "utf8"), original);
    assert.equal((await run("remove", "codex")).out, "Codex had no Evidence Review server.\n");
  });

  test("the installer setup flag selects HTTP without a Codex CLI executable", async () => {
    const { calls } = fakeService();
    patch(c, setup.hooks, "which", () => null);
    const result = await capture(() => setup.main(["setup", "--local-http", "--client", "codex", "--dev", c.root]));
    assert.equal(result.value, 0, result.err);
    assert.ok(calls.length > 0);
    assert.ok(fs.readFileSync(codexFile(), "utf8").includes("http://127.0.0.1:17853/mcp"));
  });

  const serviceState = () => path.join(c.root, "config", "work-service.json");
  const connectDev = () => run("connect", "codex", "--dev", c.root);
  /** Windows gives every start a new task ID; everything else in the state must match. */
  const stable = (text: string) => ({ ...JSON.parse(text), taskId: undefined });
  const same = (a: string, b: string) => isDeepStrictEqual(stable(a), stable(b));
  /** Windows first asks whether the task exists. That query changes nothing. */
  const changes = (calls: string[]) => calls.filter(call => !call.includes("Task already exists"));

  test("setup --local-http --no-register saves settings without requiring npx", async () => {
    const { calls } = fakeService();
    patch(c, setup.hooks, "which", () => null);
    const result = await capture(() => setup.main(["setup", "--local-http", "--client", "codex",
      "--email", "test@example.org", "--yes", "--no-register"]));
    assert.equal(result.value, 0, result.err);
    assert.equal(calls.length, 0);
    assert.equal(readConfig().NCBI_EMAIL, "test@example.org");
    assert.ok(!fs.existsSync(tokenPath()) && !fs.existsSync(codexFile()));
  });

  test("an upgrade waits through shutdown and restores the working bundle on startup failure", async () => {
    const { entry, calls } = fakeService();
    assert.equal((await connectDev()).code, 0);
    const original = fs.readFileSync(serviceState(), "utf8");
    const config = fs.readFileSync(codexFile(), "utf8");
    const previous = JSON.parse(original);
    fs.writeFileSync(entry, "bad update");
    fs.writeFileSync(instancePath(), "old instance");
    let probes = 0;
    let resumed = false;
    patch(c, serviceHooks, "checkPort", async () => {
      if (++probes <= 110) throw new Error("still stopping");
    });
    patch(c, serviceHooks, "ready", async () => {
      resumed = same(fs.readFileSync(serviceState(), "utf8"), original);
      return resumed;
    });
    const initialCommands = calls.length;
    const result = await connectDev();
    assert.equal(result.code, 1);
    // The failure message names the port the state file records, not a constant.
    assert.match(result.err, /did not start on 127\.0\.0\.1:17853/);
    assert.ok(probes > 110 && resumed && calls.length > initialCommands);
    assert.deepEqual(stable(fs.readFileSync(serviceState(), "utf8")), stable(original));
    assert.equal(fs.readFileSync(previous.entry, "utf8"), "first");
    assert.equal(fs.readdirSync(path.dirname(path.dirname(previous.entry))).length, 1);
    assert.ok(fs.readFileSync(codexFile(), "utf8") === config);
    assert.ok(!fs.existsSync(instancePath()));
  });

  test("a port timeout after shutdown restarts the previous service", async () => {
    const { entry } = fakeService();
    assert.equal((await connectDev()).code, 0);
    const original = fs.readFileSync(serviceState(), "utf8");
    fs.writeFileSync(entry, "update");
    let attempts = 0;
    let restarted = false;
    patch(c, serviceHooks, "checkPort", async () => {
      attempts++;
      throw new ValueError("port busy");
    });
    patch(c, serviceHooks, "ready", async () => {
      restarted = same(fs.readFileSync(serviceState(), "utf8"), original);
      return restarted;
    });
    assert.match((await connectDev()).err, /Cannot bind 127\.0\.0\.1:17853, 18853, 19853, 27853/);
    assert.ok(attempts > 100 && restarted);
    assert.deepEqual(stable(fs.readFileSync(serviceState(), "utf8")), stable(original));
    assert.ok(fs.existsSync(tokenPath()));
  });

  test("a new installation binds the first free port", async () => {
    fakeService();
    assert.equal((await connectDev()).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(serviceState(), "utf8")).port, 17853);
    assert.ok(fs.readFileSync(codexFile(), "utf8").includes("http://127.0.0.1:17853/mcp"));
  });

  test("a busy first port moves the new installation to the next free port", async () => {
    fakeService();
    patch(c, serviceHooks, "checkPort", async (port: number) => {
      if (port === 17853) throw new ValueError("Cannot bind 127.0.0.1:17853.");
    });
    const result = await connectDev();
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(fs.readFileSync(serviceState(), "utf8")).port, 18853);
    assert.ok(fs.readFileSync(codexFile(), "utf8").includes("http://127.0.0.1:18853/mcp"));
  });

  test("a new installation fails when every port is busy", async () => {
    fakeService();
    const tried: number[] = [];
    patch(c, serviceHooks, "checkPort", async (port: number) => {
      tried.push(port);
      throw new ValueError("Cannot bind 127.0.0.1:" + port + ".");
    });
    const result = await connectDev();
    assert.equal(result.code, 1);
    // One error names every port that was tried.
    assert.match(result.err, /Cannot bind 127\.0\.0\.1:17853, 18853, 19853, 27853/);
    assert.deepEqual(tried, [17853, 18853, 19853, 27853]);
    assert.ok(!fs.existsSync(tokenPath()) && !fs.existsSync(codexFile()) && !fs.existsSync(serviceState()));
  });

  test("an old state without a port keeps 47853 on upgrade", async () => {
    const { entry } = fakeService();
    assert.equal((await connectDev()).code, 0);
    // Simulate an installation from before the state file recorded a port.
    const previous = JSON.parse(fs.readFileSync(serviceState(), "utf8"));
    fs.writeFileSync(serviceState(), JSON.stringify({ entry: previous.entry, node: previous.node, taskId: previous.taskId }));
    fs.writeFileSync(codexFile(), fs.readFileSync(codexFile(), "utf8").replace("17853", "47853"));
    fs.writeFileSync(entry, "update");
    const ports: number[] = [];
    patch(c, serviceHooks, "ready", async (_: string, port: number) => { ports.push(port); return true; });
    const result = await connectDev();
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(ports, [47853]);
    assert.equal(JSON.parse(fs.readFileSync(serviceState(), "utf8")).port, 47853);
    assert.ok(fs.readFileSync(codexFile(), "utf8").includes("http://127.0.0.1:47853/mcp"));
  });

  test("a plain reconnect on a legacy state keeps state and config unchanged", async () => {
    fakeService();
    assert.equal((await connectDev()).code, 0);
    // Simulate an installation from before the state file recorded a port.
    const previous = JSON.parse(fs.readFileSync(serviceState(), "utf8"));
    fs.writeFileSync(serviceState(), JSON.stringify({ entry: previous.entry, node: previous.node, taskId: previous.taskId }));
    const legacyState = fs.readFileSync(serviceState(), "utf8");
    fs.writeFileSync(codexFile(), fs.readFileSync(codexFile(), "utf8").replace("17853", "47853"));
    const config = fs.readFileSync(codexFile(), "utf8");
    const ports: number[] = [];
    patch(c, serviceHooks, "ready", async (_: string, port: number) => { ports.push(port); return true; });
    const result = await connectDev();
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(ports, [47853]);
    assert.equal(fs.readFileSync(serviceState(), "utf8"), legacyState);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), config);
  });

  test("an invalid port in the state file refuses connect and remove", async () => {
    fakeService();
    assert.equal((await connectDev()).code, 0);
    const previous = JSON.parse(fs.readFileSync(serviceState(), "utf8"));
    fs.writeFileSync(serviceState(), JSON.stringify({ ...previous, port: 12345 }));
    const config = fs.readFileSync(codexFile(), "utf8");
    const connected = await connectDev();
    assert.equal(connected.code, 1);
    assert.match(connected.err, /Invalid med-lit service state/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), config);
    const removed = await run("remove", "codex");
    assert.equal(removed.code, 1);
    assert.match(removed.err, /Invalid med-lit service state/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), config);
    // A refused removal leaves no opt-out behind.
    assert.ok(!fs.existsSync(optOutFile()) && !fs.existsSync(promptedFile()));
  });

  test("removal writes the opt-out only after validation, and a successful one keeps it", async () => {
    fakeService();
    // A foreign entry: refused, no opt-out, settings untouched.
    const foreign = '[mcp_servers.med-lit]\ncommand = "custom"\n';
    fs.writeFileSync(codexFile(), foreign);
    const refused = await run("remove", "codex");
    assert.equal(refused.code, 1);
    assert.match(refused.err, /unmanaged or edited/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), foreign);
    assert.ok(!fs.existsSync(optOutFile()) && !fs.existsSync(promptedFile()));
    // A valid installation, then a successful removal: the opt-out is written and sticks.
    // (The foreign entry above blocks connect too, so it goes first.)
    fs.writeFileSync(codexFile(), "");
    assert.equal((await connectDev()).code, 0);
    assert.equal((await run("remove", "codex")).code, 0);
    assert.ok(fs.existsSync(optOutFile()));
    assert.equal(workRegistration(), "absent");
    assert.equal(readState(), null);
  });

  test("an explicit connect clears the opt-out and the failure memory after validation", async () => {
    fakeService();
    fs.mkdirSync(configDir(), { recursive: true });
    // The old declined marker counts as an opt-out; the failure memory suppresses notices.
    fs.writeFileSync(promptedFile(), "declined\n");
    fs.writeFileSync(path.join(configDir(), "work-setup-failed"), "port-busy\n");
    assert.equal((await connectDev()).code, 0);
    assert.ok(!fs.existsSync(optOutFile()) && !fs.existsSync(promptedFile()));
    assert.ok(!fs.existsSync(path.join(configDir(), "work-setup-failed")));
  });

  test("a refused connect leaves the opt-out and the failure memory in place", async () => {
    fakeService();
    fs.mkdirSync(configDir(), { recursive: true });
    const foreign = '[mcp_servers.med-lit]\ncommand = "custom"\n';
    fs.writeFileSync(codexFile(), foreign);
    fs.writeFileSync(optOutFile(), "off\n");
    fs.writeFileSync(path.join(configDir(), "work-setup-failed"), "port-busy\n");
    const refused = await run("connect", "codex", "--dev", c.root);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /unmanaged or edited/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), foreign);
    assert.ok(fs.existsSync(optOutFile()));
    assert.ok(fs.existsSync(path.join(configDir(), "work-setup-failed")));
  });

  test("a failed upgrade keeps the port the state file records", async () => {
    const { entry } = fakeService();
    assert.equal((await connectDev()).code, 0);
    const original = fs.readFileSync(serviceState(), "utf8");
    const config = fs.readFileSync(codexFile(), "utf8");
    fs.writeFileSync(entry, "update");
    patch(c, serviceHooks, "checkPort", async () => { throw new ValueError("port busy"); });
    patch(c, serviceHooks, "ready", async () => false);
    const result = await connectDev();
    assert.equal(result.code, 1);
    assert.match(result.err, /Cannot bind 127\.0\.0\.1:17853, 18853, 19853, 27853/);
    assert.deepEqual(stable(fs.readFileSync(serviceState(), "utf8")), stable(original));
    assert.equal(fs.readFileSync(codexFile(), "utf8"), config);
  });

  /** The managed config.toml block, as connect codex writes it for one port. */
  const managedBlock = (token: string, port: number) => [
    "# Managed by med-lit-mcp connect codex",
    "[mcp_servers.med-lit]",
    'url = "http://127.0.0.1:' + port + '/mcp"',
    'http_headers = { Authorization = "Bearer ' + token + '" }',
    "startup_timeout_sec = 180",
    "tool_timeout_sec = 600",
    "# End med-lit-mcp",
    "",
  ].join("\n");

  for (const port of [17853, 18853, 19853, 27853, 47853]) {
    test("removal recognizes and removes the managed block on port " + port, async () => {
      fakeService();
      const token = "a".repeat(64);
      fs.mkdirSync(path.dirname(tokenPath()), { recursive: true });
      fs.writeFileSync(tokenPath(), token + "\n");
      fs.writeFileSync(codexFile(), "# keep me\n" + managedBlock(token, port));
      const result = await run("remove", "codex");
      assert.equal(result.code, 0, result.err);
      assert.equal(fs.readFileSync(codexFile(), "utf8"), "# keep me\n");
      assert.ok(!fs.existsSync(tokenPath()));
    });
  }

  test("a managed-looking block on an unknown port is not touched", async () => {
    fakeService();
    const token = "b".repeat(64);
    fs.mkdirSync(path.dirname(tokenPath()), { recursive: true });
    fs.writeFileSync(tokenPath(), token + "\n");
    const before = managedBlock(token, 12345);
    fs.writeFileSync(codexFile(), before);
    const connected = await run("connect", "codex", "--dev", c.root);
    assert.equal(connected.code, 1, connected.err);
    assert.match(connected.err, /unmanaged/);
    const removed = await run("remove", "codex");
    assert.equal(removed.code, 1, removed.err);
    assert.match(removed.err, /unmanaged/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), before);
    assert.ok(fs.existsSync(tokenPath()));
  });

  test("a lost state file moves an existing block to the new port", async () => {
    fakeService();
    const token = "a".repeat(64);
    fs.mkdirSync(path.dirname(tokenPath()), { recursive: true });
    fs.writeFileSync(tokenPath(), token + "\n");
    fs.writeFileSync(codexFile(), "# keep me\n" + managedBlock(token, 47853) + "# tail\n");
    // Without work-service.json this connects as a fresh installation.
    const result = await connectDev();
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(fs.readFileSync(serviceState(), "utf8")).port, 17853);
    const text = fs.readFileSync(codexFile(), "utf8");
    assert.ok(text.includes("http://127.0.0.1:17853/mcp") && !text.includes("47853"));
    assert.ok(text.includes("# keep me") && text.includes("# tail"));
  });

  test("an upgrade whose old port stays busy moves to the next free port", async () => {
    const { entry } = fakeService();
    assert.equal((await connectDev()).code, 0);
    patch(c, serviceHooks, "checkPort", async (port: number) => {
      if (port === 17853) throw new ValueError("Cannot bind 127.0.0.1:17853.");
    });
    fs.writeFileSync(entry, "update");
    const result = await connectDev();
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(fs.readFileSync(serviceState(), "utf8")).port, 18853);
    const text = fs.readFileSync(codexFile(), "utf8");
    assert.ok(text.includes("http://127.0.0.1:18853/mcp") && !text.includes("17853"));
  });

  test("an upgrade on a new port that never becomes ready restores the previous installation", async () => {
    const { entry } = fakeService();
    assert.equal((await connectDev()).code, 0);
    const original = fs.readFileSync(serviceState(), "utf8");
    const config = fs.readFileSync(codexFile(), "utf8");
    patch(c, serviceHooks, "checkPort", async (port: number) => {
      if (port === 17853) throw new ValueError("Cannot bind 127.0.0.1:17853.");
    });
    patch(c, serviceHooks, "ready", async () => false);
    fs.writeFileSync(entry, "update");
    const result = await connectDev();
    assert.equal(result.code, 1);
    assert.match(result.err, /previous login entry was restored/);
    assert.deepEqual(stable(fs.readFileSync(serviceState(), "utf8")), stable(original));
    assert.equal(fs.readFileSync(codexFile(), "utf8"), config);
  });

  test("an upgrade on the same port leaves config.toml byte-identical", async () => {
    const { entry } = fakeService();
    assert.equal((await connectDev()).code, 0);
    const before = fs.readFileSync(codexFile(), "utf8");
    fs.writeFileSync(entry, "update");
    assert.equal((await connectDev()).code, 0);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), before);
  });

  test("a Linux unit that never enabled cannot block the next installation", async () => {
    fakeService();
    patch(c, serviceHooks, "platform", "linux");
    const file = path.join(c.root, "xdg", "systemd", "user", "org.med-lit-mcp.work.service");
    const command = serviceHooks.command;
    const actions: string[] = [];
    patch(c, serviceHooks, "command", (program, args) => {
      assert.equal(program, "systemctl");
      actions.push(args[1]);
      if (args[1] === "enable" || args[1] === "disable") {
        assert.ok(fs.existsSync(file));
        throw new ValueError(args[1] + " failed");
      }
    });
    const failed = await connectDev();
    assert.equal(failed.code, 1);
    assert.match(failed.err, /enable failed/);
    assert.deepEqual(actions, ["daemon-reload", "enable", "stop", "disable", "daemon-reload"]);
    assert.ok(!fs.existsSync(file) && !fs.existsSync(serviceState()) && !fs.existsSync(tokenPath()));
    serviceHooks.command = command;
    assert.equal((await connectDev()).code, 0);
    assert.ok(fs.existsSync(file));
  });

  for (const missing of [false, true]) {
    test("busy port preserves the bind error with " + (missing ? "a missing bundle" : "an unready restored service"), async () => {
      const { entry, calls } = fakeService();
      patch(c, serviceHooks, "platform", "linux");
      assert.equal((await connectDev()).code, 0);
      const original = fs.readFileSync(serviceState(), "utf8");
      const previous = JSON.parse(original);
      fs.writeFileSync(entry, "update");
      calls.length = 0;
      if (missing) fs.unlinkSync(previous.entry);
      patch(c, serviceHooks, "checkPort", async () => { throw new ValueError("Cannot bind test port."); });
      patch(c, serviceHooks, "ready", async () => false);
      const result = await connectDev();
      assert.equal(result.code, 1);
      assert.match(result.err, /Cannot bind 127\.0\.0\.1:17853, 18853, 19853, 27853/);
      assert.deepEqual(stable(fs.readFileSync(serviceState(), "utf8")), stable(original));
      const unit = path.join(c.root, "xdg", "systemd", "user", "org.med-lit-mcp.work.service");
      if (missing) {
        assert.match(result.err, /previous .*bundle is missing/);
        assert.doesNotMatch(result.err, /login entry was restored/);
        assert.ok(!fs.existsSync(unit));
        assert.ok(!calls.some(command => command.includes("enable --now")));
      } else {
        assert.match(result.err, /previous login entry was restored.*port is free/);
        assert.ok(fs.readFileSync(unit, "utf8").includes(JSON.stringify(previous.entry)));
        assert.ok(calls.some(command => command.includes("enable --now")));
      }
    });
  }

  test("a concurrent config edit cancels registration and rolls back startup", async () => {
    fakeService();
    patch(c, serviceHooks, "ready", async () => {
      fs.writeFileSync(codexFile(), "# concurrent edit");
      return true;
    });
    assert.match((await connectDev()).err, /changed during setup/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), "# concurrent edit");
    assert.ok(!fs.existsSync(serviceState()) && !fs.existsSync(tokenPath()));
  });

  test("a failed stop leaves removal retryable", async () => {
    fakeService();
    assert.equal((await connectDev()).code, 0);
    const command = serviceHooks.command;
    patch(c, serviceHooks, "command", () => { throw new ValueError("stop failed"); });
    assert.match((await run("remove", "codex")).err, /stop failed/);
    assert.ok(fs.existsSync(tokenPath()) && fs.existsSync(serviceState()));
    assert.ok(fs.readFileSync(codexFile(), "utf8").includes("http://127.0.0.1:17853/mcp"));
    // The opt-out is written before anything stops, so the failed removal keeps it.
    assert.ok(fs.existsSync(optOutFile()));
    serviceHooks.command = command;
    assert.equal((await run("remove", "codex")).code, 0);
    assert.ok(!fs.existsSync(tokenPath()) && !fs.existsSync(serviceState()));
  });

  test("reconnecting repairs a removed Node.js executable", async () => {
    fakeService();
    assert.equal((await connectDev()).code, 0);
    const previous = JSON.parse(fs.readFileSync(serviceState(), "utf8"));
    fs.writeFileSync(serviceState(), JSON.stringify({ ...previous, node: path.join(c.root, "deleted-node") }));
    assert.match((await capture(() => check())).err, /Node.js executable is missing.*connect codex/);
    const repair = await connectDev();
    assert.equal(repair.code, 0, repair.err);
    assert.match(repair.out, /Node.js executable is missing/);
    assert.deepEqual(stable(fs.readFileSync(serviceState(), "utf8")), stable(JSON.stringify(previous)));
  });

  /** An unreleased fallback-mode installation whose recorded Node.js executable is gone:
   * the med-lit-start entry still names it, and a new bundle then triggers an upgrade. */
  async function missingNodeFallback() {
    const { entry } = fakeService();
    assert.equal((await connectDev()).code, 0);
    const state = JSON.parse(fs.readFileSync(serviceState(), "utf8"));
    const oldNode = path.join(c.root, "moved-node");
    fs.writeFileSync(serviceState(), JSON.stringify({ ...state, node: oldNode, startWithChatGPT: true }));
    fs.writeFileSync(codexFile(), fs.readFileSync(codexFile(), "utf8").replace("# End med-lit-mcp", [
      "[mcp_servers.med-lit-start]",
      "command = " + JSON.stringify(oldNode),
      "args = " + JSON.stringify([state.entry, "work-start", configDir()]),
      "startup_timeout_sec = 30",
      "# End med-lit-mcp",
    ].join("\n")));
    fs.writeFileSync(entry, "update");
    return { entry, state, oldNode };
  }

  /** The failed upgrade rolls back and repairs the service with the current Node.js. */
  async function failUpgrade(state: { entry: string }, oldNode: string) {
    patch(c, serviceHooks, "ready", async () => {
      return JSON.parse(fs.readFileSync(serviceState(), "utf8")).entry === state.entry;
    });
    const failed = await connectDev();
    assert.equal(failed.code, 1);
    assert.match(failed.err, /did not start/);
    // The repair keeps the service but records the command the entry still uses.
    assert.deepEqual(stable(fs.readFileSync(serviceState(), "utf8")),
      { ...state, node: process.execPath, startWithChatGPT: true, startNode: oldNode, taskId: undefined });
  }

  test("fallback mode: a failed upgrade with a missing Node.js still allows a reconnect", async () => {
    const { entry, state, oldNode } = await missingNodeFallback();
    await failUpgrade(state, oldNode);
    const repairedState = fs.readFileSync(serviceState(), "utf8");
    const config = fs.readFileSync(codexFile(), "utf8");
    // The same bundle again: a plain reconnect must recognize the repaired state.
    fs.writeFileSync(entry, "first");
    const result = await connectDev();
    assert.equal(result.code, 0, result.err);
    assert.equal(fs.readFileSync(serviceState(), "utf8"), repairedState);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), config);
  });

  test("fallback mode: a failed upgrade with a missing Node.js still allows removal", async () => {
    const { state, oldNode } = await missingNodeFallback();
    await failUpgrade(state, oldNode);
    const removed = await run("remove", "codex");
    assert.equal(removed.code, 0, removed.err);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), "");
    assert.ok(!fs.existsSync(tokenPath()) && !fs.existsSync(serviceState()));
  });

  test("a partial server copy is discarded before service commands run", async () => {
    const { calls } = fakeService();
    patch(c, fs, "copyFileSync", (_, to) => {
      fs.writeFileSync(to, "partial");
      throw Object.assign(new Error("out of space"), { code: "ENOSPC" });
    });
    assert.equal((await connectDev()).code, 1);
    assert.deepEqual(changes(calls), []);
    assert.deepEqual(fs.readdirSync(path.join(c.root, "config", "work-server")), []);
    assert.ok(!fs.existsSync(tokenPath()));
  });

  test("inline MCP tables need separate sections", async () => {
    const { calls } = fakeService();
    const original = 'mcp_servers = { other = { command = "x" } }\n';
    fs.writeFileSync(codexFile(), original);
    assert.match((await connectDev()).err, /inline table/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), original);
    assert.equal(calls.length, 0);
  });

  test("registration refuses a symlink without touching the target", { skip: process.platform === "win32" }, async () => {
    const { calls } = fakeService();
    const target = path.join(c.root, "original.toml");
    fs.writeFileSync(target, "# original");
    fs.symlinkSync(target, codexFile());
    assert.match((await connectDev()).err, /symbolic link/);
    assert.match((await run("remove", "codex")).err, /symbolic link/);
    assert.ok(fs.lstatSync(codexFile()).isSymbolicLink());
    assert.equal(fs.readFileSync(target, "utf8"), "# original");
    assert.equal(calls.length, 0);
  });

  test("codex: refuse foreign registrations and changes to the managed entry", async () => {
    const { calls } = fakeService();
    const before = '[mcp_servers.med-lit]\ncommand = "uvx"\nargs = ["med-lit-mcp"]\n';
    fs.writeFileSync(codexFile(), before);
    for (const action of ["connect", "remove"]) {
      const result = await run(action, "codex");
      assert.equal(result.code, 1);
      assert.match(result.err, /unmanaged/);
      assert.equal(fs.readFileSync(codexFile(), "utf8"), before);
    }
    assert.equal(calls.length, 0);
    fs.writeFileSync(codexFile(), "# custom\n");
    assert.equal((await run("connect", "codex", "--dev", c.root)).code, 0);
    const edited = fs.readFileSync(codexFile(), "utf8").replace("= 600", "= 601");
    fs.writeFileSync(codexFile(), edited);
    assert.equal((await run("remove", "codex")).code, 1);
    assert.ok(fs.readFileSync(codexFile(), "utf8") === edited);
  });

  test("codex: a failed service start leaves no new token or registration", async () => {
    fakeService();
    patch(c, serviceHooks, "checkPort", async () => { throw Object.assign(new Error("port in use"), { code: "EADDRINUSE" }); });
    const failure = await run("connect", "codex", "--dev", c.root);
    assert.equal(failure.code, 1);
    assert.ok(!fs.existsSync(tokenPath()));
    assert.ok(!fs.existsSync(codexFile()));
  });

  test("pi: replaces an earlier registration and removes it", async () => {
    fakeNpx();
    fs.mkdirSync(path.dirname(piFile()), { recursive: true });
    fs.writeFileSync(piFile(), JSON.stringify({ mcpServers: { "med-lit": { command: "uvx", args: ["med-lit-mcp"] }, other: { command: "x" } } }, null, 2));
    const result = await run("connect", "pi");
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /setup --terminal --no-register/);
    const written = JSON.parse(fs.readFileSync(piFile(), "utf8"));
    assert.deepEqual(written.mcpServers["evidence-review"].args.slice(-3), ["-y", `evidence-review@${VERSION}`, "mcp"]);
    assert.equal(written.mcpServers["med-lit"], undefined);
    assert.deepEqual(written.mcpServers.other, { command: "x" });
    assert.equal((await run("remove", "pi")).code, 0);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(piFile(), "utf8")).mcpServers), ["other"]);
  });

  test("hermes and claude-code need their programs; registration goes through setup's own", async () => {
    fakeNpx();
    patch(c, setup.hooks, "findHermes", () => null);
    const missing = await run("connect", "hermes");
    assert.equal(missing.code, 1);
    assert.equal(missing.err, "Hermes was not found. Install it before connecting Evidence Review.\n");
    assert.equal((await run("remove", "hermes")).out, "Hermes was not found; nothing to remove.\n");
    const calls: unknown[][] = [];
    patch(c, setup.hooks, "which", (name: string) => (name === "claude" ? "/opt/claude" : name === "npx" ? "/opt/node/bin/npx" : null));
    patch(c, setup.hooks, "registerClient", async (name: string, found: string, command: string[], console: setup.Console) => {
      calls.push([name, found, command.slice(-3), console.assumeYes]);
      return "registered with Claude Code (all projects); restart Claude Code sessions";
    });
    const result = await run("connect", "claude-code");
    assert.equal(result.code, 0);
    assert.deepEqual(calls, [["claude-code", "/opt/claude", ["-y", `evidence-review@${VERSION}`, "mcp"], true]]);
    assert.match(result.out, /Start a new conversation in Claude Code, then say "Set up Evidence Review"/i);
  });

  test("arguments are checked", async () => {
    assert.equal((await run("connect")).code, 2);
    const bad = await run("connect", "cursor");
    assert.equal(bad.code, 2);
    assert.match(bad.err, /invalid choice: 'cursor'/);
    assert.equal((await run("remove", "codex", "--dev", "x")).code, 2);
    const help = await run("connect", "--help");
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: evidence-review connect AGENT/);
  });
});
