/** The 0.6.0 rename: environment aliases, the deprecated shim, the viewer dispatch fix,
 *  the Work 0.5.7 → 0.6.0 upgrade and the legacy client migrations. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as cli from "../src/cli.ts";
import { VERSION } from "../src/version.ts";
import { installService, readState, serviceHooks } from "../src/local_service.ts";
import { configDir } from "../src/keys.ts";
import * as cliSetup from "../src/cli_setup.ts";
import { patch, useCase } from "./helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("EVIDENCE_REVIEW_* aliases normalize onto MED_LIT_* at startup", () => {
  const env: NodeJS.ProcessEnv = {
    EVIDENCE_REVIEW_CONFIG_DIR: "/tmp/config",
    EVIDENCE_REVIEW_STATE_DIR: "/tmp/state",
    EVIDENCE_REVIEW_PROJECTS_DIR: "/tmp/reviews",
    EVIDENCE_REVIEW_HEADLESS: "1",
    MED_LIT_CONFIG_DIR: "/old/config",
    EVIDENCE_REVIEW_DEBUG: "  ",
  };
  cli.normalizeEnvAliases(env);
  // A non-blank new name wins and is removed; the legacy name carries the value.
  assert.equal(env.MED_LIT_CONFIG_DIR, "/tmp/config");
  assert.equal(env.MED_LIT_STATE_DIR, "/tmp/state");
  assert.equal(env.MED_LIT_PROJECTS_DIR, "/tmp/reviews");
  assert.equal(env.MED_LIT_HEADLESS, "1");
  assert.equal("EVIDENCE_REVIEW_CONFIG_DIR" in env, false);
  assert.equal("EVIDENCE_REVIEW_STATE_DIR" in env, false);
  // A blank new name neither overwrites nor lingers.
  assert.equal(env.MED_LIT_DEBUG, undefined);
  assert.equal("EVIDENCE_REVIEW_DEBUG" in env, false);
  // Only the aliased suffixes are touched: scope and compact stay as they are.
  const frozen: NodeJS.ProcessEnv = {
    EVIDENCE_REVIEW_SCOPE: "bot",
    EVIDENCE_REVIEW_COMPACT: "1",
    MED_LIT_SCOPE: "keep",
    MED_LIT_COMPACT: "keep",
  };
  cli.normalizeEnvAliases(frozen);
  assert.deepEqual(frozen, {
    EVIDENCE_REVIEW_SCOPE: "bot",
    EVIDENCE_REVIEW_COMPACT: "1",
    MED_LIT_SCOPE: "keep",
    MED_LIT_COMPACT: "keep",
  });
  // Every exported alias is covered by the loop.
  for (const name of cli.ENV_ALIASES) {
    const one: NodeJS.ProcessEnv = { [`EVIDENCE_REVIEW_${name}`]: "x" };
    cli.normalizeEnvAliases(one);
    assert.equal(one[`MED_LIT_${name}`], "x", name);
    assert.equal(`EVIDENCE_REVIEW_${name}` in one, false, name);
  }
});

/** A stand-in evidence-review package: its server module prints the argv it was started with. */
function stubPackage(): string {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "evidence-review-shim-"));
  const server = path.join(tmp, "node_modules", "evidence-review", "server");
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(path.join(tmp, "node_modules", "evidence-review", "package.json"),
    JSON.stringify({ name: "evidence-review", version: VERSION, type: "module" }));
  fs.writeFileSync(path.join(server, "evidence-review.mjs"),
    "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  fs.cpSync(path.join(ROOT, "packages", "med-lit-mcp-shim", "bin"), path.join(tmp, "bin"), { recursive: true });
  return tmp;
}

