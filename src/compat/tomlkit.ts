/**
 * The edits clients.py made to Codex's config.toml through tomlkit 0.15, on the text itself: every
 * byte outside the edited table stays as written, and the edited table comes out as tomlkit wrote
 * it (its key order, `key = value` spacing, string escapes, blank lines between tables, and the
 * places tomlkit inserts or keeps whitespace). test/fixtures/tomlkit-codex.json holds tomlkit's
 * own output for the shapes covered here.
 *
 * Covered: a server table written as `[parent.name]` headers (with sub-tables such as
 * `[parent.name.env]`), its parent as `[parent]`/`[parent.x]` headers, root dotted keys, or
 * absent. Other shapes (the parent or the server as an inline table or dotted keys, a server table
 * split across the file) raise TomlUnsupported; tomlkit handled them, this editor refuses them
 * without changing the file.
 */

export class TomlUnsupported extends Error {}

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };

interface Header {
  kind: "header"; start: number; end: number; aot: boolean;
  path: string[]; raw: string[]; nameText: string; indent: string; rest: string;
}
interface KV {
  kind: "kv"; start: number; end: number; key: string[];
  indent: string; keyText: string; sep: string; value: string; rest: string;
}
interface Plain { kind: "comment" | "ws"; start: number; end: number }
type Item = Header | KV | Plain;

// ---------------------------------------------------------------------------------------------
// Scanning (the text is valid TOML: smol-toml has parsed it first)

function lineEnd(text: string, p: number): number {
  const nl = text.indexOf("\n", p);
  return nl < 0 ? text.length : nl + 1;
}

function skipSpaces(text: string, p: number): number {
  while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
  return p;
}

/** A dotted key from p: its parts, their texts as written (spaces included), and where it ends. */
function keyPath(text: string, p: number): { path: string[]; raw: string[]; end: number } {
  const path: string[] = [], raw: string[] = [];
  for (;;) {
    const segment = p;
    p = skipSpaces(text, p);
    const start = p;
    if (text[p] === '"') {
      p++;
      let value = "";
      while (text[p] !== '"') {
        if (text[p] === "\\") {
          const e = text[p + 1];
          const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
          if (e in simple) { value += simple[e]; p += 2; continue; }
          if (e === "u" || e === "U") {
            const size = e === "u" ? 4 : 8;
            value += String.fromCodePoint(parseInt(text.slice(p + 2, p + 2 + size), 16));
            p += 2 + size;
            continue;
          }
          if (e === "x") { value += String.fromCharCode(parseInt(text.slice(p + 2, p + 4), 16)); p += 4; continue; }
        }
        value += text[p++];
      }
      p++;
      path.push(value);
    } else if (text[p] === "'") {
      const close = text.indexOf("'", p + 1);
      path.push(text.slice(p + 1, close));
      p = close + 1;
    } else {
      while (p < text.length && /[A-Za-z0-9_\-]/.test(text[p])) p++;
      path.push(text.slice(start, p));
    }
    const after = skipSpaces(text, p);
    // As tomlkit's Key.as_string() gives a header's parts: with the spaces around them.
    raw.push(text.slice(segment, after));
    if (text[after] === ".") { p = after + 1; continue; }
    return { path, raw, end: p };
  }
}

/** The end of a string value starting at p (any of the four kinds). */
function stringEnd(text: string, p: number): number {
  const q = text[p];
  if (text.startsWith(q.repeat(3), p)) {
    let i = p + 3;
    for (;;) {
      if (q === '"' && text[i] === "\\") { i += 2; continue; }
      if (text.startsWith(q.repeat(3), i)) {
        let close = i;
        // Up to two quotes may end the content right before the closing delimiter.
        while (text[close + 3] === q && close - i < 2) close++;
        return close + 3;
      }
      i++;
    }
  }
  let i = p + 1;
  while (text[i] !== q) i += q === '"' && text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/** The end of the value starting at p. */
function valueEnd(text: string, p: number): number {
  const c = text[p];
  if (c === '"' || c === "'") return stringEnd(text, p);
  if (c === "[" || c === "{") {
    let depth = 0, i = p;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"' || ch === "'") { i = stringEnd(text, i); continue; }
      if (ch === "#") { i = lineEnd(text, i); continue; }
      if (ch === "[" || ch === "{") depth++;
      if (ch === "]" || ch === "}") { depth--; if (!depth) return i + 1; }
      i++;
    }
    return i;
  }
  let i = p;
  while (i < text.length && !" \t\r\n#".includes(text[i])) i++;
  // A date-time may separate the date and the time with one space.
  if (/^\d{4}-\d{2}-\d{2}$/.test(text.slice(p, i)) && text[i] === " " && /\d/.test(text[i + 1] ?? "")) {
    i++;
    while (i < text.length && !" \t\r\n#".includes(text[i])) i++;
  }
  return i;
}

