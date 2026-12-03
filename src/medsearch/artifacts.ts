import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dumps, loads } from "../compat/json.ts";
import { ValueError, now, pySlice, pyStrip, truthy } from "../compat/py.ts";
import { VERSION } from "../version.ts";
import { Credentials } from "./config.ts";
import { Question, Strategy } from "./models.ts";
import { casefold, isDict } from "./semantics.ts";
import { COMBINING } from "./unicode.ts";

export const ARTIFACT_SCHEMA_VERSION = "2";
export function canonicalJson(value: unknown): string { return dumps(value, { ensureAscii: false, sortKeys: true, separators: [",", ":"] }); }
function sha256(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
export function strategyDigest(strategy: Strategy): string { return sha256(canonicalJson(strategy.toDict())); }
export function confirmationToken(strategy: Strategy, counts: Record<string, number>): string { return sha256(`${strategyDigest(strategy)}:${canonicalJson(counts)}`).slice(0, 16); }
export function preflightDigest(value: Record<string, any>): string { return sha256(canonicalJson(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "preflight_digest")))); }

export function runDirectory(base: string, question: Question): string {
  const timestamp = new Date().toISOString().slice(0, 19).replaceAll("-", "").replaceAll(":", "") + "Z";
  return path.join(base, `${timestamp}-${questionSlug(question.question)}`);
}

export function questionSlug(question: string): string {
  const folded = casefold(question.normalize("NFKD"));
  // Combining marks are removed before the ASCII-only slug, as in unicodedata.combining.
  const asciiOnly = Array.from(folded).filter(char => !COMBINING.test(char)).join("");
  const slug = pySlice(asciiOnly.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""), 0, 48).replace(/^-+|-+$/g, "");
  return slug || "q-" + sha256(casefold(pyStrip(question))).slice(0, 12);
}

export class RunStore {
  readonly sources_dir: string;
  readonly path: string;
  constructor(runPath: string) {
    this.path = runPath;
    this.sources_dir = path.join(runPath, "sources");
  }

  initialize(question: Question, strategy: Strategy, credentials: Credentials): Record<string, any> {
    fs.mkdirSync(this.sources_dir, { recursive: true });
    this.writeJson("question.json", question.toDict());
    this.writeJson("strategy.json", strategy.toDict());
    const existing = this.readJson("manifest.json", { default: null });
    if (truthy(existing)) {
      if (existing.strategy_digest !== strategyDigest(strategy)) throw new ValueError("existing run directory belongs to a different strategy");
      return existing;
    }
    const manifest = {
      schema_version: ARTIFACT_SCHEMA_VERSION,
      tool_version: VERSION,
      created_at: now(),
      updated_at: now(),
      mode: strategy.mode,
      status: strategy.mode === "review" ? "awaiting_strategy_approval" : "planned",
      strategy_digest: strategyDigest(strategy),
      credentials: credentials.redacted(),
      sources: Object.fromEntries(Object.keys(strategy.strategies).map(source => [source, { status: "pending", cursor: null, retrieved: 0, retained: 0, filtered_out: 0, reported_total: null, error: null, truncated: false }])),
    };
    this.writeJson("manifest.json", manifest);
    return manifest;
  }

  writeManifest(manifest: Record<string, any>): void { manifest.updated_at = now(); this.writeJson("manifest.json", manifest); }
  writeJson(relative: string, value: unknown): void {
    atomicWrite(path.join(this.path, relative), dumps(value, { ensureAscii: false, indent: 2, sortKeys: true }) + "\n");
  }
  writeJsonl(relative: string, values: Iterable<Record<string, any>>): void {
    atomicWrite(path.join(this.path, relative), [...values].map(value => dumps(value, { ensureAscii: false, sortKeys: true }) + "\n").join(""));
  }

  appendSource(source: string, values: Iterable<Record<string, any>>): void {
    const target = path.join(this.sources_dir, `${source}.jsonl`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const handle = fs.openSync(target, "a");
    try {
      for (const value of values) fs.writeFileSync(handle, dumps(value, { ensureAscii: false, sortKeys: true }) + "\n", "utf8");
      fs.fsyncSync(handle);
    } finally { fs.closeSync(handle); }
  }

  truncateSource(source: string, count: number): number {
    const target = path.join(this.sources_dir, `${source}.jsonl`);
    if (!fs.existsSync(target)) return 0;
    const lines = (fs.readFileSync(target, "utf8").replace(/\r\n?/g, "\n").match(/[^\n]*\n|[^\n]+$/g) ?? []).filter(line => pyStrip(line));
    if (lines.length <= count) return 0;
    atomicWrite(target, lines.slice(0, count).join(""));
    return lines.length - count;
  }

  readSource(source: string): Record<string, any>[] {
    const target = path.join(this.sources_dir, `${source}.jsonl`);
    if (!fs.existsSync(target)) return [];
    const records: Record<string, any>[] = [];
    const lines = fs.readFileSync(target, "utf8").replace(/\r\n?/g, "\n").split("\n");
    for (const [offset, line] of lines.entries()) {
      if (!pyStrip(line)) continue;
      let value: any;
      try { value = loads(line); } catch { throw new ValueError(`invalid JSONL at ${target}:${offset + 1}`); }
      if (isDict(value)) records.push(value);
    }
    return records;
  }

  readJson(relative: string, { default: fallback = null }: { default?: any } = {}): any {
    const target = path.join(this.path, relative);
    return fs.existsSync(target) ? loads(fs.readFileSync(target, "utf8")) : fallback;
  }
}

function atomicWrite(target: string, text: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(8).toString("hex")}`);
  const handle = fs.openSync(temporary, "wx", 0o600);
  try {
    try { fs.writeFileSync(handle, text, "utf8"); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== "ENOENT") throw cleanup; }
    throw error;
  }
}
