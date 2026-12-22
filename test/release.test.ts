/** Every place the release version is pinned agrees (scripts/version.mts sets them all). */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/version.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

const SKILL_RULES = [
  "tool search", 'med_lit_read(action="med_lit_settings"', 'med_lit_settings(action="status")', "still missing, stop", "Do not substitute web search",
  "improvise a review", "ask for email or keys", "reinstall", "user's language", "Do not assume which",
  "connected", "local service", "new Work chat", "Codex CLI",
];

test("the Evidence Review skill is bundled for Codex and ChatGPT", () => {
  const plugin = "plugins/evidence-review";
  const codex = json(`${plugin}/.codex-plugin/plugin.json`);
  assert.equal(codex.name, "evidence-review");
  assert.equal(codex.requires_local_executor, true);
  assert.equal(codex.skills, "./.codex-plugin/skills/");
  const skill = path.join(ROOT, plugin, codex.skills, "evidence-review", "SKILL.md");
  const instructions = fs.readFileSync(skill, "utf8");
  assert.match(instructions, /^---\r?\nname: evidence-review\r?\ndescription: .+\r?\n---/);
  for (const rule of SKILL_RULES) assert.ok(instructions.includes(rule), rule);
  assert.equal(fs.existsSync(path.join(ROOT, plugin, "skills")), false);
  assert.equal(json(`${plugin}/.claude-plugin/plugin.json`).skills, undefined);
});

test("the med-lit bridge skill keeps its name and rules for 0.5.x installs", () => {
  const plugin = "plugins/med-lit";
  const codex = json(`${plugin}/.codex-plugin/plugin.json`);
  assert.equal(codex.name, "med-lit");
  assert.equal(codex.requires_local_executor, true);
  const skill = path.join(ROOT, plugin, ".codex-plugin", "skills", "med-lit", "SKILL.md");
  const instructions = fs.readFileSync(skill, "utf8");
  assert.match(instructions, /^---\r?\nname: med-lit\r?\ndescription: .+\r?\n---/);
  for (const rule of SKILL_RULES) assert.ok(instructions.includes(rule), rule);
  // The bridge no longer ships a Claude plugin; the marketplace renames med-lit to evidence-review.
  assert.equal(fs.existsSync(path.join(ROOT, plugin, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(ROOT, plugin, "skills")), false);
});

test("the marketplaces keep the med-lit name and carry both plugins", () => {
  const agents = json(".agents/plugins/marketplace.json");
  assert.equal(agents.name, "med-lit");
  assert.equal(agents.interface.displayName, "Evidence Review");
  const byName = new Map<string, any>(agents.plugins.map((item: any) => [item.name, item]));
  assert.equal(byName.get("evidence-review").policy.installation, "AVAILABLE");
  assert.equal(byName.get("med-lit").policy.installation, "NOT_AVAILABLE");
  const claude = json(".claude-plugin/marketplace.json");
  assert.equal(claude.name, "med-lit");
  assert.deepEqual(claude.renames, { "med-lit": "evidence-review" });
  assert.deepEqual(claude.plugins.map((item: any) => item.name), ["evidence-review"]);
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
  // The deprecated shim forwards to the renamed package and pins it.
  const shim = json("packages/med-lit-mcp-shim/package.json");
  assert.equal(shim.name, "med-lit-mcp");
  assert.equal(shim.version, VERSION);
  assert.equal(shim.dependencies["evidence-review"], VERSION);
  const claude = json("plugins/evidence-review/.claude-plugin/plugin.json");
  assert.equal(claude.version, VERSION);
  assert.deepEqual(claude.mcpServers["evidence-review"].args, ["-y", `evidence-review@${VERSION}`, "mcp"]);
  assert.equal(json("plugins/evidence-review/.codex-plugin/plugin.json").version, VERSION);
  assert.equal(json("plugins/med-lit/.codex-plugin/plugin.json").version, VERSION);
  // The Codex server key stays "med-lit" (frozen): existing installs update in place.
  const evidenceMcp = json("plugins/evidence-review/.codex-plugin/mcp.json").mcpServers;
  assert.deepEqual(Object.keys(evidenceMcp), ["med-lit", "evidence-review-update"]);
  const codexMcp = evidenceMcp["med-lit"];
  assert.equal(codexMcp.command, "node");
  assert.deepEqual(codexMcp.args, ["server/evidence-review.mjs", "mcp", "--compact"]);
  assert.deepEqual(codexMcp.env, { MED_LIT_DESKTOP_PLUGIN: "1" });
  for (const plugin of ["plugins/evidence-review", "plugins/med-lit"]) {
    assert.ok(fs.readFileSync(path.join(ROOT, plugin, "server/evidence-review.mjs"), "utf8").includes(`VERSION = "${VERSION}"`),
      `run build:codex-plugin after version:set (${plugin})`);
  }
  assert.equal(claude.mcpServers["evidence-review"].env?.MED_LIT_COMPACT, undefined);
  // The configured service hides the plugin's own entry, so updates have a separate one.
  const update = evidenceMcp["evidence-review-update"];
  assert.deepEqual(update.args, ["server/evidence-review.mjs", "work-update"]);
  for (const key of ["command", "cwd", "env", "env_vars", "startup_timeout_sec"]) assert.deepEqual(update[key], codexMcp[key]);
  // Codex resolves "." to the installed plugin folder.
  assert.equal(codexMcp.cwd, ".");
  // The unattended guards need these to reach the server, under both environment names.
  for (const name of ["MED_LIT_CONFIG_DIR", "MED_LIT_STATE_DIR", "EVIDENCE_REVIEW_CONFIG_DIR", "EVIDENCE_REVIEW_STATE_DIR",
    "XDG_DATA_HOME", "CODEX_HOME", "CI", "SSH_CONNECTION", "HEADLESS"]) assert.ok(codexMcp.env_vars.includes(name), name);
  // The legacy bridge carries the same build under the frozen names, so 0.5.x installs update in place.
  const bridge = json("plugins/med-lit/.codex-plugin/mcp.json").mcpServers;
  assert.deepEqual(Object.keys(bridge), ["med-lit", "med-lit-update"]);
  assert.equal(bridge["med-lit"].command, "node");
  assert.deepEqual(bridge["med-lit"].args, ["server/evidence-review.mjs", "mcp", "--compact"]);
  assert.deepEqual(bridge["med-lit"].env, { MED_LIT_DESKTOP_PLUGIN: "1" });
  assert.equal(bridge["med-lit"].cwd, ".");
  for (const name of ["MED_LIT_CONFIG_DIR", "EVIDENCE_REVIEW_CONFIG_DIR", "MED_LIT_STATE_DIR", "EVIDENCE_REVIEW_STATE_DIR",
    "XDG_DATA_HOME", "CODEX_HOME", "CI", "SSH_CONNECTION", "HEADLESS"]) assert.ok(bridge["med-lit"].env_vars.includes(name), name);
  assert.deepEqual(bridge["med-lit-update"].args, ["server/evidence-review.mjs", "work-update"]);
  for (const key of ["command", "cwd", "env", "env_vars", "startup_timeout_sec"]) assert.deepEqual(bridge["med-lit-update"][key], bridge["med-lit"][key]);
  for (const file of ["README.md", "docs/setup.md", "docs/installation.md", "docs/bots.md", "docs/pi.md", "scripts/install.sh", "scripts/install-windows.ps1"]) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    const pins = [...text.matchAll(/evidence-review@v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)];
    assert.ok(pins.length > 0, `${file}: carries no evidence-review@ pin`);
    for (const [pin, version] of pins) assert.equal(version, VERSION, `${file}: ${pin}`);
  }
});
