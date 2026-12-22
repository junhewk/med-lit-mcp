/**
 * The med-lit-mcp command (bundled into server/med-lit-mcp.mjs):
 *
 *   med-lit-mcp [mcp] [--check] [--version]   the stdio MCP server
 *   med-lit-mcp setup …, med-lit-mcp keys …   setup and saved API keys (cli_setup)
 *   med-lit-mcp connect <agent>, remove <agent>  register med-lit with an agent, or remove it
 *   med-lit-mcp viewer …                      the local review viewer (also `med-lit-viewer`)
 *   med-lit-mcp medsearch …                   the search engine, run by start_search as a background process
 */
import path from "node:path";

export async function main(argv: string[]): Promise<number> {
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

/** Run as a program: `med-lit-viewer` is the viewer, anything else the dispatcher above. */
export async function run(): Promise<void> {
  const invoked = path.basename(process.argv[1] ?? "").replace(/\.(mjs|js|ts)$/, "");
  const argv = process.argv.slice(2);
  try {
    const code = await main(invoked === "med-lit-viewer" ? ["viewer", ...argv] : argv);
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
    process.stderr.write(`med-lit-mcp: ${errorText(error)}\n`);
    if (process.env.MED_LIT_DEBUG && error instanceof Error) process.stderr.write(`${error.stack}\n`);
    process.exitCode = 1;
  }
}
