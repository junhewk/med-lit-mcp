/**
 * The part of xml.etree.ElementTree med-lit uses (from article-review's compat/etree.ts):
 * tags in Clark notation ({namespace}local), attributes likewise when prefixed, `text` and `tail`,
 * iter/find/findall. Entity declarations are refused (defusedxml's forbid_entities); a DTD without
 * them is read, as defusedxml allows. Only the five predefined entities and character references
 * are expanded; comments and processing instructions are dropped, joining the text around them.
 */
import { XMLParser } from "fast-xml-parser";

export class XmlError extends Error {}

export class Element {
  text: string | null = null;
  tail: string | null = null;
  readonly children: Element[] = [];
  constructor(readonly tag: string, readonly attrib: Record<string, string>) {}
  *iter(tag?: string): Generator<Element> {
    if (tag === undefined || this.tag === tag) yield this;
    for (const c of this.children) yield* c.iter(tag);
  }
  /** A path of child tags separated by "/", as ElementTree's find takes it. */
  findall(path: string): Element[] {
    let level: Element[] = [this];
    // Steps are split at "/" outside {namespace} braces, whose URIs contain "/" themselves.
    for (const step of path.match(/(?:\{[^}]*\}|[^/{])+/g) ?? []) level = level.flatMap(e => e.children.filter(c => c.tag === step));
    return level;
  }
  find(path: string): Element | null { return this.findall(path)[0] ?? null; }
  get(name: string, fallback?: string): string | undefined { return Object.hasOwn(this.attrib, name) ? this.attrib[name] : fallback; }
}

const XML_NS = "http://www.w3.org/XML/1998/namespace";
const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: "", removeNSPrefix: false,
  parseTagValue: false, parseAttributeValue: false, trimValues: false, processEntities: false, cdataPropName: "#cdata",
  ignoreDeclaration: true, ignorePiTags: true, commentPropName: false as unknown as string, allowBooleanAttributes: false });

const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function unescape(s: string): string {
  return s.replace(/&([^;&\s]*);?/g, (all, name: string) => {
    if (!all.endsWith(";")) throw new XmlError("not well-formed (invalid token)");
    if (name in PREDEFINED) return PREDEFINED[name];
    const code = /^#x([0-9a-fA-F]+)$/.exec(name)?.[1] ?? /^#([0-9]+)$/.exec(name)?.[1];
    if (code === undefined) throw new XmlError(`undefined entity &${name};`);
    const n = parseInt(code, name.startsWith("#x") ? 16 : 10);
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) || n === 0) throw new XmlError("reference to invalid character number");
    return String.fromCodePoint(n);
  });
}

/** The text of an XML part from its bytes: a BOM or the declared encoding, else UTF-8. */
export function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const declared = /^\s*<\?xml[^>]*encoding=["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1]?.toLowerCase();
  try { return new TextDecoder(declared && declared !== "utf8" ? declared : "utf-8", { fatal: true }).decode(bytes); }
  catch { throw new XmlError("not well-formed (invalid token)"); }
}

export function fromstring(input: Uint8Array | string): Element {
  // As expat: line ends become \n before anything else, and a character XML 1.0 forbids is refused.
  const text = (typeof input === "string" ? input : decode(input)).replace(/\r\n?/g, "\n");
  if (/[^\t\n\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text)) throw new XmlError("not well-formed (invalid token)");
  if (/<!ENTITY/i.test(text)) throw new XmlError("entity declarations are not accepted");
  let nodes: any[];
  try { nodes = parser.parse(text, true); } catch (e) { throw new XmlError((e as Error).message ?? String(e)); }
  const tagOf = (n: any) => Object.keys(n).find(k => k !== ":@")!;
  const build = (n: any, scope: Record<string, string>): Element => {
    const name = tagOf(n), raw: Record<string, string> = n[":@"] ?? {};
    const inScope = { ...scope };
    for (const [k, v] of Object.entries(raw)) {
      if (k === "xmlns") inScope[""] = unescape(v); else if (k.startsWith("xmlns:")) inScope[k.slice(6)] = unescape(v);
    }
    const clark = (qname: string, element: boolean) => {
      const i = qname.indexOf(":");
      if (i < 0) return element && inScope[""] ? `{${inScope[""]}}${qname}` : qname;
      const prefix = qname.slice(0, i), uri = prefix === "xml" ? XML_NS : inScope[prefix];
      if (uri === undefined) throw new XmlError(`unbound prefix ${prefix}`);
      return `{${uri}}${qname.slice(i + 1)}`;
    };
    const attrib: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (k !== "xmlns" && !k.startsWith("xmlns:")) attrib[clark(k, false)] = unescape(v);
    const element = new Element(clark(name, true), attrib);
    let last: Element | null = null;
    const add = (s: string) => {
      if (last) last.tail = (last.tail ?? "") + s; else element.text = (element.text ?? "") + s;
    };
    for (const child of n[name] ?? []) {
      const t = tagOf(child);
      if (t === "#text") add(unescape(String(child["#text"])));
      else if (t === "#cdata") add((child["#cdata"] ?? []).map((c: any) => String(c["#text"] ?? "")).join(""));
      else if (t.startsWith("?") || t.startsWith("!")) continue;
      else { const c = build(child, inScope); element.children.push(c); last = c; }
    }
    return element;
  };
  const roots = nodes.filter(n => { const t = tagOf(n); return t !== "#text" && !t.startsWith("?") && !t.startsWith("!"); });
  if (roots.length !== 1) throw new XmlError(roots.length ? "junk after document element" : "no element found");
  return build(roots[0], {});
}
