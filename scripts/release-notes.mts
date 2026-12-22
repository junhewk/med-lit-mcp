/**
 * The GitHub release notes for package.json's version: the README's "What's new in X.Y.Z" section,
 * then where the release is published. Fails when the README has no section for the version, so a
 * release is not published without notes (release.yml runs this before publishing).
 */
import fs from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");
const version: string = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version;
const readme = fs.readFileSync(path.join(repo, "README.md"), "utf8");
const heading = `## What's new in ${version}\n`;
const start = readme.indexOf(heading);
if (start < 0) {
  console.error(`README.md has no "${heading.trim()}" section; write it before releasing.`);
  process.exit(1);
}
const rest = readme.slice(start + heading.length);
const end = rest.search(/^## /m);
const section = (end < 0 ? rest : rest.slice(0, end)).trim();
process.stdout.write(
  `${section}\n\n`
  + `[npm ${version}](https://www.npmjs.com/package/evidence-review/v/${version})`
  + ` - [Setup guide](https://github.com/junhewk/evidence-review/blob/v${version}/docs/setup.md)\n\n`
  + `For Claude Desktop, download \`evidence-review-${version}.mcpb\` below and install it under Settings → Extensions.\n`,
);
