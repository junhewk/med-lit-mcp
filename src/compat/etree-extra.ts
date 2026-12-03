/** ElementTree text and descendant-path operations needed by the search engine. */
import { Element } from "./etree.ts";
export { Element, XmlError, fromstring } from "./etree.ts";

export function* itertext(element: Element): Generator<string> {
  if (element.text) yield element.text;
  for (const child of element.children) {
    yield* itertext(child);
    if (child.tail) yield child.tail;
  }
}

/** Child and descendant axes, plus the attribute-equality predicates medsearch uses. */
export function findall(element: Element, path: string): Element[] {
  const steps = path.match(/\/\/|\/|(?:\{[^}]*\}|\[[^\]]*\]|[^/{\[])+/g) ?? [];
  let level = [element];
  let descendants = false;
  for (const step of steps) {
    if (step === ".") continue;
    if (step === "//") { descendants = true; continue; }
    if (step === "/") continue;
    const match = /^(.*?)(?:\[@([^=]+)=['"](.*?)['"]\])?$/.exec(step)!;
    const [, tag, attribute, value] = match;
    const matches = (node: Element) => (tag === "*" || node.tag === tag) && (attribute === undefined || node.attrib[attribute] === value);
    level = level.flatMap(node => {
      const candidates = descendants ? node.children.flatMap(child => [...child.iter()]) : node.children;
      return candidates.filter(matches);
    });
    descendants = false;
  }
  return level;
}

export function find(element: Element, path: string): Element | null { return findall(element, path)[0] ?? null; }
export function findtext(element: Element, path: string, fallback: string | null = null): string | null {
  const node = find(element, path);
  return node === null ? fallback : node.text ?? "";
}
export function* iterfind(element: Element, path: string): Generator<Element> { yield* findall(element, path); }
