/** Every place the release version is pinned agrees (scripts/version.mts sets them all). */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/version.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

test("the version is the same everywhere", () => {
  assert.equal(json("package.json").version, VERSION);
  const claude = json("plugins/med-lit/.claude-plugin/plugin.json");
  assert.equal(claude.version, VERSION);
  assert.deepEqual(claude.mcpServers["med-lit"].args, ["-y", `med-lit-mcp@${VERSION}`, "mcp"]);
  assert.equal(json("plugins/med-lit/.codex-plugin/plugin.json").version, VERSION);
  const codexMcp = json("plugins/med-lit/.codex-plugin/mcp.json").mcpServers["med-lit"];
  assert.deepEqual(codexMcp.args, ["-y", `med-lit-mcp@${VERSION}`, "mcp"]);
  // Codex resolves "." to the installed plugin folder, so npx works from projects with a same-name package.json or local .npmrc.
  assert.equal(codexMcp.cwd, ".");
  assert.deepEqual(codexMcp.env_vars, ["MED_LIT_CONFIG_DIR"]);
  for (const file of ["README.md", "docs/setup.md", "docs/installation.md", "docs/bots.md", "docs/pi.md", "scripts/install.sh", "scripts/install-windows.ps1"]) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    for (const [pin, version] of text.matchAll(/med-lit-mcp@v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)) {
      assert.equal(version, VERSION, `${file}: ${pin}`);
    }
  }
});
