/**
 * Python behaviour the port reproduces where JavaScript differs observably: exceptions and their
 * str(), repr() of JSON-like values, round(), datetime.isoformat(), truthiness and sorting.
 */
import { PyFloat, cpCompare, floatRepr, pyFloat } from "./json.ts";

// ---------------------------------------------------------------------------------------------
// Exceptions. A tool error's text is "Error executing tool <name>: " + str(exception), so each
// class keeps Python's str(): ValueError(msg) prints msg, KeyError(key) prints repr(key).

export class PyException extends Error {
  /** The Python class name, e.g. "ValueError". */
  readonly pyType: string = "Exception";
  constructor(message = "") {
    super(message);
    this.name = new.target.name;
  }
  /** str(exc) */
  str(): string { return this.message; }
}
export class ValueError extends PyException { override readonly pyType: string = "ValueError"; }
/** IndexError (a list index out of range), which Python leaves uncaught where it occurs. */
export class IndexError extends PyException { override readonly pyType: string = "IndexError"; }
export class TypeError_ extends PyException { override readonly pyType: string = "TypeError"; }
export class RuntimeError extends PyException { override readonly pyType: string = "RuntimeError"; }
/** OSError, and below it the subclasses Python raises on these paths. */
export class OSError_ extends PyException { override readonly pyType: string = "OSError"; }
export class PermissionError_ extends OSError_ { override readonly pyType: string = "PermissionError"; }
export class FileNotFoundError_ extends OSError_ { override readonly pyType: string = "FileNotFoundError"; }
export class TimeoutError_ extends OSError_ { override readonly pyType: string = "TimeoutError"; }
export class SystemExit extends PyException {
  override readonly pyType: string = "SystemExit";
  constructor(readonly code: number | string = 0) { super(typeof code === "string" ? code : ""); }
}
/** KeyError(key): str() is repr(key). */
export class KeyError extends PyException {
  override readonly pyType: string = "KeyError";
  constructor(readonly key: unknown) { super(repr(key)); }
}

/** str(exc) as Python prints it, for any thrown value. */
export function errorText(error: unknown): string {
  if (error instanceof PyException) return error.str();
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    const path = (error as NodeJS.ErrnoException).path;
    const errno = ERRNO[code ?? ""];
    // OSError: "[Errno 2] No such file or directory: '/x'"
    if (errno) return `[Errno ${errno[0]}] ${errno[1]}${path ? `: ${repr(path)}` : ""}`;
    return error.message;
  }
  return String(error);
}

const ERRNO: Record<string, [number, string]> = {
  ENOENT: [2, "No such file or directory"],
  EACCES: [13, "Permission denied"],
  EEXIST: [17, "File exists"],
  ENOTDIR: [20, "Not a directory"],
  EISDIR: [21, "Is a directory"],
  ENOTEMPTY: [39, "Directory not empty"],
  EPERM: [1, "Operation not permitted"],
  ENOSPC: [28, "No space left on device"],
};

/** Whether an error is Python's OSError family (file system and process errors). */
export const isOSError = (e: unknown): boolean =>
  e instanceof OSError_ || (e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string" && !(e instanceof PyException));

// ---------------------------------------------------------------------------------------------
// repr()

const printable = (cp: number): boolean => {
  // Python's str.isprintable(): not Cc, Cf, Cs, Co, Cn, Zl, Zp, Zs (except space).
  if (cp === 0x20) return true;
  const ch = String.fromCodePoint(cp);
  return !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u.test(ch);
};

/** repr(str) */
export function strRepr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    // A well-formed surrogate pair is one code point; a lone surrogate prints as \udXXX.
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) { cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00); i++; }
    }
    const ch = String.fromCodePoint(cp);
    if (ch === q || ch === "\\") out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp < 0x20 || cp === 0x7f) out += "\\x" + cp.toString(16).padStart(2, "0");
    else if (cp < 0x7f || printable(cp)) out += ch;
    else if (cp <= 0xff) out += "\\x" + cp.toString(16).padStart(2, "0");
    else if (cp <= 0xffff) out += "\\u" + cp.toString(16).padStart(4, "0");
    else out += "\\U" + cp.toString(16).padStart(8, "0");
  }
  return out + q;
}

