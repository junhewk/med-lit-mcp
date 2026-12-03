/** Lexical term matching: verbatim evidence checks and entity names without embeddings. */

import { SequenceMatcher } from "./compat/difflib.ts";
import { pyFloat } from "./compat/json.ts";
import { PY_WS, pyLen, pyRound, pySlice, pySplit, pyStrip, squash, stripChars } from "./compat/py.ts";

export const STOPWORDS: ReadonlySet<string> = new Set(
  ["a", "an", "and", "as", "at", "based", "by", "for", "from", "in", "into", "of", "on", "or", "the", "to", "using", "via", "with", "within"]
);

// str.translate tables: typographic dashes to "-", typographic quotes to ' and ".
const TRANSLATE_MAP: Record<string, string> = {};
for (const ch of "‐‑‒–—―−") TRANSLATE_MAP[ch] = "-";
for (const ch of "‘’‚‛′") TRANSLATE_MAP[ch] = "'";
for (const ch of "“”„‟″") TRANSLATE_MAP[ch] = '"';
const TRANSLATE_RE = new RegExp(`[${Object.keys(TRANSLATE_MAP).join("")}]`, "gu");
const translate = (s: string): string => s.replaceAll(TRANSLATE_RE, (m) => TRANSLATE_MAP[m]);

