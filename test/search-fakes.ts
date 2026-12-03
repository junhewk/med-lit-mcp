/**
 * The background search's stand-ins, as tests/test_search.py defines them (FakeProcess, write_results);
 * tests of bots, the server and settings import them from here too.
 */
import type { SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dumps } from "../src/compat/json.ts";
import type { SearchProcess } from "../src/search.ts";
import { atomicJson } from "../src/store.ts";
import { RECORD } from "./helpers.ts";

/** A search process that has finished (or not), and wrote its results where argv says unless told not to. */
export class FakeProcess implements SearchProcess {
  readonly pid = 424242;
  exitCode: number | null;
  signalCode = null;

  constructor(readonly argv: string[], readonly options: SpawnOptions = {}, { finish = true, write = true }: { finish?: boolean; write?: boolean } = {}) {
    this.exitCode = finish ? 0 : null;
    if (write) writeResults(argv.includes("--output") ? argv[argv.indexOf("--output") + 1] : argv[argv.length - 1]);
  }

  unref(): void {}
}

export function writeResults(output: string, records: Record<string, any>[] | null = null): void {
  fs.mkdirSync(output, { recursive: true });
  atomicJson(path.join(output, "manifest.json"), { status: "complete" });
  atomicJson(path.join(output, "strategy.json"), { saved: true });
  atomicJson(path.join(output, "summary.json"), { source_failures: { openalex: "unavailable" }, records_by_source: { pubmed: 2 } });
  const lines = records && records.length ? records : [RECORD, { ...RECORD, source: "pmc" }];
  fs.writeFileSync(path.join(output, "results.jsonl"), lines.map(r => dumps(r) + "\n").join(""));
}

/** The argv after the option `name` (argv[argv.index(name) + 1]). */
export const option = (argv: string[], name: string): string => {
  const index = argv.indexOf(name);
  if (index < 0) throw new Error(`${name} is not in ${JSON.stringify(argv)}`);
  return argv[index + 1];
};

/** Write to a started process's stderr log, as a test's Popen stand-in writes to kwargs["stderr"]. */
export function writeStderr(options: SpawnOptions, text: string): void {
  const stdio = options.stdio as unknown[];
  fs.writeSync(stdio[2] as number, text);
}