/** repr() of a JSON-like value as Python prints the decoded value. */
export function repr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return strRepr(v);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : floatRepr(v);
  if (v instanceof PyFloat) return floatRepr(v.value);
  if (Array.isArray(v)) return "[" + v.map(repr).join(", ") + "]";
  if (v instanceof Map) return "{" + [...v.entries()].map(([k, x]) => `${repr(k)}: ${repr(x)}`).join(", ") + "}";
  if (v instanceof Set) return v.size ? "{" + [...v].map(repr).join(", ") + "}" : "set()";
  if (typeof v === "object") return "{" + Object.entries(v as object).map(([k, x]) => `${repr(k)}: ${repr(x)}`).join(", ") + "}";
  return String(v);
}

/** type(v).__name__ for a JSON-like value. */
export function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "string") return "str";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (v instanceof PyFloat) return "float";
  if (Array.isArray(v)) return "list";
  return "dict";
}

// ---------------------------------------------------------------------------------------------
// Numbers

/**
 * round(x, ndigits) on a float: the correctly rounded decimal, ties to even. toFixed rounds the
 * exact binary value too, but sends exact ties up; ties are only possible for values that are
 * exact in binary (0.125), where x * 10**n is computed exactly.
 */
export function pyRound(x: number, ndigits = 0): number {
  const v = Number(x);
  if (!Number.isFinite(v)) return pyFloat(v);
  const scale = 10 ** ndigits;
  let result: number;
  if (exactTie(v, ndigits)) {
    const floor = Math.floor(v * scale);
    result = (floor % 2 === 0 ? floor : floor + 1) / scale;
  } else {
    result = Number(v.toFixed(ndigits));
  }
  // Python keeps the sign of a value rounded to zero: round(-0.5) is -0.0.
  if (result === 0 && (v < 0 || Object.is(v, -0))) result = -0;
  // round(x) with no ndigits returns an int; with ndigits a float.
  return ndigits === 0 && arguments.length < 2 ? result : pyFloat(result);
}

/**
 * Whether v * 10**ndigits lies exactly halfway between two integers, judged on v's exact binary
 * value (v = m * 2**e): 2.675 is 2.67499999… and no tie, although 2.675 * 100 rounds to 267.5.
 */
function exactTie(v: number, ndigits: number): boolean {
  if (ndigits < 0 || v === 0) return false;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(v));
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  let mantissa = bits & 0xfffffffffffffn;
  let e: number;
  if (exponent === 0) e = -1074;
  else { mantissa |= 1n << 52n; e = exponent - 1075; }
  if (e >= 0) return false;
  const scaled = mantissa * 10n ** BigInt(ndigits);
  const denominator = 1n << BigInt(-e);
  return scaled % denominator !== 0n && (scaled * 2n) % denominator === 0n;
}

/** Python's // on numbers (floor division). */
export const floorDiv = (a: number, b: number): number => Math.floor(a / b);
/** Python's % on numbers (sign of the divisor). */
export const pyMod = (a: number, b: number): number => ((a % b) + b) % b;

// ---------------------------------------------------------------------------------------------
// Dates

/**
 * datetime.now(UTC).isoformat(): "2026-12-03T04:50:17.495042+00:00". JavaScript clocks have
 * milliseconds, so the last three digits are zero; a whole second prints without a fraction, as
 * Python prints microsecond == 0.
 */
export function isoformat(date: Date = new Date()): string {
  const iso = date.toISOString(); // 2026-12-03T04:50:17.495Z
  const ms = iso.slice(20, 23);
  const base = iso.slice(0, 19);
  return ms === "000" ? `${base}+00:00` : `${base}.${ms}000+00:00`;
}

export const now = (): string => isoformat(new Date());