// str.casefold(): JavaScript's toLowerCase() is Python's str.lower(), which is not casefolding:
// full folds (ß → ss, ligatures, Cherokee, Greek iota subscripts) and the unconditional
// ς → σ fold are missing. The table below is every code point whose Python casefold differs
// from toLowerCase, generated from Python 3.14 (see port-notes/dsh.md); applying it after
// toLowerCase reproduces casefold, including Final_Sigma (lower gives ς, the table folds it
// to σ, as Python's context-free casefold does).
const CASEFOLD_MAP: Record<string, string> = {
  "µ": "μ",
  "ß": "ss",
  "ŉ": "ʼn",
  "ſ": "s",
  "ǰ": "ǰ",
  "ͅ": "ι",
  "ΐ": "ΐ",
  "ΰ": "ΰ",
  "ς": "σ",
  "ϐ": "β",
  "ϑ": "θ",
  "ϕ": "φ",
  "ϖ": "π",
  "ϰ": "κ",
  "ϱ": "ρ",
  "ϵ": "ε",
  "և": "եւ",
  "ᏸ": "Ᏸ",
  "ᏹ": "Ᏹ",
  "ᏺ": "Ᏺ",
  "ᏻ": "Ᏻ",
  "ᏼ": "Ᏼ",
  "ᏽ": "Ᏽ",
  "ᲀ": "в",
  "ᲁ": "д",
  "ᲂ": "о",
  "ᲃ": "с",
  "ᲄ": "т",
  "ᲅ": "т",
  "ᲆ": "ъ",
  "ᲇ": "ѣ",
  "ᲈ": "ꙋ",
  "ẖ": "ẖ",
  "ẗ": "ẗ",
  "ẘ": "ẘ",
  "ẙ": "ẙ",
  "ẚ": "aʾ",
  "ẛ": "ṡ",
  "ὐ": "ὐ",
  "ὒ": "ὒ",
  "ὔ": "ὔ",
  "ὖ": "ὖ",
  "ᾀ": "ἀι",
  "ᾁ": "ἁι",
  "ᾂ": "ἂι",
  "ᾃ": "ἃι",
  "ᾄ": "ἄι",
  "ᾅ": "ἅι",
  "ᾆ": "ἆι",
  "ᾇ": "ἇι",
  "ᾐ": "ἠι",
  "ᾑ": "ἡι",
  "ᾒ": "ἢι",
  "ᾓ": "ἣι",
  "ᾔ": "ἤι",
  "ᾕ": "ἥι",
  "ᾖ": "ἦι",
  "ᾗ": "ἧι",
  "ᾠ": "ὠι",
  "ᾡ": "ὡι",
  "ᾢ": "ὢι",
  "ᾣ": "ὣι",
  "ᾤ": "ὤι",
  "ᾥ": "ὥι",
  "ᾦ": "ὦι",
  "ᾧ": "ὧι",
  "ᾲ": "ὰι",
  "ᾳ": "αι",
  "ᾴ": "άι",
  "ᾶ": "ᾶ",
  "ᾷ": "ᾶι",
  "ι": "ι",
  "ῂ": "ὴι",
  "ῃ": "ηι",
  "ῄ": "ήι",
  "ῆ": "ῆ",
  "ῇ": "ῆι",
  "ῒ": "ῒ",
  "ΐ": "ΐ",
  "ῖ": "ῖ",
  "ῗ": "ῗ",
  "ῢ": "ῢ",
  "ΰ": "ΰ",
  "ῤ": "ῤ",
  "ῦ": "ῦ",
  "ῧ": "ῧ",
  "ῲ": "ὼι",
  "ῳ": "ωι",
  "ῴ": "ώι",
  "ῶ": "ῶ",
  "ῷ": "ῶι",
  "ꭰ": "Ꭰ",
  "ꭱ": "Ꭱ",
  "ꭲ": "Ꭲ",
  "ꭳ": "Ꭳ",
  "ꭴ": "Ꭴ",
  "ꭵ": "Ꭵ",
  "ꭶ": "Ꭶ",
  "ꭷ": "Ꭷ",
  "ꭸ": "Ꭸ",
  "ꭹ": "Ꭹ",
  "ꭺ": "Ꭺ",
  "ꭻ": "Ꭻ",
  "ꭼ": "Ꭼ",
  "ꭽ": "Ꭽ",
  "ꭾ": "Ꭾ",
  "ꭿ": "Ꭿ",
  "ꮀ": "Ꮀ",
  "ꮁ": "Ꮁ",
  "ꮂ": "Ꮂ",
  "ꮃ": "Ꮃ",
  "ꮄ": "Ꮄ",
  "ꮅ": "Ꮅ",
  "ꮆ": "Ꮆ",
  "ꮇ": "Ꮇ",
  "ꮈ": "Ꮈ",
  "ꮉ": "Ꮉ",
  "ꮊ": "Ꮊ",
  "ꮋ": "Ꮋ",
  "ꮌ": "Ꮌ",
  "ꮍ": "Ꮍ",
  "ꮎ": "Ꮎ",
  "ꮏ": "Ꮏ",
  "ꮐ": "Ꮐ",
  "ꮑ": "Ꮑ",
  "ꮒ": "Ꮒ",
  "ꮓ": "Ꮓ",
  "ꮔ": "Ꮔ",
  "ꮕ": "Ꮕ",
  "ꮖ": "Ꮖ",
  "ꮗ": "Ꮗ",
  "ꮘ": "Ꮘ",
  "ꮙ": "Ꮙ",
  "ꮚ": "Ꮚ",
  "ꮛ": "Ꮛ",
  "ꮜ": "Ꮜ",
  "ꮝ": "Ꮝ",
  "ꮞ": "Ꮞ",
  "ꮟ": "Ꮟ",
  "ꮠ": "Ꮠ",
  "ꮡ": "Ꮡ",
  "ꮢ": "Ꮢ",
  "ꮣ": "Ꮣ",
  "ꮤ": "Ꮤ",
  "ꮥ": "Ꮥ",
  "ꮦ": "Ꮦ",
  "ꮧ": "Ꮧ",
  "ꮨ": "Ꮨ",
  "ꮩ": "Ꮩ",
  "ꮪ": "Ꮪ",
  "ꮫ": "Ꮫ",
  "ꮬ": "Ꮬ",
  "ꮭ": "Ꮭ",
  "ꮮ": "Ꮮ",
  "ꮯ": "Ꮯ",
  "ꮰ": "Ꮰ",
  "ꮱ": "Ꮱ",
  "ꮲ": "Ꮲ",
  "ꮳ": "Ꮳ",
  "ꮴ": "Ꮴ",
  "ꮵ": "Ꮵ",
  "ꮶ": "Ꮶ",
  "ꮷ": "Ꮷ",
  "ꮸ": "Ꮸ",
  "ꮹ": "Ꮹ",
  "ꮺ": "Ꮺ",
  "ꮻ": "Ꮻ",
  "ꮼ": "Ꮼ",
  "ꮽ": "Ꮽ",
  "ꮾ": "Ꮾ",
  "ꮿ": "Ꮿ",
  "ﬀ": "ff",
  "ﬁ": "fi",
  "ﬂ": "fl",
  "ﬃ": "ffi",
  "ﬄ": "ffl",
  "ﬅ": "st",
  "ﬆ": "st",
  "ﬓ": "մն",
  "ﬔ": "մե",
  "ﬕ": "մի",
  "ﬖ": "վն",
  "ﬗ": "մխ",
};
const CASEFOLD_RE = new RegExp(`[${Object.keys(CASEFOLD_MAP).map((k) => "\\u" + k.codePointAt(0)!.toString(16).padStart(4, "0")).join("")}]`, "gu");

