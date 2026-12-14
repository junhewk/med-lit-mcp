/** med-lit-mcp connect / remove (new in the port): Codex and pi files in temporary homes; the upgrade from uvx. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import * as setup from "../src/cli_setup.ts";
import { main } from "../src/connect.ts";
import { VERSION } from "../src/version.ts";
import { capture } from "./capture.ts";
import { patch, useCase } from "./helpers.ts";

const c = useCase({ project: false });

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
  test("codex: replaces a 0.4.0 uvx registration and keeps the rest of config.toml", async () => {
    const npx = fakeNpx();
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    fs.writeFileSync(codexFile(), [
      "# my settings", 'model = "gpt-5"', "", "[mcp_servers.other]", 'command = "other"', "",
      "[mcp_servers.med-lit]", 'command = "/usr/local/bin/uvx"', 'args = ["med-lit-mcp"]', "startup_timeout_sec = 180", "",
    ].join("\n"));
    const result = await run("connect", "codex");
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /^Codex: registered/);
    assert.match(result.out, /say "Set up med-lit"/);
    assert.match(result.out, /remove codex/);
    const text = fs.readFileSync(codexFile(), "utf8");
    assert.ok(text.startsWith("# my settings\nmodel = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"other\"\n"), text);
    assert.ok(!text.includes("uvx"), text);
    assert.ok(text.includes(`"-y", "med-lit-mcp@${VERSION}", "mcp"`), text);
    assert.ok(text.includes(JSON.stringify(npx).slice(1, -1)) || text.includes(npx), text);
    // Connecting again changes nothing.
    const again = await run("connect", "codex");
    assert.equal(again.code, 0);
    assert.match(again.out, /^Codex: already registered/);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), text);
  });

  test("codex: remove takes only med-lit out, and says so when there is none", async () => {
    fakeNpx();
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    fs.writeFileSync(codexFile(), '[mcp_servers.other]\ncommand = "other"\n');
    assert.equal((await run("connect", "codex")).code, 0);
    const removed = await run("remove", "codex");
    assert.equal(removed.code, 0);
    assert.match(removed.out, /^Removed med-lit from Codex\. Saved settings, keys and reviews are kept\./);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), '[mcp_servers.other]\ncommand = "other"\n');
    const none = await run("remove", "codex");
    assert.equal(none.out, "Codex had no med-lit server.\n");
  });

  test("codex: remove spares an enabled plugin table and unrelated config around a stale uv registration", async () => {
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    // The original Work configuration had no blank lines between tables.
    const before = ['[plugins."med-lit@med-lit"]', "enabled = true"].join("\n") + "\n";
    const stale = ["[mcp_servers.med-lit]", 'command = "uv"', 'args = ["run", "--directory", "test", "med-lit-mcp", "mcp"]'].join("\n") + "\n";
    const after = ['[mcp_servers.other]', 'command = "other"', "# 한국어 리뷰 프로젝트용", 'cwd = "C:/사용자/문서/리뷰 폴더"'].join("\n") + "\n";
    fs.writeFileSync(codexFile(), before + stale + after);
    const removed = await run("remove", "codex");
    assert.equal(removed.code, 0, removed.err);
    assert.match(removed.out, /^Removed med-lit from Codex\. Saved settings, keys and reviews are kept\./);
    assert.equal(fs.readFileSync(codexFile(), "utf8"), before + after);
  });

  test("pi: replaces an earlier registration and removes it", async () => {
    fakeNpx();
    fs.mkdirSync(path.dirname(piFile()), { recursive: true });
    fs.writeFileSync(piFile(), JSON.stringify({ mcpServers: { "med-lit": { command: "uvx", args: ["med-lit-mcp"] }, other: { command: "x" } } }, null, 2));
    const result = await run("connect", "pi");
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /setup --terminal --no-register/);
    const written = JSON.parse(fs.readFileSync(piFile(), "utf8"));
    assert.deepEqual(written.mcpServers["med-lit"].args.slice(-3), ["-y", `med-lit-mcp@${VERSION}`, "mcp"]);
    assert.deepEqual(written.mcpServers.other, { command: "x" });
    assert.equal((await run("remove", "pi")).code, 0);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(piFile(), "utf8")).mcpServers), ["other"]);
  });

  test("hermes and claude-code need their programs; registration goes through setup's own", async () => {
    fakeNpx();
    patch(c, setup.hooks, "findHermes", () => null);
    const missing = await run("connect", "hermes");
    assert.equal(missing.code, 1);
    assert.equal(missing.err, "Hermes was not found. Install it before connecting med-lit.\n");
    assert.equal((await run("remove", "hermes")).out, "Hermes was not found; nothing to remove.\n");
    const calls: unknown[][] = [];
    patch(c, setup.hooks, "which", (name: string) => (name === "claude" ? "/opt/claude" : name === "npx" ? "/opt/node/bin/npx" : null));
    patch(c, setup.hooks, "registerClient", async (name: string, found: string, command: string[], console: setup.Console) => {
      calls.push([name, found, command.slice(-3), console.assumeYes]);
      return "registered with Claude Code (all projects); restart Claude Code sessions";
    });
    const result = await run("connect", "claude-code");
    assert.equal(result.code, 0);
    assert.deepEqual(calls, [["claude-code", "/opt/claude", ["-y", `med-lit-mcp@${VERSION}`, "mcp"], true]]);
    assert.match(result.out, /Start a new conversation in Claude Code, then say "Set up med-lit"/i);
  });

  test("--dev registers the checkout's build", async () => {
    const checkout = path.join(c.root, "checkout");
    assert.equal((await run("connect", "codex", "--dev", checkout)).code, 0);
    const text = fs.readFileSync(codexFile(), "utf8");
    assert.ok(text.includes(path.join(checkout, "server", "med-lit-mcp.mjs").replaceAll("\\", "\\\\")), text);
  });

  test("arguments are checked", async () => {
    assert.equal((await run("connect")).code, 2);
    const bad = await run("connect", "cursor");
    assert.equal(bad.code, 2);
    assert.match(bad.err, /invalid choice: 'cursor'/);
    assert.equal((await run("remove", "codex", "--dev", "x")).code, 2);
    const help = await run("connect", "--help");
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: med-lit-mcp connect AGENT/);
  });
});