/**
 * datetime.fromisoformat for the forms med-lit writes and reads: dates, and date-times with an
 * optional fraction and offset. Returns epoch milliseconds (microseconds are truncated) and
 * whether the value carried an offset (a naive value is local time in Python).
 */
export function fromisoformat(text: string): { ms: number; aware: boolean } {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2}(?::?\d{2})?)?)?$/.exec(text.trim());
  if (!m) throw new ValueError(`Invalid isoformat string: ${repr(text)}`);
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac = "", tz] = m;
  const msPart = Number((frac + "000000").slice(0, 3));
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, msPart);
  if (!tz) {
    const local = new Date(+y, +mo - 1, +d, +h, +mi, +s, msPart).getTime();
    return { ms: local, aware: false };
  }
  if (tz === "Z") return { ms: utc, aware: true };
  const sign = tz[0] === "-" ? -1 : 1;
  const digits = tz.slice(1).replace(/:/g, "");
  const offset = (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60 + Number(digits.slice(4, 6) || 0);
  return { ms: utc - sign * offset * 1000, aware: true };
}

/** date.today().isoformat() in local time: "2026-12-03". */
export function todayIso(date: Date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------------------------
// Values

/** Python truthiness for JSON-like values. */
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (v instanceof PyFloat) return v.value !== 0;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map || v instanceof Set) return v.size > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

/** Python == for JSON-like values. */
export function same(a: unknown, b: unknown): boolean {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a instanceof PyFloat) a = a.value;
  if (b instanceof PyFloat) b = b.value;
  if (typeof a === "boolean" && typeof b === "number" || typeof a === "number" && typeof b === "boolean") return Number(a) === Number(b);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => same(x, (b as unknown[])[i]));
  const ka = Object.keys(a as object), kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every(k => Object.hasOwn(b as object, k) && same((a as any)[k], (b as any)[k]));
}

/** sorted() of strings by code point. */
export const sortedStrings = (values: Iterable<string>): string[] => [...values].sort(cpCompare);

/** A deep copy, as copy.deepcopy of decoded JSON. */
export function deepcopy<T>(v: T): T {
  if (Array.isArray(v)) return v.map(deepcopy) as unknown as T;
  if (v instanceof PyFloat) return v;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, deepcopy(x)])) as T;
  return v;
}

/** len(s) in code points (Python), not UTF-16 units. */
export const pyLen = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
    n++;
  }
  return n;
};

/** s[start:end] by code points (Python slicing; negative indexes count from the end). */
export function pySlice(s: string, start?: number, end?: number): string {
  // Fast path: no astral characters, UTF-16 units are code points.
  if (!/[\ud800-\udfff]/.test(s)) return sliceUnits(s, start, end);
  return sliceUnits(Array.from(s), start, end).join("");
}
function sliceUnits<T extends string | string[]>(s: T, start?: number, end?: number): T {
  const n = s.length;
  const norm = (i: number | undefined, d: number) => i === undefined ? d : i < 0 ? Math.max(0, n + i) : Math.min(i, n);
  return s.slice(norm(start, 0), norm(end, n)) as T;
}

// ---------------------------------------------------------------------------------------------
// Strings

/** Characters Python's str.isspace() accepts (JavaScript's \s also has U+FEFF and lacks \x1c-\x1f, \x85). */
export const PY_WS = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const WS_RUN = new RegExp(`[${PY_WS}]+`, "u");
const WS_EDGES = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "gu");

/** str.split() with no separator: runs of whitespace, no empty strings. */
export const pySplit = (s: string): string[] => s.split(WS_RUN).filter(Boolean);
/** " ".join(s.split()) */
export const squash = (s: string): string => pySplit(s).join(" ");
/** str.strip() with no argument. */
export const pyStrip = (s: string): string => s.replace(WS_EDGES, "");
/** str.strip(chars) */
export function stripChars(s: string, chars: string): string {
  let start = 0, end = s.length;
  while (start < end && chars.includes(s[start])) start++;
  while (end > start && chars.includes(s[end - 1])) end--;
  return s.slice(start, end);
}
