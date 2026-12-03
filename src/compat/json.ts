/**
 * JSON as Python med-lit-mcp 0.4.0 reads and writes it.
 *
 * - dumps: json.dumps (", " and ": " separators, or "," with an indent; ensure_ascii by default;
 *   sort_keys by code point; floats in repr form).
 * - toJson: pydantic_core.to_json(value, indent=2), which FastMCP uses for a tool result's text and
 *   limits.py measures: like dumps with indent=2 and ensure_ascii=False.
 * - loads: json.loads, keeping a number written with a fraction or exponent as a float even when it
 *   is whole (1.0 stays 1.0 on the next write; JSON.parse would turn it into 1).
 *
 * Python tells 1 from 1.0; JavaScript does not. A whole float is therefore carried as a PyFloat
 * (see pyFloat), which arithmetic and comparisons read through valueOf. Fractional floats stay plain
 * numbers: they print with a fraction either way.
 */

/** A Python float whose value is whole (1.0, 0.0): printed with ".0". */
export class PyFloat {
  constructor(readonly value: number) {}
  valueOf(): number { return this.value; }
  toString(): string { return floatRepr(this.value); }
  toJSON(): number { return this.value; }
}

/** A float as Python would hold it: whole values become a PyFloat, others stay numbers. */
export function pyFloat(x: number | PyFloat): number {
  const v = Number(x);
  return (Number.isInteger(v) || !Number.isFinite(v) ? new PyFloat(v) : v) as unknown as number;
}

export const isPyFloat = (v: unknown): v is PyFloat => v instanceof PyFloat;

export type DumpOptions = { sortKeys?: boolean; ensureAscii?: boolean; indent?: number; separators?: [string, string] };

const SHORT: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };
const hex4 = (n: number) => "\\u" + n.toString(16).padStart(4, "0");

export function quote(s: string, ensureAscii = true): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], c = s.charCodeAt(i);
    if (SHORT[ch]) out += SHORT[ch];
    else if (c < 0x20 || (ensureAscii && c > 0x7e)) out += hex4(c);
    else out += ch;
  }
  return out + '"';
}

/** repr(float): shortest round-trip digits, fixed between 1e-4 and 1e16, else d.ddde±XX. */
export function floatRepr(x: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (!Number.isFinite(x)) return x > 0 ? "Infinity" : "-Infinity";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mantissa, e] = x.toExponential().split("e"), exp = Number(e);
  const sign = mantissa.startsWith("-") ? "-" : "", digits = mantissa.replace("-", "").replace(".", "");
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  const whole = digits.slice(0, exp + 1).padEnd(exp + 1, "0"), frac = digits.slice(exp + 1);
  return `${sign}${whole}.${frac || "0"}`;
}