function runShim(tmp: string, bin: string, args: string[]) {
  const result = spawnSync(process.execPath, [path.join(tmp, "bin", bin), ...args], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("the med-lit-mcp shim forwards every command to evidence-review", { skip: process.platform === "win32" }, () => {
  const tmp = stubPackage();
  // Not a terminal: machine-run forms stay completely silent.
  assert.deepEqual(JSON.parse(runShim(tmp, "med-lit-mcp.mjs", ["setup", "--email", "me@example.org"]).stdout),
    ["setup", "--email", "me@example.org"]);
  assert.equal(runShim(tmp, "med-lit-mcp.mjs", ["mcp"]).stderr, "");
  assert.equal(runShim(tmp, "med-lit-mcp.mjs", []).stderr, "");
  assert.equal(runShim(tmp, "med-lit-mcp.mjs", ["--version"]).stderr, "");
  // The viewer shim passes "viewer" exactly once, even when it is already there.
  assert.deepEqual(JSON.parse(runShim(tmp, "med-lit-viewer.mjs", ["--port", "8123"]).stdout), ["viewer", "--port", "8123"]);
  assert.deepEqual(JSON.parse(runShim(tmp, "med-lit-viewer.mjs", ["viewer", "--help"]).stdout), ["viewer", "--help"]);
});

test("the shim notice appears only on a terminal for the commands a person types", { skip: process.platform === "win32" }, () => {
  // A pseudo-terminal stands in for the person at the keyboard.
  const script = spawnSync("bash", ["-c", "command -v script"], { encoding: "utf8" });
  if (script.status !== 0) return; // No pty helper on this system.
  const tmp = stubPackage();
  // Linux script(1) runs a command string with -c; macOS script(1) has no -c and takes the
  // command as arguments after the typescript file. stdin stays off the pty: on macOS script(1)
  // fails on Node's piped stdin socket (tcgetattr/ioctl: Operation not supported on socket).
  const under = (bin: string, args: string) => {
    const argv = process.platform === "darwin"
      ? ["-q", "/dev/null", process.execPath, path.join(tmp, "bin", bin), ...args.split(" ")]
      : ["-qec", `${process.execPath} ${path.join(tmp, "bin", bin)} ${args}`, "/dev/null"];
    return spawnSync("script", argv, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).stdout ?? "";
  };
  assert.match(under("med-lit-mcp.mjs", "setup"), /now published as evidence-review/);
  assert.match(under("med-lit-mcp.mjs", "connect hermes"), /now published as evidence-review/);
  assert.match(under("med-lit-viewer.mjs", "--port 8123"), /now published as evidence-review/);
  // Machine-run forms never print, terminal or not.
  assert.doesNotMatch(under("med-lit-mcp.mjs", "mcp"), /now published as evidence-review/);
  assert.doesNotMatch(under("med-lit-mcp.mjs", "--version"), /now published as evidence-review/);
  assert.doesNotMatch(under("med-lit-mcp.mjs", "--check"), /now published as evidence-review/);
});

test("the evidence-review-viewer entry runs the viewer once, not twice", async () => {
  // run() prepends "viewer" only for the viewer wrapper's own name; a doubled "viewer"
  // would reach web.main as an unrecognized argument and exit 2.
  const argv = process.argv;
  const writes: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const exitCode = process.exitCode;
  process.stdout.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    process.argv = [process.execPath, path.join(ROOT, "server", "evidence-review-viewer.mjs"), "--help"];
    await cli.run();
    assert.equal(process.exitCode ?? 0, 0, `viewer exited ${process.exitCode}`);
    assert.match(writes.join(""), /^usage: evidence-review-viewer/);
    process.exitCode = exitCode;
    // The plain dispatcher keeps its own usage, without a "viewer" word.
    writes.length = 0;
    process.argv = [process.execPath, path.join(ROOT, "server", "evidence-review.mjs"), "--help"];
    await cli.run();
    assert.equal(process.exitCode ?? 0, 0);
    assert.match(writes.join(""), /^usage: evidence-review /);
  } finally {
    process.argv = argv;
    process.stdout.write = write;
    process.exitCode = exitCode;
  }
});

const c = useCase({ project: false });
const stateFile = () => path.join(configDir(), "work-service.json");

test("a Work installation written by 0.5.7 upgrades to 0.6.0 in place", async () => {
  process.env.XDG_CONFIG_HOME = path.join(c.root, "xdg");
  patch(c, serviceHooks, "platform", "linux");
  patch(c, serviceHooks, "command", () => {});
  patch(c, serviceHooks, "checkPort", async () => {});
  patch(c, serviceHooks, "ready", async () => true);
  patch(c, serviceHooks, "delay", async () => {});
  const dev = path.join(c.root, "checkout");
  fs.mkdirSync(path.join(dev, "server"), { recursive: true });
  fs.writeFileSync(path.join(dev, "server", "evidence-review.mjs"), "the 0.5.7 build");
  await installService("token", dev, () => {});
  const first = readState();
  assert.ok(first !== null, "the first install wrote a state file");
  assert.ok(first.entry.includes(path.join("work-server", VERSION + "-")), first.entry);
  assert.equal(fs.readFileSync(first.entry, "utf8"), "the 0.5.7 build");
  // Rewrite the installation as a 0.5.7 plugin would have left it.
  const older = first.entry.replace(VERSION + "-", "0.5.7-");
  fs.mkdirSync(path.dirname(older), { recursive: true });
  fs.copyFileSync(first.entry, older);
  fs.writeFileSync(stateFile(), JSON.stringify({ ...first, entry: older }));
  fs.rmSync(path.dirname(first.entry), { recursive: true, force: true });
  fs.writeFileSync(path.join(dev, "server", "evidence-review.mjs"), "the 0.6.0 build");
  await installService("token", dev, () => {});
  const upgraded = readState();
  assert.ok(upgraded !== null, "the upgrade wrote a state file");
  assert.ok(upgraded.entry.includes(path.join("work-server", VERSION + "-")), upgraded.entry);
  assert.notEqual(upgraded.entry, older);
  assert.equal(fs.readFileSync(upgraded.entry, "utf8"), "the 0.6.0 build");
  // An upgrade keeps the port the installation already uses.
  assert.equal(upgraded.port, first.port);
});

test("a 0.5.x checkout with the old bundle name still installs", async () => {
  process.env.XDG_CONFIG_HOME = path.join(c.root, "xdg");
  const dev = path.join(c.root, "old-checkout");
  fs.mkdirSync(path.join(dev, "server"), { recursive: true });
  fs.writeFileSync(path.join(dev, "server", "med-lit-mcp.mjs"), "an unbuilt 0.5.x checkout");
  // An unsupported platform is refused before anything is stopped or started.
  patch(c, serviceHooks, "platform", "android");
  await assert.rejects(() => installService("token", dev, () => {}), /Unsupported service platform/);
  // The old bundle basename is accepted and staged under the installed copy's name.
  patch(c, serviceHooks, "platform", "linux");
  patch(c, serviceHooks, "command", () => {});
  patch(c, serviceHooks, "checkPort", async () => {});
  patch(c, serviceHooks, "ready", async () => true);
  patch(c, serviceHooks, "delay", async () => {});
  await installService("token", dev, () => {});
  const state = readState();
  assert.ok(state !== null, "the install wrote a state file");
  assert.ok(state.entry.endsWith(path.join("med-lit-mcp.mjs")), state.entry);
  assert.equal(fs.readFileSync(state.entry, "utf8"), "an unbuilt 0.5.x checkout");
});

/** A console that never confirms: an existing registration, new or legacy, is kept. */
const noConsole = { assumeYes: true, confirm: async () => false } as any;
/** A console that always confirms; connect and --yes replace an existing registration. */
const yesConsole = { assumeYes: true, confirm: async () => true } as any;

test("Claude Code registration saves evidence-review first, then removes med-lit", async () => {
  const calls: string[][] = [];
  patch(c, cliSetup.hooks, "runCommand", async (args) => {
    calls.push([...args]);
    const result = { args, returncode: 0, stdout: "", stderr: "" };
    if (args[2] === "get" && args[3] === "evidence-review") return { ...result, returncode: 1 };
    return result; // "get med-lit" succeeds: the legacy entry is there.
  });
  const message = await cliSetup.registerClaudeCode("/opt/claude", ["/opt/node/bin/npx", "-y", `evidence-review@${VERSION}`, "mcp"], yesConsole);
  assert.match(message, /^registered with Claude Code/);
  assert.match(message, /Removed the legacy 'med-lit' entry\./);
  const add = calls.findIndex(args => args[2] === "add" && args[3] === "evidence-review");
  const remove = calls.findIndex(args => args[2] === "remove" && args[3] === "med-lit");
  assert.ok(add >= 0, "evidence-review was registered");
  assert.ok(remove > add, "med-lit is removed only after the new entry is saved");
});

test("Claude Code asks before replacing a legacy-only med-lit entry", async () => {
  const calls: string[][] = [];
  patch(c, cliSetup.hooks, "runCommand", async (args) => {
    calls.push([...args]);
    const result = { args, returncode: 0, stdout: "", stderr: "" };
    if (args[2] === "get" && args[3] === "evidence-review") return { ...result, returncode: 1 };
    return result; // "get med-lit" succeeds: the legacy entry is the only one.
  });
  const message = await cliSetup.registerClaudeCode("/opt/claude", ["/opt/node/bin/npx", "-y", `evidence-review@${VERSION}`, "mcp"], noConsole);
  assert.equal(message, "kept the existing Claude Code registration");
  // Only the two lookups ran: nothing was added and the legacy entry was not touched.
  assert.deepEqual(calls.map(args => args.slice(2, 4)), [["get", "evidence-review"], ["get", "med-lit"]]);
});

test("a failed legacy cleanup is a note, never a failed registration", async () => {
  patch(c, cliSetup.hooks, "runCommand", async (args) => {
    const result = { args, returncode: 0, stdout: "", stderr: "" };
    if (args[2] === "get" && args[3] === "evidence-review") return { ...result, returncode: 1 };
    if (args[2] === "remove" && args[3] === "med-lit") return { ...result, returncode: 1, stderr: "locked" };
    return result;
  });
  const message = await cliSetup.registerClaudeCode("/opt/claude", ["/opt/node/bin/npx", "-y", `evidence-review@${VERSION}`, "mcp"], yesConsole);
  assert.match(message, /^registered with Claude Code/);
  assert.match(message, /legacy 'med-lit' entry could not be removed/);
});

test("Hermes registration migrates the legacy med-lit entry after saving", async () => {
  const servers = new Set(["med-lit"]);
  patch(c, cliSetup.hooks, "runCommand", async (args) => {
    const result = { args, returncode: 0, stdout: "", stderr: "" };
    if (args[1] === "mcp" && args[2] === "add" && args[3] === "--help") return { ...result, returncode: 1 };
    if (args[1] === "mcp" && args[2] === "list") return { ...result, stdout: [...servers].join("\n") + "\n" };
    if (args[1] === "mcp" && args[2] === "add") { servers.add(args[3]); return { ...result, stdout: "Saved" }; }
    if (args[1] === "mcp" && args[2] === "remove") { servers.delete(args[3]); return result; }
    return result; // config set connect_timeout and anything else succeeds.
  });
  const message = await cliSetup.registerHermes("/opt/hermes", ["/opt/node/bin/npx", "-y", `evidence-review@${VERSION}`, "mcp"], yesConsole);
  assert.match(message, /^registered with Hermes/);
  assert.match(message, /Removed the legacy 'med-lit' entry\./);
  assert.deepEqual([...servers], ["evidence-review"]);
});

test("Hermes asks before replacing a legacy-only med-lit entry", async () => {
  const servers = new Set(["med-lit"]);
  patch(c, cliSetup.hooks, "runCommand", async (args) => {
    const result = { args, returncode: 0, stdout: "", stderr: "" };
    if (args[1] === "mcp" && args[2] === "list") return { ...result, stdout: [...servers].join("\n") + "\n" };
    if (args[1] === "mcp" && args[2] === "remove") { servers.delete(args[3]); return result; }
    return result;
  });
  const message = await cliSetup.registerHermes("/opt/hermes", ["/opt/node/bin/npx", "-y", `evidence-review@${VERSION}`, "mcp"], noConsole);
  assert.equal(message, "kept the existing Hermes registration");
  assert.deepEqual([...servers], ["med-lit"]);
});

test("Hermes unregister removes both the new and the legacy entry", async () => {
  const servers = new Set(["evidence-review", "med-lit"]);
  const removed: string[] = [];
  patch(c, cliSetup.hooks, "runCommand", async (args) => {
    const result = { args, returncode: 0, stdout: "", stderr: "" };
    if (args[1] === "mcp" && args[2] === "list") return { ...result, stdout: [...servers].join("\n") + "\n" };
    if (args[1] === "mcp" && args[2] === "remove") { servers.delete(args[3]); removed.push(args[3]); return result; }
    return result;
  });
  assert.equal(await cliSetup.unregisterHermes("/opt/hermes"), true);
  assert.deepEqual(removed.sort(), ["evidence-review", "med-lit"]);
  assert.equal(await cliSetup.unregisterHermes("/opt/hermes"), false);
});