function scan(text: string): Item[] {
  const items: Item[] = [];
  let i = 0;
  while (i < text.length) {
    const start = i;
    const j = skipSpaces(text, i);
    if (j >= text.length) { items.push({ kind: "ws", start, end: text.length }); break; }
    if (text[j] === "\n" || (text[j] === "\r" && text[j + 1] === "\n")) {
      i = text[j] === "\n" ? j + 1 : j + 2;
      items.push({ kind: "ws", start, end: i });
      continue;
    }
    if (text[j] === "#") {
      i = lineEnd(text, j);
      items.push({ kind: "comment", start, end: i });
      continue;
    }
    if (text[j] === "[") {
      const aot = text[j + 1] === "[";
      const open = j + (aot ? 2 : 1);
      const key = keyPath(text, open);
      const close = text.indexOf(aot ? "]]" : "]", key.end);
      const after = close + (aot ? 2 : 1);
      i = lineEnd(text, after);
      items.push({
        kind: "header", start, end: i, aot, path: key.path, raw: key.raw,
        nameText: text.slice(open, close), indent: text.slice(start, j), rest: text.slice(after, i),
      });
      continue;
    }
    const key = keyPath(text, j);
    const equals = text.indexOf("=", key.end);
    const v0 = skipSpaces(text, equals + 1);
    const v1 = valueEnd(text, v0);
    i = lineEnd(text, v1);
    items.push({
      kind: "kv", start, end: i, key: key.path, indent: text.slice(start, j), keyText: text.slice(j, key.end),
      sep: text.slice(key.end, v0), value: text.slice(v0, v1), rest: text.slice(v1, i),
    });
  }
  return items;
}

// ---------------------------------------------------------------------------------------------
// Rendering, as tomlkit renders new items

const BARE = /^[A-Za-z0-9_-]+$/;
const ESCAPES: Record<string, string> = { "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", "\x1b": "\\e", '"': '\\"', "\\": "\\\\" };

function basicString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ESCAPES[ch]) out += ESCAPES[ch];
    else if (c < 0x20 || c === 0x7f) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += ch;
  }
  return out + '"';
}

const renderKey = (key: string): string => (BARE.test(key) ? key : basicString(key));

export function renderValue(value: TomlValue): string {
  if (typeof value === "string") return basicString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return "[" + value.map(renderValue).join(", ") + "]";
  return "{" + Object.entries(value).map(([k, v]) => `${renderKey(k)} = ${renderValue(v)}`).join(", ") + "}";
}

const isTable = (v: TomlValue): v is { [key: string]: TomlValue } => typeof v === "object" && v !== null && !Array.isArray(v);

