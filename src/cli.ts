/**
 * The evidence-review command (bundled into server/evidence-review.mjs):
 *
 *   evidence-review [mcp] [--check] [--version]   the stdio MCP server
 *   evidence-review setup …, evidence-review keys …   setup and saved API keys (cli_setup)
 *   evidence-review connect <agent>, remove <agent>  register Evidence Review with an agent, or remove it
 *   evidence-review viewer …                      the local review viewer (also `evidence-review-viewer`)
 *   evidence-review medsearch …                   the search engine, run by start_search as a background process
 */
import path from "node:path";

/**
 * The EVIDENCE_REVIEW_* names that alias the internal MED_LIT_* settings since the 0.6.0 rename.
 * MED_LIT_SCOPE and MED_LIT_COMPACT are deliberately not aliased; MED_LIT_PRIVATE_PATTERNS is a
 * build-time setting (scripts/build.mts) and reads its own names there.
 */
export const ENV_ALIASES = [
  "CONFIG_DIR", "STATE_DIR", "PROJECTS_DIR", "STAGES", "RESPONSE_BYTES", "DEBUG",
  "DESKTOP_PLUGIN", "CLIENT", "LAUNCH_COMMAND", "HEADLESS",
] as const;

/**
 * Normalize EVIDENCE_REVIEW_* onto MED_LIT_* once, at startup, before dispatching: a non-blank
 * EVIDENCE_REVIEW_X wins over MED_LIT_X, and the new name is deleted so keys.loadIntoEnviron(),
 * --config-dir and a saved config.json can never fight an explicit setting. Exported for tests.
 */
export function normalizeEnvAliases(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of ENV_ALIASES) {
    const legacy = `MED_LIT_${name}`;
    const value = env[`EVIDENCE_REVIEW_${name}`];
    if (value === undefined) continue;
    if (value.trim()) env[legacy] = value;
    delete env[`EVIDENCE_REVIEW_${name}`];
  }
}

export async function main(argv: string[]): Promise<number> {
  normalizeEnvAliases();
  const [command, ...rest] = argv;
  switch (command) {
    case "work-start":
      return (await import("./work_dialog.ts")).startOnDiscovery(rest);
    case "work-update":
      return (await import("./work_dialog.ts")).updateOnDiscovery();
    case "work-dialog":
      return (await import("./work_dialog.ts")).main(rest);
    case "serve":
      return (await import("./mcp/http.ts")).main(rest);
    case "setup":
    case "keys":
      return (await import("./cli_setup.ts")).main(argv);
    case "connect":
    case "remove":
      return (await import("./connect.ts")).main(argv);
    case "viewer":
      return (await import("./web.ts")).main(rest);
    case "medsearch":
      return (await import("./medsearch/cli.ts")).main(rest);
    default:
      return (await import("./server.ts")).main(argv);
  }
}

/** Run as a program: `evidence-review-viewer` is the viewer, anything else the dispatcher above.
 *  The viewer wrapper adds "viewer" here, once; the med-lit-viewer shim splices it instead. */
export async function run(): Promise<void> {
  const invoked = path.basename(process.argv[1] ?? "").replace(/\.(mjs|js|ts)$/, "");
  const argv = process.argv.slice(2);
  try {
    const code = await main(invoked === "evidence-review-viewer" ? ["viewer", ...argv] : argv);
    process.exitCode = code;
  } catch (error) {
    const { SystemExit, errorText } = await import("./compat/py.ts");
    if (error instanceof SystemExit) {
      if (typeof error.code === "string") {
        process.stderr.write(error.code + "\n");
        process.exitCode = 1;
      } else {
        process.exitCode = error.code;
      }
      return;
    }
    process.stderr.write(`evidence-review: ${errorText(error)}\n`);
    if (process.env.MED_LIT_DEBUG && error instanceof Error) process.stderr.write(`${error.stack}\n`);
    process.exitCode = 1;
  }
}
