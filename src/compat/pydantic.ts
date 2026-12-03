/**
 * Validation of JSON values against the JSON Schema pydantic generated for Python med-lit-mcp's
 * models, with pydantic's lax-mode coercions and error messages.
 *
 * Python validated tool arguments with pydantic models and published their JSON Schema. The port
 * publishes that same schema (src/surface/) and validates against it here, so both agree by
 * construction. Covered: the shapes med-lit's models use (str with length and pattern limits,
 * date strings, int with bounds, bool, Literal, Optional, list, dict, nested models with
 * extra="forbid"). Coercions follow pydantic 2 in Python lax mode: "7" and 7.0 and True are ints,
 * 0/1 and "yes"/"no" are bools. Error text follows pydantic_core's ValidationError str().
 */
import { PyFloat } from "./json.ts";
import { ValueError, pyLen, pyTypeName, repr } from "./py.ts";

export type Loc = (string | number)[];
export interface PydError { type: string; loc: Loc; msg: string; input: unknown }
type Node = Record<string, any>;
/** A field validator: return the value to keep, or throw ValueError for a "value_error". */
export type Hook = (value: unknown) => unknown;
export interface Options {
  /** The schema's $defs, for a schema that uses $ref (the settings schema). */
  defs?: Record<string, Node>;
  /** mode="before" validators by dotted field path (list indexes as "*"). */
  before?: Record<string, Hook>;
  /** mode="after" validators by dotted field path. */
  after?: Record<string, Hook>;
}

const PYDANTIC_DOCS = "https://errors.pydantic.dev/2.13/v/";

export class ValidationError extends ValueError {
  override readonly pyType: string = "ValidationError";
  constructor(readonly title: string, readonly errors: PydError[]) {
    super(formatErrors(title, errors));
  }
}

/** pydantic_core's ValidationError str(). */
export function formatErrors(title: string, errors: PydError[]): string {
  const lines = [`${errors.length} validation error${errors.length === 1 ? "" : "s"} for ${title}`];
  for (const e of errors) {
    if (e.loc.length) lines.push(e.loc.join("."));
    lines.push(`  ${e.msg} [type=${e.type}, input_value=${truncate(repr(e.input))}, input_type=${pyTypeName(e.input)}]`);
    lines.push(`    For further information visit ${PYDANTIC_DOCS}${e.type}`);
  }
  return lines.join("\n");
}

/** pydantic_core shortens an input repr over 50 UTF-8 bytes to its first 25 and last 24 bytes. */
function truncate(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= 50) return text;
  let head = 25;
  while (head > 0 && (bytes[head] & 0xc0) === 0x80) head--;
  let tail = bytes.length - 24;
  while (tail < bytes.length && (bytes[tail] & 0xc0) === 0x80) tail++;
  return bytes.subarray(0, head).toString("utf8") + "..." + bytes.subarray(tail).toString("utf8");
}

const isDict = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof PyFloat);

