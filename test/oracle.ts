/**
 * Comparison with Python med-lit-mcp 0.4.0: what the original answered for the same input.
 *
 * pyCall(cases) sends each case to test/oracle/call.py and returns Python's answers. Answers are
 * recorded in test/oracle/recordings/<test file>.json, keyed by the case's JSON, so the tests run
 * without Python (CI). A case with no recording runs Python when MED_LIT_ORACLE_PYTHON names a
 * Python that imports med_lit_mcp 0.4.0 (this checkout: .venv/bin/python, or
 * `uvx --with med-lit-mcp==0.4.0 python`); otherwise the test fails and says so.
 *
 * Keep cases free of temporary paths and timestamps, so recordings stay stable; compare
 * structure for those instead.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("..", import.meta.url));

/** A function call, or `get` for a module attribute's value (a constant such as GUIDES). */
export interface PyCase { call?: string; get?: string; args?: unknown[]; kwargs?: Record<string, unknown>; env?: Record<string, string> }
export type PyAnswer = { value: any } | { error: string; message: string };

function caller(): string {
  for (const line of (new Error().stack ?? "").split("\n")) {
    const m = /((?:file:\/\/\/|[A-Za-z]:[\\/]|\/)[^\n()]+?\.test\.[cm]?[jt]s)/.exec(line);
    if (m) return path.relative(path.join(repo, "test"), m[1].startsWith("file://") ? fileURLToPath(m[1]) : m[1]);
  }
  throw new Error("oracle: called from outside a test file");
}

const keyOf = (c: PyCase) => createHash("sha256").update(JSON.stringify(c)).digest("hex").slice(0, 24);

/** Python's answers for these cases (recorded, or computed and recorded). */
export function pyCall(cases: PyCase[]): PyAnswer[] {
  const file = path.join(repo, "test", "oracle", "recordings", caller().replace(/[\\/]/g, "__").replace(/\.test\.ts$/, ".json"));
  const recorded: Record<string, PyAnswer> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const missing = cases.filter(c => !(keyOf(c) in recorded));
  if (missing.length) {
    const python = process.env.MED_LIT_ORACLE_PYTHON;
    if (!python) throw new Error(`oracle: ${missing.length} case(s) not recorded in ${path.relative(repo, file)}; set MED_LIT_ORACLE_PYTHON to record them`);
    const [command, ...prefix] = python.split(" ");
    const result = spawnSync(command, [...prefix, path.join(repo, "test", "oracle", "call.py")], {
      input: missing.map(c => JSON.stringify(c)).join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 28,
    });
    if (result.status !== 0) throw new Error(`oracle: python failed: ${result.stderr}`);
    const answers = result.stdout.trim().split("\n").map(line => JSON.parse(line));
    missing.forEach((c, i) => { recorded[keyOf(c)] = answers[i]; });
    const sorted = Object.fromEntries(Object.entries(recorded).sort(([a], [b]) => (a < b ? -1 : 1)));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(sorted, null, 1) + "\n");
  }
  return cases.map(c => recorded[keyOf(c)]);
}
