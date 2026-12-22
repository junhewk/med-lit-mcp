#!/usr/bin/env node
// Deprecated compatibility shim for the viewer: evidence-review-viewer in the evidence-review package.
const NOTICE =
  "note: med-lit-mcp is now published as evidence-review; this shim forwards to it. "
  + "Install evidence-review instead to remove this notice.";
if (process.stderr.isTTY) {
  process.stderr.write(NOTICE + "\n");
}
// The bundle dispatches on its first argument; make sure the viewer command is passed exactly once.
if (process.argv[2] !== "viewer") {
  process.argv.splice(2, 0, "viewer");
}
await import("evidence-review/server/evidence-review.mjs");