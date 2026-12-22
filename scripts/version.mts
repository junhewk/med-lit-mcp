/**
 * Set the release version everywhere it is pinned:  pnpm version:set <version>
 * package.json, the med-lit-mcp shim, src/version.ts, both plugin manifests of the
 * evidence-review plugin, the legacy med-lit bridge manifest, the npx pin the Claude Code
 * plugin launches, and the docs' commands. Then run build:codex-plugin for the server in the
 * plugins. test/release.test.ts fails if any of them disagree. A file expected to carry a pin
 * that has none fails the script, so a stale regular expression cannot pass silently.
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
edit("package.json", data => { data.version = version; });
edit("packages/med-lit-mcp-shim/package.json", data => {
  data.version = version;
  data.dependencies["evidence-review"] = version;
});
edit("plugins/evidence-review/.claude-plugin/plugin.json", data => {
  data.version = version;
  data.mcpServers["evidence-review"].args = data.mcpServers["evidence-review"].args
    .map((arg: string) => (arg.startsWith("evidence-review@") ? `evidence-review@${version}` : arg));
});
edit("plugins/evidence-review/.codex-plugin/plugin.json", data => { data.version = version; });
edit("plugins/med-lit/.codex-plugin/plugin.json", data => { data.version = version; });
fs.writeFileSync(
  path.join(repo, "src", "version.ts"),
  `/** The package version (package.json's; scripts/version.mts keeps the two in step). */\nexport const VERSION = "${version}";\n`,
);
console.log(`src/version.ts: ${version}`);
// npm pins (evidence-review@0.6.0) and the pi package's git tag (github.com/junhewk/evidence-review@v0.6.0).
const pinned = /evidence-review@(v?)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g;
for (const file of ["README.md", "docs/setup.md", "docs/installation.md", "docs/bots.md", "docs/pi.md", "scripts/install.sh", "scripts/install-windows.ps1"]) {
  const full = path.join(repo, file);
  if (!fs.existsSync(full)) throw new Error(`${file} is missing; every listed file must carry a pin`);
  const text = fs.readFileSync(full, "utf8");
  if (pinned.test(text)) {
    fs.writeFileSync(full, text.replace(pinned, (_, v) => `evidence-review@${v}${version}`));
    console.log(`${file}: ${version}`);
  } else {
    throw new Error(`${file} carries no evidence-review@ pin; add one (or drop the file from the list)`);
  }
  pinned.lastIndex = 0;
}
