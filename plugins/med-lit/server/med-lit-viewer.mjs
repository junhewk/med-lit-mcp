#!/usr/bin/env node
process.argv.splice(2, 0, "viewer");
await import("./med-lit-mcp.mjs");
