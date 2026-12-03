/** urllib.parse.quote / quote_plus / urlencode as Python writes them (URLSearchParams differs on * and ~). */

const ALWAYS_SAFE = /[A-Za-z0-9_.\-~]/;

/** urllib.parse.quote(s, safe): UTF-8 bytes, %XX in upper case, `safe` characters kept. */
export function quote(s: string, safe = "/"): string {
  let out = "";
  for (const byte of Buffer.from(s, "utf8")) {
    const ch = String.fromCharCode(byte);
    out += byte < 0x80 && (ALWAYS_SAFE.test(ch) || safe.includes(ch)) ? ch : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** urllib.parse.quote_plus(s, safe=""): spaces as "+". */
export function quotePlus(s: string, safe = ""): string {
  if (!s.includes(" ")) return quote(s, safe);
  return quote(s, safe + " ").replace(/ /g, "+");
}

/** urllib.parse.unquote */
export function unquote(s: string): string {
  try { return decodeURIComponent(s.replace(/%(?![0-9a-fA-F]{2})/g, "%25")); } catch { return s; }
}

/** str() of a query value as urlencode prints it (True, None, 1.0 as Python). */
function str(v: unknown): string {
  if (v === true) return "True";
  if (v === false) return "False";
  if (v === null || v === undefined) return "None";
  return String(v);
}

/**
 * urllib.parse.urlencode(query, doseq=False): pairs in order, quote_plus on keys and values.
 * With doseq=True a list value gives one pair per item.
 */
export function urlencode(query: Record<string, unknown> | [string, unknown][], doseq = false): string {
  const pairs = Array.isArray(query) ? query : Object.entries(query);
  const out: string[] = [];
  for (const [k, v] of pairs) {
    if (doseq && Array.isArray(v)) for (const item of v) out.push(`${quotePlus(str(k))}=${quotePlus(str(item))}`);
    else out.push(`${quotePlus(str(k))}=${quotePlus(Array.isArray(v) ? `[${v.map(x => `'${x}'`).join(", ")}]` : str(v))}`);
  }
  return out.join("&");
}
