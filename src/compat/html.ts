/**
 * Python's html.unescape: numeric character references as Python decodes them (the HTML 5 rules for
 * invalid ones), and every named reference of html.entities.html5 (2,231 names, with the legacy
 * names that need no semicolon). html5-entities.json is that dict, written by Python 3.12 (unchanged since 3.3):
 *   python -c "import json, html.entities as e; json.dump(e.html5, open('html5-entities.json', 'w'),
 *     ensure_ascii=False, separators=(',', ':'), sort_keys=True)"
 */
import HTML5_ENTITIES from "./html5-entities.json" with { type: "json" };

const HTML5: Record<string, string> = HTML5_ENTITIES;

const INVALID_CHARREFS = new Map<number, string>([
  [0x00, "�"], [0x0d, "\r"], [0x80, "€"], [0x81, "\x81"], [0x82, "‚"], [0x83, "ƒ"], [0x84, "„"],
  [0x85, "…"], [0x86, "†"], [0x87, "‡"], [0x88, "ˆ"], [0x89, "‰"], [0x8a, "Š"],
  [0x8b, "‹"], [0x8c, "Œ"], [0x8d, "\x8d"], [0x8e, "Ž"], [0x8f, "\x8f"], [0x90, "\x90"], [0x91, "‘"],
  [0x92, "’"], [0x93, "“"], [0x94, "”"], [0x95, "•"], [0x96, "–"], [0x97, "—"],
  [0x98, "˜"], [0x99, "™"], [0x9a, "š"], [0x9b, "›"], [0x9c, "œ"], [0x9d, "\x9d"],
  [0x9e, "ž"], [0x9f, "Ÿ"],
]);
function invalidCodepoint(n: number): boolean {
  return (n >= 0x1 && n <= 0x8) || n === 0xb || (n >= 0xe && n <= 0x1f) || (n >= 0x7f && n <= 0x9f)
    || (n >= 0xfdd0 && n <= 0xfdef) || (n <= 0x10ffff && ((n & 0xffff) === 0xfffe || (n & 0xffff) === 0xffff));
}
const CHARREF = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu;

function replaceCharref(s: string): string {
  if (s[0] === "#") {
    // numeric charref
    const num = s[1] === "x" || s[1] === "X" ? parseInt(s.slice(2).replace(/;+$/, ""), 16) : parseInt(s.slice(1).replace(/;+$/, ""), 10);
    if (INVALID_CHARREFS.has(num)) return INVALID_CHARREFS.get(num)!;
    if ((num >= 0xd800 && num <= 0xdfff) || num > 0x10ffff) return "�";
    if (invalidCodepoint(num)) return "";
    return String.fromCodePoint(num);
  }
  // named charref
  if (Object.hasOwn(HTML5, s)) return HTML5[s];
  // find the longest matching name (as defined by the standard)
  const chars = Array.from(s);
  for (let x = chars.length - 1; x > 1; x--) {
    const prefix = chars.slice(0, x).join("");
    if (Object.hasOwn(HTML5, prefix)) return HTML5[prefix] + chars.slice(x).join("");
  }
  return "&" + s;
}

/** html.unescape(s) */
export function htmlUnescape(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(CHARREF, (_, ref: string) => replaceCharref(ref));
}
