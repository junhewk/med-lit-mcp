#!/usr/bin/env node
// Deprecated compatibility shim: the med-lit-mcp package is now published as evidence-review.
// A one-line notice only for the commands a person types; silent for every machine-run form
// (no-args stdio MCP, mcp, serve, work-*, --version, --check, medsearch).
const NOTICE =
  "note: med-lit-mcp is now published as evidence-review; this shim forwards to it. "
  + "Install evidence-review instead to remove this notice.";
const SPOKEN = new Set(["setup", "keys", "connect", "remove", "viewer"]);
if (process.stderr.isTTY && SPOKEN.has(process.argv[2])) {
  process.stderr.write(NOTICE + "\n");
}
await import("evidence-review/server/evidence-review.mjs");