/** str.casefold(). */
function casefold(s: string): string {
  return s.toLowerCase().replaceAll(CASEFOLD_RE, (m) => CASEFOLD_MAP[m]);
}

// str.isupper(): at least one cased character and no cased character that is not uppercase.
// Cased = Lowercase ∪ Uppercase ∪ titlecase; Uppercase = Lu ∪ Other_Uppercase (Ⅷ, but not ǅ).
const UPPER_RE = /[\p{Uppercase}]/u;
const CASED_NOT_UPPER_RE = /[\p{Cased}--\p{Uppercase}]/v;
function isUpper(s: string): boolean {
  return UPPER_RE.test(s) && !CASED_NOT_UPPER_RE.test(s);
}

// Python's \w on str is Unicode word characters (L*, Nd and _), so [^\W_] is [\p{L}\p{Nd}].
const TOKEN_RE = /[\p{L}\p{Nd}]+(?:[+#]+)?/gu;
const ACRONYM_RE = /^(?:[A-Za-z][A-Za-z0-9&-]{1,11})$/u;
const PAREN_RE = new RegExp(`^(?:(?<outer>[^()]+?)[${PY_WS}]*\\((?<inner>[^()]+)\\)[${PY_WS}]*)$`, "u");
const DEFINITION_RE = /\(([A-Z][A-Za-z0-9&-]{1,11})\)/gu;
const WORD_RE = new RegExp(`[^${PY_WS}()]+`, "gu");

const firstChar = (s: string): string => String.fromCodePoint(s.codePointAt(0)!);

export function fold(value: string): string {
  const text = translate(value.normalize("NFKC"));
  return squash(casefold(text));
}

/** True when needle appears in haystack, ignoring case, spacing, dash and quote style. */
export function containsVerbatim(haystack: string, needle: string): boolean {
  const target = fold(needle);
  return target !== "" && fold(haystack).includes(target);
}

function stem(token: string, original: string): string {
  if (pyLen(original) > 2 && original.endsWith("s") && isUpper(pySlice(original, 0, -1))) return pySlice(token, 0, -1); // LLMs, EHRs
  if (pyLen(token) > 4 && token.endsWith("ies")) return pySlice(token, 0, -3) + "y";
  if (pyLen(token) > 4 && token.endsWith("s") && !["ss", "us", "is", "ys"].some((e) => token.endsWith(e))) return pySlice(token, 0, -1);
  return token;
}

export function keyTokens(value: string): string[] {
  let text = translate(value.normalize("NFKC"));
  text = text.replace(/[-/_]/g, " ");
  return [...text.matchAll(TOKEN_RE)].map((match) => stem(casefold(match[0]), match[0]));
}

export function nameKey(value: string): string {
  return keyTokens(value).join(" ");
}

export function contentTokens(key: string): string[] {
  return pySplit(key).filter((token) => !STOPWORDS.has(token));
}

function acronymLetters(acronym: string): string {
  let letters = acronym.replace(/[^A-Za-z0-9]/g, "");
  if (letters.length > 2 && letters.endsWith("s") && isUpper(letters.slice(0, -1))) letters = letters.slice(0, -1);
  return casefold(letters);
}

export function looksLikeAcronym(value: string): boolean {
  const stripped = pyStrip(value);
  return ACRONYM_RE.test(stripped) && [...stripped].filter((c) => UPPER_RE.test(c)).length >= 2;
}

/** Acronym letters are an ordered run of leading letters of the expansion's words. */
export function acronymMatches(acronym: string, expansion: string): boolean {
  const letters = acronymLetters(acronym);
  const words = keyTokens(expansion);
  if (letters.length < 2 || words.length === 0 || words.length > letters.length + 4) return false;

  const cache = new Map<string, boolean>();
  const match = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const result = matchUncached(i, j);
    cache.set(key, result);
    return result;
  };
  const matchUncached = (i: number, j: number): boolean => {
    if (j === words.length) return i === letters.length;
    const word = words[j];
    if (STOPWORDS.has(word) && match(i, j + 1)) return true;
    let k = 1;
    while (k <= pyLen(word) && i + k <= letters.length && pySlice(word, 0, k) === letters.slice(i, i + k)) {
      if (match(i + k, j + 1)) return true;
      k += 1;
    }
    return false;
  };

  return match(0, 0);
}

/** Split 'large language model (LLM)' or 'LLM (large language model)'. */
export function splitAcronym(name: string): [string, string] | null {
  const found = PAREN_RE.exec(pyStrip(name));
  if (!found) return null;
  const outer = pyStrip(found.groups!.outer), inner = pyStrip(found.groups!.inner);
  if (looksLikeAcronym(inner) && acronymMatches(inner, outer)) return [outer, inner];
  if (looksLikeAcronym(outer) && acronymMatches(outer, inner)) return [inner, outer];
  return null;
}

/** Map acronym keys to their expansions for 'expansion (ACR)' patterns in text. */
export function findAcronymDefinitions(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of text.matchAll(DEFINITION_RE)) {
    const acronym = match[1];
    if (!looksLikeAcronym(acronym)) continue;
    const letters = acronymLetters(acronym);
    const startCp = pyLen(text.slice(0, match.index)); // match.start() counts code points
    let before = [...pySlice(text, Math.max(0, startCp - 200), startCp).matchAll(WORD_RE)].map((m) => m[0]);
    before = before.slice(-(letters.length + 4));
    for (let start = before.length - 1; start >= 0; start--) {
      const candidate = stripChars(before.slice(start).join(" "), ",;:");
      const words = keyTokens(candidate);
      if (words.length && firstChar(words[0]) === letters[0] && acronymMatches(acronym, candidate)) {
        const key = nameKey(acronym);
        if (!Object.hasOwn(found, key)) found[key] = candidate; // setdefault
        break;
      }
    }
  }
  return found;
}