/** A new table from a dict: its values, then its sub-tables, each after a blank line. */
function renderTable(name: string, value: { [key: string]: TomlValue }, head: { indent: string; rest: string }): string {
  let out = `${head.indent}[${name}]${head.rest}`;
  let body = false;
  for (const [k, v] of Object.entries(value)) {
    if (isTable(v)) continue;
    out += `${renderKey(k)} = ${renderValue(v)}\n`;
    body = true;
  }
  for (const [k, v] of Object.entries(value)) {
    if (!isTable(v)) continue;
    out += renderTable(`${name}.${renderKey(k)}`, v, { indent: body ? "\n" : "", rest: "\n" });
    body = true;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The document's tables

const startsWith = (path: string[], prefix: string[]) => prefix.every((part, i) => path[i] === part);

/** Index range [first, last) of the first contiguous run of headers under prefix. */
function run(items: Item[], prefix: string[], from = 0, to = items.length): [number, number] | null {
  let first = -1;
  for (let i = from; i < to; i++) {
    const item = items[i];
    if (item.kind !== "header") continue;
    if (first < 0) {
      if (startsWith(item.path, prefix)) first = i;
    } else if (!startsWith(item.path, prefix)) {
      return [first, i];
    }
  }
  return first < 0 ? null : [first, to];
}

/** Another run of headers under prefix after the first one (a table split across the file). */
function split(items: Item[], prefix: string[], range: [number, number], to = items.length): boolean {
  return run(items, prefix, range[1], to) !== null;
}

const offset = (items: Item[], index: number, text: string) => (index < items.length ? items[index].start : text.length);

/** tomlkit's indent for a table appended after the given items: "\n" unless they end in whitespace. */
function appendIndent(body: Item[]): string {
  if (!body.length) return "";
  return body[body.length - 1].kind === "ws" ? "" : "\n";
}

interface Located {
  items: Item[];
  /** The parent's first run of headers, if it has headers. */
  parent: [number, number] | null;
  /** The server's run of headers inside it. */
  server: [number, number] | null;
}

function locate(text: string, parent: string, name: string): Located {
  const items = scan(text);
  const root = items.findIndex(item => item.kind === "header");
  const rootItems = root < 0 ? items : items.slice(0, root);
  for (const item of rootItems) {
    if (item.kind !== "kv" || item.key[0] !== parent) continue;
    // `parent = {…}` or `parent.name… = …` at the root: shapes this editor does not change.
    if (item.key.length === 1 || item.key[1] === name) throw new TomlUnsupported(`${parent} is written as an inline table or dotted keys`);
  }
  const parentRun = run(items, [parent]);
  if (parentRun && split(items, [parent, name], parentRun)) throw new TomlUnsupported(`${parent}.${name} is split across the file`);
  const server = parentRun ? run(items, [parent, name], ...parentRun) : null;
  if (server && split(items, [parent, name], server, parentRun![1])) throw new TomlUnsupported(`${parent}.${name} is split across the file`);
  if (parentRun) {
    // The server written as a value of the [parent] table.
    for (let i = parentRun[0] + 1; i < parentRun[1] && items[i].kind !== "header"; i++) {
      const item = items[i];
      if (item.kind === "kv" && item.key[0] === name) throw new TomlUnsupported(`${parent}.${name} is written as an inline table or dotted keys`);
    }
  }
  return { items, parent: parentRun, server };
}

/** servers[name] = value for a server that is not there yet. */
export function addTable(text: string, parent: string, name: string, value: { [key: string]: TomlValue }): string {
  const { items, parent: parentRun } = locate(text, parent, name);
  if (!parentRun) {
    return text + renderTable(`${parent}.${renderKey(name)}`, value, { indent: appendIndent(items), rest: "\n" });
  }
  const [first, last] = parentRun;
  const head = items[first] as Header;
  // An explicit [parent] table's own body, or the super table's children.
  const body = head.path.length === 1 ? items.slice(first + 1, last) : items.slice(first, last);
  const at = offset(items, last, text);
  const table = renderTable(`${head.raw[0]}.${renderKey(name)}`, value, { indent: appendIndent(body), rest: "\n" });
  return text.slice(0, at) + table + text.slice(at);
}

/** servers[name] = value replacing the server's whole table (tomlkit's _replace_at). */
export function replaceTable(text: string, parent: string, name: string, value: { [key: string]: TomlValue }): string {
  const { items, parent: parentRun, server } = locate(text, parent, name);
  if (!server) throw new TomlUnsupported(`${parent}.${name} has no table to replace`);
  const [first, last] = server;
  const head = items[first] as Header;
  const own = head.path.length === 2;
  const display = head.raw.slice(0, 2).join(".");
  let table = renderTable(display, value, own ? { indent: head.indent, rest: head.rest } : { indent: "", rest: "\n" });
  // A cosmetic blank line after the new table when a sibling table follows it, or when the old one
  // (without sub-tables) ended with one.
  const siblings = last < parentRun![1];
  const headers = items.slice(first, last).filter(item => item.kind === "header").length;
  const endedBlank = own && headers === 1 && items[last - 1].kind === "ws";
  if (siblings || endedBlank) table += "\n";
  return text.slice(0, items[first].start) + table + text.slice(offset(items, last, text));
}

/** Remove the server's table and its sub-tables (del servers[name]); null when there is none. */
export function removeTable(text: string, parent: string, name: string): string | null {
  const { items, server } = locate(text, parent, name);
  if (!server) return null;
  let before = text.slice(0, items[server[0]].start);
  const after = text.slice(offset(items, server[1], text));
  // The blank line addTable put before the table goes with it, so connect/remove cycles do not
  // pile up blank lines (new in the port: Python never removed the table).
  if (/\n\n$/.test(before) && (after === "" || after.startsWith("\n"))) before = before.slice(0, -1);
  return before + after;
}

/**
 * existing.update(value) on the server's table: each key in turn replaced where it is (keeping how
 * it was written around the value) or added after the table's last value; a sub-table replaced
 * where it is or added after the others.
 */
export function updateTable(text: string, parent: string, name: string, value: { [key: string]: TomlValue }): string {
  const { items, server } = locate(text, parent, name);
  if (!server) throw new TomlUnsupported(`${parent}.${name} has no table to update`);
  const [first, last] = server;
  const head = items[first] as Header;
  if (head.path.length !== 2) throw new TomlUnsupported(`${parent}.${name} has no table of its own`);

  // The table's body: its values, comments and whitespace, then one entry per sub-table run.
  // `indent` is tomlkit's trivia.indent before the item's own text (a line break it inserted).
  type KvEntry = { kind: "kv"; key: string; indent: string; item: KV };
  type TableEntry = { kind: "table"; key: string; indent: string; header: Header | null; headers: number; text: string };
  type Entry = KvEntry | TableEntry | { kind: "comment" | "ws"; indent: string; text: string };
  const body: Entry[] = [];
  let i = first + 1;
  for (; i < last && items[i].kind !== "header"; i++) {
    const item = items[i];
    if (item.kind === "kv") {
      if (item.key.length !== 1) throw new TomlUnsupported(`${parent}.${name} has dotted keys`);
      body.push({ kind: "kv", key: item.key[0], indent: "", item });
    } else {
      body.push({ kind: item.kind as "comment" | "ws", indent: "", text: text.slice(item.start, item.end) });
    }
  }
  while (i < last) {
    const header = items[i] as Header;
    let j = i + 1;
    while (j < last && !(items[j].kind === "header" && (items[j] as Header).path[2] !== header.path[2])) j++;
    body.push({
      kind: "table", key: header.path[2], indent: "", header: header.path.length === 3 ? header : null,
      headers: items.slice(i, j).filter(x => x.kind === "header").length, text: text.slice(header.start, offset(items, j, text)),
    });
    i = j;
  }

  const entryText = (entry: Entry): string => {
    if (entry.kind === "kv") return entry.indent + entry.item.indent + entry.item.keyText + entry.item.sep + entry.item.value + entry.item.rest;
    return entry.indent + entry.text;
  };
  const endsBlank = (entry: Entry): boolean => {
    if (entry.kind === "ws") return true;
    if (entry.kind !== "table") return false;
    const scanned = scan(entry.text);
    return scanned.length > 0 && scanned[scanned.length - 1].kind === "ws";
  };
  /** previous_item.trivia.trail += "\n" for an item before an insertion that lacks a line end. */
  const terminate = (entry: Entry) => {
    if (endsBlank(entry)) return;
    if (entry.kind === "kv" && !entry.item.rest.includes("\n")) entry.item = { ...entry.item, rest: entry.item.rest + "\n" };
    else if (entry.kind === "comment" && !entry.text.includes("\n")) entry.text += "\n";
  };
  const display = head.nameText;

  for (const [key, v] of Object.entries(value)) {
    const at = body.findIndex(entry => (entry.kind === "kv" || entry.kind === "table") && entry.key === key);
    if (isTable(v)) {
      if (at >= 0 && body[at].kind !== "table") throw new TomlUnsupported(`${parent}.${name}.${key} is an inline table`);
      if (at >= 0) {
        const old = body[at] as TableEntry;
        let table = renderTable(`${display}.${old.header ? old.header.raw[2] : renderKey(key)}`, v,
          old.header ? { indent: old.header.indent, rest: old.header.rest } : { indent: "", rest: "\n" });
        const later = at < body.length - 1;
        const endedBlank = old.header !== null && old.headers === 1 && endsBlank(old);
        if (later || endedBlank) table += "\n";
        body[at] = { ...old, text: table, header: null, headers: 1 };
      } else {
        const previous = body.length ? body[body.length - 1] : null;
        const indent = previous && !endsBlank(previous) ? "\n" : "";
        body.push({ kind: "table", key, indent: "", header: null, headers: 1, text: renderTable(`${display}.${renderKey(key)}`, v, { indent, rest: "\n" }) });
      }
      continue;
    }
    const rendered = renderValue(v);
    if (at >= 0) {
      const entry = body[at];
      if (entry.kind !== "kv") throw new TomlUnsupported(`${parent}.${name}.${key} is a table`);
      entry.item = { ...entry.item, value: rendered };
      continue;
    }
    // _get_last_index_before_table: after the last value or comment that precedes the sub-tables.
    let insert = 0;
    for (let k = 0; k < body.length; k++) {
      const entry = body[k];
      if (entry.kind === "ws") continue;
      if (entry.kind === "table") break;
      insert = k + 1;
    }
    const added: KvEntry = {
      kind: "kv", key, indent: "",
      item: { kind: "kv", start: 0, end: 0, key: [key], indent: "", keyText: renderKey(key), sep: " = ", value: rendered, rest: "\n" },
    };
    if (insert < body.length) {
      const after = body[insert];
      if (after.kind === "table" && !(after.indent + (after.header?.indent ?? "")).includes("\n")) after.indent = "\n" + after.indent;
      if (insert > 0) terminate(body[insert - 1]);
      body.splice(insert, 0, added);
    } else {
      if (body.length) terminate(body[body.length - 1]);
      body.push(added);
    }
  }
  return text.slice(0, head.end) + body.map(entryText).join("") + text.slice(offset(items, last, text));
}
