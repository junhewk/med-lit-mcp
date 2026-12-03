/** Entry point of the bundle (server/med-lit-mcp.mjs) and of `node --import tsx src/main.ts`. */
import { fileURLToPath } from "node:url";
import { run } from "./cli.ts";

(globalThis as { __medLitEntry?: string }).__medLitEntry = fileURLToPath(import.meta.url);
await run();