export function initials(key: string): string {
  return contentTokens(key).map((token) => firstChar(token)).join("");
}

export function trigrams(key: string): Set<string> {
  const padded = Array.from(`  ${key} `);
  const grams = new Set<string>();
  for (let i = 0; i < padded.length - 2; i++) grams.add(padded.slice(i, i + 3).join(""));
  return grams;
}

/** f"{x:.2f}": fixed notation, correctly rounded, ties to even (Python's float formatting). */
function formatFixed(x: number, digits: number): string {
  const scale = 10 ** digits;
  const t = x * scale;
  if (Number.isInteger(t * 2) && !Number.isInteger(t) && t / scale === x) {
    const floor = Math.floor(t);
    return ((floor % 2 === 0 ? floor : floor + 1) / scale).toFixed(digits);
  }
  return x.toFixed(digits);
}

function intersectSize(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

function unionSize(a: Set<string>, b: Set<string>): number {
  let n = a.size;
  for (const x of b) if (!a.has(x)) n++;
  return n;
}

function intersectsAny(a: Set<string>, b: Iterable<string>): boolean {
  for (const x of b) if (a.has(x)) return true;
  return false;
}

/** Python's a < b on sets: strict subset. */
function isStrictSubset(a: Set<string>, b: Set<string>): boolean {
  if (a.size >= b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** Score two name keys; returns (score, reasons). */
export function similarity(a: string, b: string): [number, string[]] {
  if (a === b) return [pyFloat(1.0), ["same key"]];
  const ta = new Set(contentTokens(a)), tb = new Set(contentTokens(b));
  let reasons: string[] = [];
  let score = 0.0;
  if (ta.size && tb.size) {
    const jaccard = intersectSize(ta, tb) / unionSize(ta, tb);
    if (jaccard > score) {
      score = jaccard;
      reasons = [`shared words ${formatFixed(jaccard, 2)}`];
    }
  }
  const ratio = new SequenceMatcher(null, a, b).ratio();
  if (ratio > score) {
    score = ratio;
    reasons = [`spelling ${formatFixed(ratio, 2)}`];
  }
  for (const [short, long] of [[a, b], [b, a]] as const) {
    if (!short.includes(" ") && long.includes(" ") && short === initials(long)) {
      score = Math.max(score, 0.9);
      reasons = ["acronym of the other name"];
    }
  }
  if (ta.size && tb.size && (isStrictSubset(ta, tb) || isStrictSubset(tb, ta)) && Math.abs(ta.size - tb.size) <= 2) {
    score = Math.max(score, 0.75);
    reasons.push("one name contains the other (check specificity)");
  }
  return [pyRound(score, 3), reasons];
}

/** Best matches of key against (entity_id, alias_key) pairs, one entry per entity. */
export function candidates(
  key: string, pool: Iterable<[number, string]>, { threshold = 0.72, limit = 3 }: { threshold?: number; limit?: number } = {}
): [number, number, string[]][] {
  const grams = trigrams(key);
  const tokens = new Set(contentTokens(key));
  const best = new Map<number, [number, string[]]>();
  for (const [entityId, other] of pool) {
    const otherGrams = trigrams(other);
    const overlap = intersectSize(grams, otherGrams) / Math.max(1, unionSize(grams, otherGrams));
    if (
      overlap < 0.25
      && !intersectsAny(tokens, contentTokens(other))
      && key !== initials(other)
      && other !== initials(key)
    ) continue;
    const [score, reasons] = similarity(key, other);
    if (score >= threshold && score > (best.has(entityId) ? best.get(entityId)![0] : 0.0)) {
      best.set(entityId, [score, reasons]);
    }
  }
  const ranked = [...best.entries()].sort((x, y) => Number(y[1][0]) - Number(x[1][0])).slice(0, limit);
  return ranked.map(([entityId, [score, reasons]]) => [entityId, score, reasons]);
}

/** Find known entity aliases inside a page by n-gram lookup over name-key tokens. */
export class AliasScanner {
  index: Map<string, number>; // JSON.stringify of the token tuple, Python's tuple key
  maxWords: number;

  constructor(aliases: Iterable<[string, number]>, { maxWords = 6 }: { maxWords?: number } = {}) {
    this.index = new Map();
    this.maxWords = maxWords;
    for (const [aliasKey, entityId] of aliases) {
      const tokens = pySplit(aliasKey);
      if (0 < tokens.length && tokens.length <= maxWords && !(tokens.length === 1 && pyLen(tokens[0]) < 2)) {
        const key = JSON.stringify(tokens);
        if (!this.index.has(key)) this.index.set(key, entityId); // setdefault
      }
    }
  }

  /** Return {entity_id: occurrences}. */
  scan(text: string): Map<number, number> {
    const tokens = keyTokens(text);
    const hits = new Map<number, number>();
    for (let start = 0; start < tokens.length; start++) {
      for (let size = 1; size <= Math.min(this.maxWords, tokens.length - start); size++) {
        const entityId = this.index.get(JSON.stringify(tokens.slice(start, start + size)));
        if (entityId !== undefined) hits.set(entityId, (hits.get(entityId) ?? 0) + 1);
      }
    }
    return hits;
  }
}