/** "Input should be 'a', 'b' or 'c'" */
function expected(values: unknown[]): string {
  const shown = values.map(repr);
  return shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(", ")} or ${shown[shown.length - 1]}`;
}

const TRUE = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE = new Set(["0", "off", "f", "false", "n", "no"]);

export interface Result { value: unknown; errors: PydError[] }

/** Validate `input` against a schema node; returns the coerced value and any errors. */
export function validate(schema: Node, input: unknown, options: Options = {}, loc: Loc = []): Result {
  const errors: PydError[] = [];
  const value = check(schema, input, loc, errors, options);
  return { value, errors };
}

/** Validate a model's data; throws ValidationError (title as pydantic names it) on failure. */
export function validateModel(schema: Node, input: unknown, title: string, options: Options = {}): any {
  const { value, errors } = validate(schema, input, { defs: schema.$defs, ...options });
  if (errors.length) throw new ValidationError(title, errors);
  return value;
}

const pathOf = (loc: Loc) => loc.map(p => typeof p === "number" ? "*" : p).join(".");

function resolve(node: Node, options: Options): Node {
  while (node && typeof node.$ref === "string") {
    const name = node.$ref.replace(/^#\/\$defs\//, "");
    const target = options.defs?.[name];
    if (!target) throw new Error(`cannot resolve ${node.$ref}`);
    const { $ref: _ref, ...rest } = node;
    node = { ...target, ...rest };
  }
  return node;
}

function check(raw: Node, input: unknown, loc: Loc, errors: PydError[], options: Options): unknown {
  const path = pathOf(loc);
  if (options.before?.[path]) {
    try { input = options.before[path](input); }
    catch (e) { return valueError(e, input, loc, errors); }
  }
  const node = resolve(raw, options);
  const before = errors.length;
  let out = checkType(node, input, loc, errors, options);
  if (errors.length === before && options.after?.[path]) {
    try { out = options.after[path](out); }
    catch (e) { return valueError(e, input, loc, errors); }
  }
  return out;
}

function valueError(e: unknown, input: unknown, loc: Loc, errors: PydError[]): unknown {
  if (!(e instanceof ValueError)) throw e;
  errors.push({ type: "value_error", loc, msg: `Value error, ${e.message}`, input });
  return input;
}

function checkType(node: Node, input: unknown, loc: Loc, errors: PydError[], options: Options): unknown {
  const fail = (type: string, msg: string, value: unknown = input) => { errors.push({ type, loc, msg, input: value }); return input; };

  if (Array.isArray(node.anyOf)) {
    const branches = node.anyOf.map((b: Node) => resolve(b, options));
    const nullable = branches.some((b: Node) => b.type === "null");
    const others = branches.filter((b: Node) => b.type !== "null");
    if (input === null && nullable) return null;
    if (others.length === 1) return check(others[0], input, loc, errors, options);
    // A real union (none in med-lit's schemas): the first branch that validates.
    for (const b of others) {
      const trial: PydError[] = [];
      const v = check(b, input, loc, trial, options);
      if (!trial.length) return v;
    }
    return fail("union_type", "Input should match one of the union members");
  }

  if (Array.isArray(node.enum)) {
    const hit = node.enum.find((v: unknown) => v === input || (typeof v === "number" && Number(input) === v && typeof input === "number"));
    if (hit === undefined) return fail("literal_error", `Input should be ${expected(node.enum)}`);
    return hit;
  }
  if ("const" in node) {
    if (node.const !== input) return fail("literal_error", `Input should be ${expected([node.const])}`);
    return input;
  }

  switch (node.type) {
    case "string": {
      if (node.format === "date") return checkDate(input, fail);
      if (typeof input !== "string") return fail("string_type", "Input should be a valid string");
      const length = pyLen(input);
      if (node.minLength !== undefined && length < node.minLength) {
        return fail("string_too_short", `String should have at least ${node.minLength} character${node.minLength === 1 ? "" : "s"}`);
      }
      if (node.maxLength !== undefined && length > node.maxLength) {
        return fail("string_too_long", `String should have at most ${node.maxLength} character${node.maxLength === 1 ? "" : "s"}`);
      }
      if (node.pattern !== undefined && !new RegExp(node.pattern, "u").test(input)) {
        return fail("string_pattern_mismatch", `String should match pattern '${node.pattern}'`);
      }
      return input;
    }
    case "integer": {
      let v: number;
      if (typeof input === "boolean") v = Number(input);
      else if (typeof input === "number" || input instanceof PyFloat) {
        v = Number(input);
        if (!Number.isFinite(v)) return fail("finite_number", "Input should be a finite number");
        if (!Number.isInteger(v)) return fail("int_from_float", "Input should be a valid integer, got a number with a fractional part");
      } else if (typeof input === "string") {
        const t = input.trim().replace(/_/g, "");
        if (!/^[-+]?\d+$/.test(t)) return fail("int_parsing", "Input should be a valid integer, unable to parse string as an integer");
        v = Number(t);
      } else return fail("int_type", "Input should be a valid integer");
      if (node.minimum !== undefined && v < node.minimum) return fail("greater_than_equal", `Input should be greater than or equal to ${node.minimum}`);
      if (node.maximum !== undefined && v > node.maximum) return fail("less_than_equal", `Input should be less than or equal to ${node.maximum}`);
      if (node.exclusiveMinimum !== undefined && v <= node.exclusiveMinimum) return fail("greater_than", `Input should be greater than ${node.exclusiveMinimum}`);
      if (node.exclusiveMaximum !== undefined && v >= node.exclusiveMaximum) return fail("less_than", `Input should be less than ${node.exclusiveMaximum}`);
      return v;
    }
    case "number": {
      let v: number;
      if (typeof input === "boolean") v = Number(input);
      else if (typeof input === "number" || input instanceof PyFloat) v = Number(input);
      else if (typeof input === "string" && input.trim() !== "" && !Number.isNaN(Number(input.trim()))) v = Number(input.trim());
      else if (typeof input === "string") return fail("float_parsing", "Input should be a valid number, unable to parse string as a number");
      else return fail("float_type", "Input should be a valid number");
      if (node.minimum !== undefined && v < node.minimum) return fail("greater_than_equal", `Input should be greater than or equal to ${node.minimum}`);
      if (node.maximum !== undefined && v > node.maximum) return fail("less_than_equal", `Input should be less than or equal to ${node.maximum}`);
      return v;
    }
    case "boolean": {
      if (typeof input === "boolean") return input;
      if (typeof input === "number" || input instanceof PyFloat) {
        const v = Number(input);
        if (v === 0 || v === 1) return v === 1;
        // An int other than 0 or 1 cannot be interpreted; a float is not a boolean at all.
        if (input instanceof PyFloat || !Number.isInteger(v)) return fail("bool_type", "Input should be a valid boolean");
        return fail("bool_parsing", "Input should be a valid boolean, unable to interpret input");
      }
      if (typeof input === "string") {
        const t = input.trim().toLowerCase();
        if (TRUE.has(t)) return true;
        if (FALSE.has(t)) return false;
        return fail("bool_parsing", "Input should be a valid boolean, unable to interpret input");
      }
      return fail("bool_type", "Input should be a valid boolean");
    }
    case "null":
      if (input !== null) return fail("none_required", "Input should be None");
      return null;
    case "array": {
      if (!Array.isArray(input)) return fail("list_type", "Input should be a valid list");
      const out: unknown[] = [];
      const before = errors.length;
      input.forEach((item, i) => out.push(node.items ? check(node.items, item, [...loc, i], errors, options) : item));
      if (errors.length > before) return input;
      if (node.minItems !== undefined && out.length < node.minItems) {
        return fail("too_short", `List should have at least ${node.minItems} item${node.minItems === 1 ? "" : "s"} after validation, not ${out.length}`);
      }
      if (node.maxItems !== undefined && out.length > node.maxItems) {
        return fail("too_long", `List should have at most ${node.maxItems} item${node.maxItems === 1 ? "" : "s"} after validation, not ${out.length}`);
      }
      return out;
    }
    case "object": {
      if (node.properties) return checkModel(node, input, loc, errors, options, fail);
      if (!isDict(input)) return fail("dict_type", "Input should be a valid dictionary");
      const out: Record<string, unknown> = {};
      const values = node.additionalProperties && typeof node.additionalProperties === "object" ? node.additionalProperties : null;
      for (const [k, v] of Object.entries(input)) out[k] = values ? check(values, v, [...loc, k], errors, options) : v;
      return out;
    }
    default:
      return input; // Any
  }
}

function checkModel(node: Node, input: unknown, loc: Loc, errors: PydError[], options: Options,
  fail: (type: string, msg: string) => unknown): unknown {
  if (!isDict(input)) return fail("model_type", `Input should be a valid dictionary or instance of ${node.title}`);
  const out: Record<string, unknown> = {};
  const required = new Set<string>(node.required ?? []);
  for (const [name, raw] of Object.entries<Node>(node.properties)) {
    if (Object.hasOwn(input, name)) {
      out[name] = check(raw, input[name], [...loc, name], errors, options);
    } else if (required.has(name)) {
      errors.push({ type: "missing", loc: [...loc, name], msg: "Field required", input });
    } else {
      out[name] = defaultFor(raw, options);
    }
  }
  if (node.additionalProperties === false) {
    for (const [k, v] of Object.entries(input)) {
      if (!Object.hasOwn(node.properties, k)) errors.push({ type: "extra_forbidden", loc: [...loc, k], msg: "Extra inputs are not permitted", input: v });
    }
  }
  return out;
}

/**
 * A missing optional field's default: the schema's "default", else what the model's
 * default_factory makes (pydantic leaves those out of the schema): [] for a list, the nested
 * model's defaults for a model.
 */
export function defaultFor(raw: Node, options: Options = {}): unknown {
  if ("default" in raw) return structuredClone(raw.default);
  const node = resolve(raw, options);
  if (node.type === "array") return [];
  if (node.type === "object" && node.properties) {
    const { value } = validate(node, {}, options);
    return value;
  }
  if (node.type === "object") return {};
  return null;
}

/**
 * pydantic's lax date validation (pydantic-core DateValidator with speedate): an RFC 3339 date, or
 * a string of digits as a Unix timestamp at exactly midnight; failing that, the input is read as a
 * datetime (or a numeric timestamp) and accepted only at zero time. A datetime's parse error is
 * reported as date_from_datetime_parsing with speedate's wording.
 */
function checkDate(input: unknown, fail: (type: string, msg: string) => unknown): unknown {
  if (typeof input === "string") {
    const date = parseDate(input);
    if (typeof date !== "string") return date.value;
    const datetime = parseDateTime(input);
    if (typeof datetime === "string") {
      return fail("date_from_datetime_parsing", `Input should be a valid date or datetime, ${datetime}`);
    }
    return datetime.midnight ? datetime.date : fail("date_from_datetime_inexact", INEXACT);
  }
  if (typeof input === "number" || input instanceof PyFloat) {
    const stamp = fromTimestamp(Number(input), input instanceof PyFloat || !Number.isInteger(Number(input)));
    return stamp.midnight ? stamp.date : fail("date_from_datetime_inexact", INEXACT);
  }
  return fail("date_type", "Input should be a valid date");
}

const INEXACT = "Datetimes provided to dates should have zero time - e.g. be exact dates";
const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** speedate Date::parse_bytes_partial: the date part, or the error text. */
function dateParts(text: string): { year: number; month: number; day: number } | string {
  if (text.length < 10) return "input is too short";
  if (![0, 1, 2, 3].every(i => isDigit(text[i]))) return "invalid character in year";
  if (text[4] !== "-") return "invalid date separator, expected `-`";
  if (!isDigit(text[5]) || !isDigit(text[6])) return "invalid character in month";
  if (text[7] !== "-") return "invalid date separator, expected `-`";
  if (!isDigit(text[8]) || !isDigit(text[9])) return "invalid character in day";
  const year = Number(text.slice(0, 4)), month = Number(text.slice(5, 7)), day = Number(text.slice(8, 10));
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (days === undefined) return "month value is outside expected range of 1-12";
  if (day < 1 || day > days) return "day value is outside expected range";
  return { year, month, day };
}

/** speedate's int_parse_bytes: an int, a float, or neither. */
function number(text: string): { int?: number; float?: number } | null {
  if (/^[+-]?\d+$/.test(text)) return { int: Number(text) };
  if (/^[+-]?\d+\.\d*$/.test(text)) return { float: Number(text) };
  return null;
}

/** A Unix timestamp (seconds, or milliseconds beyond 2e10) as a UTC date, and whether it is midnight. */
function fromTimestamp(stamp: number, fractional: boolean): { date: string; midnight: boolean } {
  let seconds = stamp;
  if (Math.abs(stamp) > 20_000_000_000) seconds = stamp / 1000;
  const whole = Math.floor(seconds);
  const day = Math.floor(whole / 86400);
  const midnight = whole - day * 86400 === 0 && (!fractional || seconds === whole);
  const date = new Date(day * 86400 * 1000);
  return { date: `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`, midnight };
}

/** speedate Date::parse_bytes: { value } or the error text. */
function parseDate(text: string): { value: string } | string {
  const parts = dateParts(text);
  let error: string;
  if (typeof parts !== "string") {
    if (text.length === 10) return { value: text };
    error = "unexpected extra characters at the end of the input";
  } else {
    error = parts;
  }
  const n = number(text);
  if (n?.int !== undefined) {
    const stamp = fromTimestamp(n.int, false);
    return stamp.midnight ? { value: stamp.date } : "it is not an exact date";
  }
  if (n?.float !== undefined) {
    const stamp = fromTimestamp(n.float, true);
    return stamp.midnight ? { value: stamp.date } : "it is not an exact date";
  }
  return error;
}

/** speedate DateTime::parse_bytes: the date and whether its time is zero, or the error text. */
function parseDateTime(text: string): { date: string; midnight: boolean } | string {
  const parsed = rfc3339(text);
  if (typeof parsed !== "string") return parsed;
  const n = number(text);
  if (n?.int !== undefined) return fromTimestamp(n.int, false);
  if (n?.float !== undefined) return fromTimestamp(n.float, true);
  return parsed;
}

function rfc3339(text: string): { date: string; midnight: boolean } | string {
  const parts = dateParts(text);
  if (typeof parts === "string") return parts;
  const sep = text[10];
  if (sep !== "T" && sep !== "t" && sep !== " " && sep !== "_") return "invalid datetime separator, expected `T`, `t`, `_` or space";
  const at = 11;
  if (text.length < at + 5) return "input is too short";
  if (!isDigit(text[at]) || !isDigit(text[at + 1])) return "invalid character in hour";
  const hour = Number(text.slice(at, at + 2));
  if (hour > 23) return "hour value is outside expected range of 0-23";
  if (text[at + 2] !== ":") return "invalid time separator, expected `:`";
  if (!isDigit(text[at + 3]) || !isDigit(text[at + 4])) return "invalid character in minute";
  const minute = Number(text.slice(at + 3, at + 5));
  if (minute > 59) return "minute value is outside expected range of 0-59";
  let length = 5, second = 0, fraction = 0;
  if (text[at + 5] === ":") {
    if (!isDigit(text[at + 6]) || !isDigit(text[at + 7])) return "invalid character in second";
    second = Number(text.slice(at + 6, at + 8));
    if (second > 59) return "second value is outside expected range of 0-59";
    length = 8;
    if (text[at + 8] === "." || text[at + 8] === ",") {
      length = 9;
      let digits = "";
      while (isDigit(text[at + length])) { digits += text[at + length]; length += 1; }
      if (!digits) return "second fraction digits missing after `.`";
      // pydantic reads dates with microsecond overflow truncated: digits past the sixth are dropped.
      fraction = Number(digits.slice(0, 6));
    }
  }
  const tz = text[at + length];
  if (tz !== undefined) {
    if (tz === "Z" || tz === "z") {
      length += 1;
    } else {
      if (tz !== "+" && tz !== "-") return "invalid timezone sign";
      if (!isDigit(text[at + length + 1]) || !isDigit(text[at + length + 2])) return "invalid timezone hour";
      const tzHour = Number(text.slice(at + length + 1, at + length + 3));
      length += 3;
      if (text[at + length] === ":") length += 1;
      if (!isDigit(text[at + length]) || !isDigit(text[at + length + 1])) return "invalid timezone minute";
      const tzMinute = Number(text.slice(at + length, at + length + 2));
      length += 2;
      if (tzHour * 60 + tzMinute >= 24 * 60) return "timezone offset must be less than 24 hours";
    }
  }
  if (text.length > at + length) return "unexpected extra characters at the end of the input";
  const date = `${pad(parts.year, 4)}-${pad(parts.month, 2)}-${pad(parts.day, 2)}`;
  return { date, midnight: hour === 0 && minute === 0 && second === 0 && fraction === 0 };
}
