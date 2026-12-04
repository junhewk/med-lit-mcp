/**
 * Set the release version everywhere it is pinned:  pnpm version:set 0.5.1
 * package.json, src/version.ts, both plugin manifests, the npx pins the Claude Code and Codex
 * plugins launch, and the docs' commands. test/release.test.ts fails if any of them disagree.
 */
import fs from "node:fs";
import path from "node:path";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: pnpm version:set <major.minor.patch>");
  process.exit(2);
}
const repo = path.resolve(import.meta.dirname, "..");
const edit = (file: string, change: (data: any) => void) => {
  const full = path.join(repo, file), data = JSON.parse(fs.readFileSync(full, "utf8"));
  change(data);
  fs.writeFileSync(full, JSON.stringify(data, null, 2) + "\n");
  console.log(`${file}: ${version}`);
};
const pin = (args: string[]) => args.map(arg => (arg.startsWith("med-lit-mcp@") ? `med-lit-mcp@${version}` : arg));
edit("package.json", data => { data.version = version; });
edit("plugins/med-lit/.claude-plugin/plugin.json", data => {
  data.version = version;
  data.mcpServers["med-lit"].args = pin(data.mcpServers["med-lit"].args);
});
edit("plugins/med-lit/.codex-plugin/plugin.json", data => { data.version = version; });
edit("plugins/med-lit/.codex-plugin/mcp.json", data => {
  data.mcpServers["med-lit"].args = pin(data.mcpServers["med-lit"].args);
});
fs.writeFileSync(
  path.join(repo, "src", "version.ts"),
  `/** The package version (package.json's; scripts/version.mts keeps the two in step). */\nexport const VERSION = "${version}";\n`,
);
console.log(`src/version.ts: ${version}`);
// npm pins (med-lit-mcp@0.5.0) and the pi package's git tag (github.com/junhewk/med-lit-mcp@v0.5.0).
const pinned = /med-lit-mcp@(v?)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g;
for (const file of ["README.md", "docs/setup.md", "docs/installation.md", "docs/bots.md", "docs/pi.md", "scripts/install.sh", "scripts/install-windows.ps1"]) {
  const full = path.join(repo, file);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, "utf8");
  if (pinned.test(text)) {
    fs.writeFileSync(full, text.replace(pinned, (_, v) => `med-lit-mcp@${v}${version}`));
    console.log(`${file}: ${version}`);
  }
  pinned.lastIndex = 0;
}
