/** Every place the release version is pinned agrees (scripts/version.mts sets them all). */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/version.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

test("the local med-lit skill is bundled only for Codex and ChatGPT", () => {
  const plugin = "plugins/med-lit";
  const codex = json(`${plugin}/.codex-plugin/plugin.json`);
  assert.equal(codex.requires_local_executor, true);
  assert.equal(codex.skills, "./.codex-plugin/skills/");
  const skill = path.join(ROOT, plugin, codex.skills, "med-lit", "SKILL.md");
  const instructions = fs.readFileSync(skill, "utf8");
  assert.match(instructions, /^---\r?\nname: med-lit\r?\ndescription: .+\r?\n---/);
  for (const rule of [
    "tool search", 'med_lit_read(action="med_lit_settings"', 'med_lit_settings(action="status")', "still missing, stop", "Do not substitute web search",
    "improvise a review", "ask for email or keys", "reinstall", "user's language", "Do not assume which",
    "connected", "local service", "new Work chat", "Codex CLI",
  ]) assert.ok(instructions.includes(rule), rule);
  assert.equal(fs.existsSync(path.join(ROOT, plugin, "skills")), false);
  assert.equal(json(`${plugin}/.claude-plugin/plugin.json`).skills, undefined);
});

test("ChatGPT setup and the Windows installer finish with the local route", () => {
  const page = fs.readFileSync(path.join(ROOT, "src/setup/index.html"), "utf8");
  assert.match(page, /keep this computer connected.*new Work chat/);
  const windows = fs.readFileSync(path.join(ROOT, "scripts/install-windows.ps1"), "utf8");
  assert.match(windows, /--local-http/);
  assert.match(windows, /if \(\$ChatGPT\) \{\s+Write-Output 'Done\..*connected.*new Work chat/);
});

test("the version is the same everywhere", () => {
  assert.equal(json("package.json").version, VERSION);
  const claude = json("plugins/med-lit/.claude-plugin/plugin.json");
  assert.equal(claude.version, VERSION);
  assert.deepEqual(claude.mcpServers["med-lit"].args, ["-y", `med-lit-mcp@${VERSION}`, "mcp"]);
  assert.equal(json("plugins/med-lit/.codex-plugin/plugin.json").version, VERSION);
  const codexMcp = json("plugins/med-lit/.codex-plugin/mcp.json").mcpServers["med-lit"];
  // The Codex plugin carries the server; the marketplace installs it from this repository.
  assert.equal(codexMcp.command, "node");
  assert.deepEqual(codexMcp.args, ["server/med-lit-mcp.mjs", "mcp", "--compact"]);
  assert.deepEqual(codexMcp.env, { MED_LIT_DESKTOP_PLUGIN: "1" });
  assert.ok(fs.readFileSync(path.join(ROOT, "plugins/med-lit/server/med-lit-mcp.mjs"), "utf8").includes(`VERSION = "${VERSION}"`),
    "run build:codex-plugin after version:set");
  assert.equal(claude.mcpServers["med-lit"].env?.MED_LIT_COMPACT, undefined);
  // The configured service hides the plugin's own med-lit entry, so updates have a separate one.
  const update = json("plugins/med-lit/.codex-plugin/mcp.json").mcpServers["med-lit-update"];
  assert.deepEqual(update.args, ["server/med-lit-mcp.mjs", "work-update"]);
  for (const key of ["command", "cwd", "env", "env_vars", "startup_timeout_sec"]) assert.deepEqual(update[key], codexMcp[key]);
  // Codex resolves "." to the installed plugin folder.
  assert.equal(codexMcp.cwd, ".");
  // The unattended guards need these to reach the server.
  for (const name of ["MED_LIT_CONFIG_DIR", "MED_LIT_STATE_DIR", "XDG_DATA_HOME", "CODEX_HOME", "CI", "SSH_CONNECTION", "HEADLESS"]) assert.ok(codexMcp.env_vars.includes(name), name);
  for (const file of ["README.md", "docs/setup.md", "docs/installation.md", "docs/bots.md", "docs/pi.md", "scripts/install.sh", "scripts/install-windows.ps1"]) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    for (const [pin, version] of text.matchAll(/med-lit-mcp@v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)) {
      assert.equal(version, VERSION, `${file}: ${pin}`);
    }
  }
});
