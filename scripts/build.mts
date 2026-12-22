/**
 * Build the evidence-review command:  pnpm build  (node --import tsx scripts/build.mts)
 *
 * Bundles src/main.ts (the MCP server, setup, keys, connect/remove, the viewer and the background
 * search engine) into one ES module, server/evidence-review.mjs, beside the files it reads at run time:
 * the setup form and viewer pages, pdf.js's data folders, and the bundled packages' licences. The
 * result runs on plain Node 22.13 or later with no install step. server/ is a build output.
 * The scan below fails the build on private-network addresses or local home paths.
 */
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const repo = path.resolve(import.meta.dirname, "..");
const out = path.join(repo, "server");
const entry = "evidence-review.mjs";
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const result = await build({
  entryPoints: [path.join(repo, "src", "main.ts")],
  outfile: path.join(out, entry),
  bundle: true, platform: "node", format: "esm", target: "node22", legalComments: "eof", metafile: true,
  // pdf.js reaches for an optional native canvas only when rendering; text extraction never loads it.
  external: ["@napi-rs/canvas", "canvas"],
  // Dynamic imports stay in the one file: the server loads stage modules on first use.
  splitting: false,
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __medLitCreateRequire } from \"node:module\"; const require = __medLitCreateRequire(import.meta.url);" },
});
fs.chmodSync(path.join(out, entry), 0o755);

// `evidence-review-viewer` runs the same bundle as `evidence-review viewer`. The bundle's run()
// dispatches on this file's name and passes "viewer" once; splicing it here as well would pass it
// twice (the 0.5.x double-viewer bug), so this wrapper only imports.
fs.writeFileSync(path.join(out, "evidence-review-viewer.mjs"),
  "#!/usr/bin/env node\nawait import(\"./evidence-review.mjs\");\n");
fs.chmodSync(path.join(out, "evidence-review-viewer.mjs"), 0o755);

for (const page of ["setup", "viewer"]) {
  const from = path.join(repo, "src", page, "index.html");
  if (fs.existsSync(from)) fs.cpSync(from, path.join(out, page, "index.html"));
}
const pdfjs = path.join(repo, "node_modules", "pdfjs-dist");
for (const dir of ["cmaps", "standard_fonts", "wasm"]) {
  if (fs.existsSync(path.join(pdfjs, dir))) fs.cpSync(path.join(pdfjs, dir), path.join(out, "pdfjs-dist", dir), { recursive: true });
}

const inputs = Object.keys(result.metafile.inputs);
const packages = [...new Set(inputs.flatMap(file => {
  const match = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file);
  return match ? [match[1]] : [];
}))].sort();
const licences: string[] = [];
for (const name of packages) {
  const file = inputs.find(input => input.includes(`node_modules/${name}/`))!;
  const root = path.join(repo, file.slice(0, file.indexOf(`node_modules/${name}/`) + `node_modules/${name}`.length));
  const meta = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const licence = fs.readdirSync(root).find(f => /^licen[cs]e/i.test(f));
  licences.push(`## ${name} ${meta.version} (${meta.license})\n\n${licence ? fs.readFileSync(path.join(root, licence), "utf8").trim() : "(no licence file in the package)"}\n`);
}
fs.writeFileSync(path.join(out, "THIRD_PARTY_LICENSES.md"),
  "# Bundled third-party packages\n\nserver/evidence-review.mjs and server/pdfjs-dist/ include the following packages.\n\n" + licences.join("\n"));

const forbidden: Array<[string, RegExp]> = [
  ["private-network address", /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/],
  ["local home path", /\/Users\/[a-z][\w-]*\/|\/home\/[a-z][\w-]*\//],
];
// A maintainer's own host names stay out of this public file: one regular expression per line in
// the untracked .private-patterns file (or EVIDENCE_REVIEW_PRIVATE_PATTERNS / MED_LIT_PRIVATE_PATTERNS,
// newline-separated). This is a build-time setting, so it reads the names here rather than through
// the server's startup aliases.
const privateFile = path.join(repo, ".private-patterns");
const privateLines = [(process.env.EVIDENCE_REVIEW_PRIVATE_PATTERNS || process.env.MED_LIT_PRIVATE_PATTERNS) ?? "", fs.existsSync(privateFile) ? fs.readFileSync(privateFile, "utf8") : ""]
  .join("\n").split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));
for (const line of privateLines) forbidden.push(["private pattern", new RegExp(line, "i")]);
const scanned = [path.join(out, entry), ...["setup", "viewer"].map(p => path.join(out, p, "index.html")).filter(f => fs.existsSync(f))];
for (const file of scanned) {
  const text = fs.readFileSync(file, "utf8");
  for (const [what, pattern] of forbidden) if (pattern.test(text)) throw new Error(`${path.relative(repo, file)} contains a ${what}`);
}
const size = (fs.statSync(path.join(out, entry)).size / 1e6).toFixed(1);
console.log(JSON.stringify({ bundle: path.relative(repo, path.join(out, entry)), megabytes: Number(size), packages }));
