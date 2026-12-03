import { PyFloat } from "../compat/json.ts";
import { TypeError_, ValueError, pyStrip, pyTypeName, repr } from "../compat/py.ts";
import { DECIMAL_ZEROS } from "./unicode.ts";
export { casefold } from "../compat/casefold.ts";

export function isDict(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);
}

export function pyStr(value: unknown): string { return typeof value === "string" ? value : repr(value); }

/** dict(value), including the iterable-of-pairs form accepted by saved strategy inputs. */
export function pyDict(value: unknown): Record<string, any> {
  if (isDict(value)) return { ...value };
  const entries = pyIterable(value);
  const result: Record<string, any> = {};
  for (const [index, entry] of entries.entries()) {
    let pair: unknown[];
    try { pair = pyIterable(entry); }
    catch { throw new TypeError_(`cannot convert dictionary update sequence element #${index} to a sequence`); }
    if (pair.length !== 2) throw new ValueError(`dictionary update sequence element #${index} has length ${pair.length}; 2 is required`);
    if (Array.isArray(pair[0]) || isDict(pair[0])) throw new TypeError_(`unhashable type: '${pyTypeName(pair[0])}'`);
    result[pyStr(pair[0])] = pair[1];
  }
  return result;
}

export function pyIterable(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return Array.from(value);
  if (isDict(value)) return Object.keys(value);
  throw new TypeError_(`'${pyTypeName(value)}' object is not iterable`);
}

/** Python int(): truncation for numbers, decimal digits and interior underscores for strings. */
export function pyInt(value: unknown): number {
  if (value instanceof PyFloat) return pyInt(value.value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) throw new ValueError("cannot convert float NaN to integer");
    if (!Number.isFinite(value)) throw new ValueError("cannot convert float infinity to integer");
    return Math.trunc(value);
  }
  if (typeof value === "boolean") return Number(value);
  if (typeof value !== "string") {
    const name = value == null ? "NoneType" : Array.isArray(value) ? "list" : "dict";
    throw new TypeError_(`int() argument must be a string, a bytes-like object or a real number, not '${name}'`);
  }
  const normalized = Array.from(pyStrip(value), char => {
    const cp = char.codePointAt(0)!;
    const zero = DECIMAL_ZEROS.find(start => cp >= start && cp < start + 10);
    return zero === undefined ? char : String(cp - zero);
  }).join("");
  if (!/^[+-]?[0-9](?:_?[0-9])*$/.test(normalized)) throw new ValueError(`invalid literal for int() with base 10: ${repr(value)}`);
  return Number(normalized.replaceAll("_", ""));
}

export function utcDate(year: number, month: number, day: number): Date {
  const value = new Date(0);
  value.setUTCFullYear(year, month - 1, day);
  value.setUTCHours(0, 0, 0, 0);
  return value;
}

/** date.fromisoformat includes basic dates and ISO week dates in Python 3.11+. */
export function dateIso(value: string): string | null {
  const calendar = /^(?:([0-9]{4})-([0-9]{2})-([0-9]{2})|([0-9]{4})([0-9]{2})([0-9]{2}))$/.exec(value);
  if (calendar) {
    const year = Number(calendar[1] ?? calendar[4]);
    const month = Number(calendar[2] ?? calendar[5]);
    const day = Number(calendar[3] ?? calendar[6]);
    const parsed = utcDate(year, month, day);
    if (year < 1 || parsed.getUTCFullYear() !== year || parsed.getUTCMonth() + 1 !== month || parsed.getUTCDate() !== day) return null;
    return parsed.toISOString().slice(0, 10);
  }
  const week = /^(?:([0-9]{4})-W([0-9]{2})(?:-([1-7]))?|([0-9]{4})W([0-9]{2})([1-7])?)$/.exec(value);
  if (!week) return null;
  const year = Number(week[1] ?? week[4]);
  const number = Number(week[2] ?? week[5]);
  const day = Number(week[3] ?? week[6] ?? "1");
  if (year < 1 || number < 1 || number > 53) return null;
  const jan4 = utcDate(year, 1, 4);
  const monday = jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * 86400000;
  const parsed = new Date(monday + ((number - 1) * 7 + day - 1) * 86400000);
  const thursday = new Date(monday + ((number - 1) * 7 + 3) * 86400000);
  if (thursday.getUTCFullYear() !== year || parsed.getUTCFullYear() > 9999) return null;
  return parsed.toISOString().slice(0, 10);
}
