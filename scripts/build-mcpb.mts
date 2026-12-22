/**
 * Build the Claude Desktop extension (evidence-review-<version>.mcpb) for the current package version:
 *   pnpm build && node --import tsx scripts/build-mcpb.mts [out_dir]
 *
 * The bundle carries the built server (server/evidence-review.mjs and the files beside it) and runs it
 * with Claude Desktop's own Node, so nothing is downloaded at install or start. Validated and packed
 * with the official mcpb CLI.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import surface from "../src/surface/surface.json" with { type: "json" };
import { VERSION } from "../src/version.ts";

const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";
const repo = path.resolve(import.meta.dirname, "..");
// The manifest's name stays "med-lit" and the author unchanged: Claude Desktop keys an extension
// by name.author (local.mcpb.junhewk.med-lit), so 0.5.x users upgrade in place and keep their
// saved email and keys. Only the display name and the URLs carry the new Evidence Review name.
const ENTRY = `// Claude Desktop entry point for the Evidence Review extension.
// Optional settings left blank may arrive empty or as an unexpanded "\${user_config...}" placeholder;
// drop both so evidence-review treats them as unset.
for (const [name, value] of Object.entries(process.env)) {
  if (!value.trim() || value.startsWith("\${user_config")) delete process.env[name];
}
process.argv.splice(2, process.argv.length - 2, "mcp");
await import("./evidence-review.mjs");
`;

const secret = (title: string, description: string) => ({ type: "string", title, description, sensitive: true, required: false });

export function manifest(): Record<string, unknown> {
  const tools = surface.tools.map(tool => ({ name: tool.name, description: (tool.description ?? "").split("\n")[0].trim() }));
  return {
    manifest_version: "0.4",
    name: "med-lit",
    display_name: "Evidence Review: Medical Literature Review",
    version: VERSION,
    description: "Staged, auditable medical literature reviews that build an evidence-linked Obsidian wiki.",
    long_description:
      "Search PubMed, PMC, OpenAlex, Semantic Scholar and Europe PMC with a structured PICO/PCC "
      + "question, screen titles and abstracts with verbatim evidence, fetch open-access full text, and "
      + "build a wiki of entities, relationships and cited syntheses in a project folder you can open in "
      + "Obsidian. After installing, switch the extension on, then ask Claude to start a new review.",
    author: { name: "Junhewk", url: "https://github.com/junhewk" },
    homepage: "https://github.com/junhewk/evidence-review",
    repository: { type: "git", url: "https://github.com/junhewk/evidence-review" },
    documentation: "https://github.com/junhewk/evidence-review#readme",
    license: "PolyForm-Noncommercial-1.0.0",
    keywords: ["medical", "literature review", "pubmed", "systematic review", "obsidian", "wiki"],
    server: {
      type: "node",
      entry_point: "server/index.mjs",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/index.mjs"],
        env: {
          NCBI_EMAIL: "${user_config.ncbi_email}",
          MED_LIT_PROJECTS_DIR: "${user_config.projects_dir}",
          NCBI_API_KEY: "${user_config.ncbi_api_key}",
          OPENALEX_API_KEY: "${user_config.openalex_api_key}",
          SEMANTIC_SCHOLAR_API_KEY: "${user_config.semantic_scholar_api_key}",
          SCOPUS_API_KEY: "${user_config.scopus_api_key}",
          SCOPUS_INSTTOKEN: "${user_config.scopus_insttoken}",
        },
      },
    },
    tools,
    user_config: {
      // Not required: Claude Desktop leaves an extension with a missing required field switched
      // off after install. The server asks for the email when a search or fetch needs it.
      ncbi_email: {
        type: "string",
        title: "Your email address",
        required: false,
        description: "Needed for PubMed/PMC (NCBI) and Unpaywall, which require a contact address.",
      },
      projects_dir: {
        type: "directory",
        title: "Folder for your reviews",
        required: false,
        description: "Each review becomes a folder here that you can open in Obsidian. Leave empty for ~/med-lit.",
      },
      ncbi_api_key: secret("NCBI API key (optional)", "Faster PubMed/PMC access. Free at https://account.ncbi.nlm.nih.gov/settings/"),
      openalex_api_key: secret("OpenAlex API key (optional)", "Avoids OpenAlex rate limits. Free at https://openalex.org/settings/api"),
      semantic_scholar_api_key: secret(
        "Semantic Scholar API key (optional)",
        "Needed to search Semantic Scholar reliably. Request free at https://www.semanticscholar.org/product/api#api-key-form",
      ),
      scopus_api_key: secret("Scopus API key (optional)", "Requires institutional Scopus access. https://dev.elsevier.com/"),
      scopus_insttoken: secret(
        "Scopus institutional token (optional)", "Only if Elsevier issued one to your institution; lets Scopus work off campus.",
      ),
    },
    compatibility: { platforms: ["darwin", "win32"], runtimes: { node: ">=22.13.0" } },
  };
}

function main(): void {
  const built = path.join(repo, "server", "evidence-review.mjs");
  if (!fs.existsSync(built)) throw new Error("server/evidence-review.mjs is missing: run pnpm build first");
  const outDir = path.resolve(process.argv[2] ?? "dist");
  fs.mkdirSync(outDir, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-review-mcpb-"));
  try {
    const bundle = path.join(temporary, "med-lit");
    fs.cpSync(path.join(repo, "server"), path.join(bundle, "server"), { recursive: true });
    fs.rmSync(path.join(bundle, "server", "evidence-review-viewer.mjs"), { force: true });
    fs.writeFileSync(path.join(bundle, "server", "index.mjs"), ENTRY);
    for (const file of ["LICENSE", "NOTICE"]) fs.copyFileSync(path.join(repo, file), path.join(bundle, file));
    fs.writeFileSync(path.join(bundle, "manifest.json"), JSON.stringify(manifest(), null, 2) + "\n");
    const npx = process.platform === "win32" ? "npx.cmd" : "npx";
    const options = { stdio: "inherit" as const, shell: process.platform === "win32" };
    execFileSync(npx, ["-y", MCPB_CLI, "validate", path.join(bundle, "manifest.json")], options);
    const target = path.join(outDir, `evidence-review-${VERSION}.mcpb`);
    execFileSync(npx, ["-y", MCPB_CLI, "pack", bundle, target], options);
    console.log(target);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (import.meta.filename === path.resolve(process.argv[1] ?? "")) main();
