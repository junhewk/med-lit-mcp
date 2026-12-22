/**
 * The pi extension normalizes its budget environment and reads pi's mcp.json when the module
 * loads, so each case loads a fresh copy (a unique query string) with its own environment in
 * place. useCase restores the environment and points PI_CODING_AGENT_DIR at a fresh folder
 * after every test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { useCase } from "./helpers.ts";

useCase({ project: false });
// A file URL, not a raw path: the dynamic import needs the URL scheme on every platform.
const EXTENSION = new URL("../integrations/pi/evidence-review.ts", import.meta.url).href;
let loads = 0;

/** Import the extension again: its top-level normalization and server detection run now. */
async function loadExtension(): Promise<any> {
  return import(`${EXTENSION}?load=${++loads}`);
}

function register(servers: Record<string, unknown>): void {
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
  fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR!, "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

test("the extension takes the evidence-review registration and its tool prefix", async () => {
  register({ "evidence-review": { command: "npx" } });
  const extension = await loadExtension();
  assert.equal(extension.SERVER, "evidence-review");
  assert.equal(extension.PREFIX, "mcp__evidence_review__");
});

test("the extension keeps the legacy med-lit registration until it is re-registered", async () => {
  register({ "med-lit": { command: "npx" } });
  const extension = await loadExtension();
  assert.equal(extension.SERVER, "med-lit");
  assert.equal(extension.PREFIX, "mcp__med_lit__");
});

test("the extension prefers evidence-review when both names are registered", async () => {
  register({ "med-lit": { command: "npx" }, "evidence-review": { command: "npx" } });
  const extension = await loadExtension();
  assert.equal(extension.SERVER, "evidence-review");
});

test("the extension defaults to evidence-review without a readable mcp.json", async () => {
  // useCase points PI_CODING_AGENT_DIR at an empty folder.
  const extension = await loadExtension();
  assert.equal(extension.SERVER, "evidence-review");
  assert.equal(extension.PREFIX, "mcp__evidence_review__");
});

test("EVIDENCE_REVIEW_PI_* budget names normalize onto MED_LIT_PI_* once", async () => {
  process.env.EVIDENCE_REVIEW_PI_MAX_REQUESTS = "7";
  process.env.EVIDENCE_REVIEW_PI_MAX_SECONDS = "30";
  await loadExtension();
  assert.equal(process.env.MED_LIT_PI_MAX_REQUESTS, "7");
  assert.equal(process.env.MED_LIT_PI_MAX_SECONDS, "30");
  assert.equal("EVIDENCE_REVIEW_PI_MAX_REQUESTS" in process.env, false);
  assert.equal("EVIDENCE_REVIEW_PI_MAX_SECONDS" in process.env, false);
});

test("a blank EVIDENCE_REVIEW_PI_* neither overwrites nor lingers", async () => {
  process.env.MED_LIT_PI_DEADLINE = "keep";
  process.env.EVIDENCE_REVIEW_PI_DEADLINE = "  ";
  await loadExtension();
  assert.equal(process.env.MED_LIT_PI_DEADLINE, "keep");
  assert.equal("EVIDENCE_REVIEW_PI_DEADLINE" in process.env, false);
});

test("a non-blank EVIDENCE_REVIEW_PI_* wins over the internal name", async () => {
  process.env.MED_LIT_PI_MAX_REQUESTS = "3";
  process.env.EVIDENCE_REVIEW_PI_MAX_REQUESTS = "9";
  await loadExtension();
  assert.equal(process.env.MED_LIT_PI_MAX_REQUESTS, "9");
});

test("the extension registers run_subtask and stops at a reached request budget", async () => {
  process.env.EVIDENCE_REVIEW_PI_MAX_REQUESTS = "1";
  const extension = await loadExtension();
  const tools: any[] = [];
  const handlers: Record<string, (...args: any[]) => void> = {};
  extension.default({
    on: (event: string, handler: (...args: any[]) => void) => { handlers[event] = handler; },
    registerTool: (tool: any) => tools.push(tool),
  } as any);
  assert.deepEqual(tools.map(tool => tool.name), ["run_subtask"]);
  let notices: string[] = [];
  let aborted = false;
  handlers.before_provider_request();
  handlers.turn_start({}, { ui: { notify: (text: string) => notices.push(text) }, abort: () => { aborted = true; } });
  assert.equal(aborted, true);
  assert.match(notices.join(" "), /budget reached/);
});

test("task tools come from the frozen sentence the server writes", async () => {
  const extension = await loadExtension();
  assert.deepEqual(extension.taskTools("Do work. Use only these med-lit tools: med_lit_read, med_lit_run; then reply."),
    ["med_lit_read", "med_lit_run"]);
  assert.equal(extension.taskTools("no tools named here"), undefined);
});
