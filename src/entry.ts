/**
 * How this program starts itself again (the background search process, connection checks): the
 * same Node executable on the same entry file, server/evidence-review.mjs in the bundle or
 * src/main.ts from a checkout (with tsx loaded, as the parent had it).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The entry file: the bundle sets it; from source it is src/main.ts beside this file. */
export function entryPath(): string {
  const bundled = (globalThis as { __medLitEntry?: string }).__medLitEntry;
  return bundled ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "main.ts");
}

/** argv that runs `evidence-review <args…>` with this Node: [node, (--import tsx,) entry, …args]. */
export function selfCommand(...args: string[]): string[] {
  const entry = entryPath();
  // tsx by its absolute location: the child may start in another folder (a run's folder), from
  // which a bare "tsx" would not resolve.
  const loader = entry.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [];
  return [process.execPath, ...loader, entry, ...args];
}
