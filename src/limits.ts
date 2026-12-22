/**
 * Size of tool results as clients receive them (limits.py).
 *
 * Clients cap one tool result: pi cuts MCP text over 20 KiB (20,480 bytes) and saves the rest to a file,
 * Hermes moves a result over 50,000 characters to a file. What they measure is the text block FastMCP
 * sends, which is the returned dict serialized as indented JSON, in UTF-8. Batches are therefore sized
 * by that encoded text, the whole response included (criteria, instructions, metadata), not by the
 * characters of the abstracts alone.
 */
import { toJson } from "./compat/json.ts";
import { pyLen, pySlice } from "./compat/py.ts";

// Under pi's 20,480-byte limit with room for the client's own wrapping. MED_LIT_RESPONSE_BYTES
// changes it, for clients with a smaller or larger limit.
export const DEFAULT_RESPONSE_BYTES = 18 * 1024;
export const MIN_RESPONSE_BYTES = 4 * 1024;

export function responseBytes(): number {
  const value = process.env.MED_LIT_RESPONSE_BYTES;
  if (!value) return DEFAULT_RESPONSE_BYTES;
  const t = value.trim().replace(/_/g, "");
  if (!/^[-+]?\d+$/.test(t)) return DEFAULT_RESPONSE_BYTES;
  return Math.max(MIN_RESPONSE_BYTES, Number(t));
}

/** Bytes of the text FastMCP sends for `result` (mcp's _convert_to_content: indented JSON). */
export function encodedSize(result: unknown): number {
  if (typeof result === "string") return Buffer.byteLength(result, "utf8");
  return Buffer.byteLength(toJson(result), "utf8");
}

/** Code mode serializes the MCP text block again before showing it to the model. */
export function compactSize(result: unknown): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(result)));
}

/**
 * Add built items to response[key] while the encoded response stays within the budget.
 *
 * Returns the response and how many candidates were taken. When even the first item does not fit,
 * `shrink(item, room)` may return a smaller version of it (for example a cut abstract); without
 * one, or if it still does not fit, the first item is sent anyway so the caller never gets an
 * empty batch while work remains. The response then exceeds the budget, and says so in
 * `oversized`.
 */
export function fill<T>(
  response: Record<string, any>,
  key: string,
  candidates: Iterable<T>,
  build: (candidate: T) => Record<string, any>,
  options: {
    shrink?: ((item: Record<string, any>, room: number) => Record<string, any> | null) | null;
    budget?: number | null;
    compactBudget?: number;
  } = {},
): [Record<string, any>, number] {
  const limit = options.compactBudget ?? (options.budget || responseBytes());
  const measure = options.compactBudget ? compactSize : encodedSize;
  response = { ...response, [key]: [] };
  let taken = 0;
  for (const candidate of candidates) {
    const item = build(candidate);
    const trial = { ...response, [key]: [...response[key], item] };
    if (measure(trial) <= limit) {
      response = trial;
      taken += 1;
      continue;
    }
    if (taken === 0) {
      const smaller = !options.compactBudget && options.shrink ? options.shrink(item, limit) : null;
      if (smaller !== null && encodedSize({ ...response, [key]: [smaller] }) <= limit) {
        response = { ...response, [key]: [smaller] };
      } else {
        response = { ...response, [key]: [item], oversized: true };
      }
      taken = 1;
    }
    break;
  }
  return [response, taken];
}

/** The largest prefix of item[field] (whole words where possible) that keeps the response within limit. */
export function cutToFit(response: Record<string, any>, key: string, item: Record<string, any>, field: string, limit: number): Record<string, any> | null {
  const raw = item[field];
  const text = raw === null || raw === undefined || raw === "" ? "" : String(raw);
  const length = pyLen(text);
  let low = 0, high = length;
  let best: Record<string, any> | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    let cut = pySlice(text, 0, middle);
    if (middle < length && cut.includes(" ")) cut = cut.slice(0, cut.lastIndexOf(" "));
    const candidate = { ...item, [field]: cut };
    if (encodedSize({ ...response, [key]: [candidate] }) <= limit) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}