/** Code-point order, as Python sorts str (UTF-16 order differs for astral characters). */
export function cpCompare(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

function numberText(v: number): string {
  return Number.isInteger(v) && Math.abs(v) < 2 ** 63 ? (Object.is(v, -0) ? "0" : String(BigInt(v))) : floatRepr(v);
}

export function dumps(value: unknown, options: DumpOptions = {}): string {
  const { sortKeys = false, ensureAscii = true, indent } = options;
  const [item, colon] = options.separators ?? (indent === undefined ? [", ", ": "] : [",", ": "]);
  const write = (v: unknown, depth: number): string => {
    if (v === null || v === undefined) return "null";
    if (v === true) return "true";
    if (v === false) return "false";
    if (typeof v === "string") return quote(v, ensureAscii);
    if (typeof v === "number") return numberText(v);
    if (v instanceof PyFloat) return floatRepr(v.value);
    if (typeof v === "bigint") return v.toString();
    const open = indent === undefined ? "" : "\n" + " ".repeat(indent * (depth + 1));
    const close = indent === undefined ? "" : "\n" + " ".repeat(indent * depth);
    if (Array.isArray(v)) {
      if (!v.length) return "[]";
      return "[" + open + v.map(x => write(x, depth + 1)).join(item + open) + close + "]";
    }
    if (typeof v === "object") {
      let entries = v instanceof Map ? [...v.entries()] : Object.entries(v as object);
      entries = entries.filter(([, x]) => x !== undefined);
      if (sortKeys) entries.sort(([a], [b]) => cpCompare(String(a), String(b)));
      if (!entries.length) return "{}";
      return "{" + open + entries.map(([k, x]) => quote(String(k), ensureAscii) + colon + write(x, depth + 1)).join(item + open) + close + "}";
    }
    throw new TypeError(`Object of type ${typeof v} is not JSON serializable`);
  };
  return write(value, 0);
}

/** pydantic_core.to_json(value, indent=2).decode(): FastMCP's text for a tool result. */
export function toJson(value: unknown): string {
  return dumps(value, { indent: 2, ensureAscii: false });
}

/** Python's json.JSONDecodeError message text (lineno is what settings errors report). */
export class JSONDecodeError extends Error {
  constructor(message: string, readonly lineno: number, readonly colno: number, readonly pos: number) {
    super(`${message}: line ${lineno} column ${colno} (char ${pos})`);
    this.name = "JSONDecodeError";
  }
}

/**
 * json.loads. Whole numbers written as floats come back as PyFloat; NaN and Infinity are accepted
 * as Python accepts them. Objects keep key order as written, except that JavaScript lists
 * integer-like keys first: use loadsMap where that order matters.
 */
export function loads(text: string): any {
  let i = 0;
  const n = text.length;
  const where = (at: number) => {
    const before = text.slice(0, at);
    const lineno = before.split("\n").length;
    const colno = at - (before.lastIndexOf("\n") + 1) + 1;
    return [lineno, colno, at] as const;
  };
  const fail = (message: string, at = i): never => { throw new JSONDecodeError(message, ...where(at)); };
  const ws = () => { while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++; };
  const value = (): any => {
    ws();
    if (i >= n) fail("Expecting value");
    const c = text[i];
    if (c === "{") {
      i++;
      const obj: Record<string, any> = {};
      ws();
      if (text[i] === "}") { i++; return obj; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("Expecting property name enclosed in double quotes");
        const k = string();
        ws();
        if (text[i] !== ":") fail("Expecting ':' delimiter");
        i++;
        obj[k] = value();
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return obj; }
        fail("Expecting ',' delimiter");
      }
    }
    if (c === "[") {
      i++;
      const arr: any[] = [];
      ws();
      if (text[i] === "]") { i++; return arr; }
      for (;;) {
        arr.push(value());
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return arr; }
        fail("Expecting ',' delimiter");
      }
    }
    if (c === '"') return string();
    if (text.startsWith("null", i)) { i += 4; return null; }
    if (text.startsWith("true", i)) { i += 4; return true; }
    if (text.startsWith("false", i)) { i += 5; return false; }
    if (text.startsWith("NaN", i)) { i += 3; return new PyFloat(NaN); }
    if (text.startsWith("Infinity", i)) { i += 8; return new PyFloat(Infinity); }
    if (text.startsWith("-Infinity", i)) { i += 9; return new PyFloat(-Infinity); }
    const m = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?/.exec(text.slice(i, i + 400));
    if (!m) fail("Expecting value");
    i += m![0].length;
    const v = Number(m![0]);
    return m![1] !== undefined || m![2] !== undefined ? pyFloat(v) : v;
  };
  const string = (): string => {
    const start = i;
    i++;
    let out = "";
    for (;;) {
      if (i >= n) fail("Unterminated string starting at", start);
      const c = text[i];
      if (c === '"') { i++; return out; }
      if (c === "\\") {
        const e = text[i + 1];
        const map: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e in map) { out += map[e]; i += 2; continue; }
        if (e === "u") {
          const h = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(h)) fail("Invalid \\uXXXX escape", i + 1);
          out += String.fromCharCode(parseInt(h, 16));
          i += 6;
          continue;
        }
        fail("Invalid \\escape", i);
      }
      if (c.charCodeAt(0) < 0x20) fail("Invalid control character at", i);
      out += c;
      i++;
    }
  };
  const result = value();
  ws();
  if (i < n) fail("Extra data");
  return result;
}
