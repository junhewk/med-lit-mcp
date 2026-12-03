/** The compat layer against Python itself: JSON, repr, round, URL quoting, whitespace, code points. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { htmlUnescape } from "../src/compat/html.ts";
import { cpCompare, dumps, loads } from "../src/compat/json.ts";
import { pyLen, pyRound, pySplit, pyStrip, repr, squash, stripChars } from "../src/compat/py.ts";
import { quote, quotePlus, urlencode } from "../src/compat/url.ts";
import { pyCall } from "./oracle.ts";

const TEXTS = [
  "", "plain", "it's", 'say "hi"', "both ' and \"", "back\\slash", "tab\there", "line\nbreak\r\n", "\u0000\u001f\u007f\u0080\u009f",
  "é ü ñ", "한국어 텍스트", "中文", "emoji 😀 and 𝔘", "  ", "﻿bom", " nbsp　ideographic", "  padded  ",
  "\u0085next\u001c\u001dsep", "x".repeat(120), "a​b (zero width)", "café́",
];

test("json dumps and loads match Python", () => {
  const documents = [
    '{"b": 1, "a": [1.0, 2.5, -0.0, 1e20, 1.5e-7, 3.14159, 100.0, 0.1], "c": null, "d": true, "e": "é\\n\\u2028"}',
    '[1, 1.0, 10000000000000000.0, 1e16, 123456789.123456789, 5e-324, 1.7976931348623157e308]',
    // Integer-like keys ("12") are left out: a JS object lists them first (see docs/development.md, "Key order").
    '{"b12": "a", "a3": "b", "x": {"nested": [{}, [], ""]}, "ünï": "😀"}',
    '"\\u0000\\u001f\\u007f\\ud83d\\ude00"',
    '{"empty": {}, "list": [[[]]], "num": -12, "big": 1234567890123456}',
  ];
  const options: Record<string, unknown>[] = [
    {}, { ensure_ascii: false }, { indent: 2 }, { indent: 2, sort_keys: true }, { sort_keys: true, ensure_ascii: false, indent: 2 },
    { separators: [",", ":"] }, { separators: [",", ":"], ensure_ascii: false },
  ];
  const cases = documents.flatMap(text => options.map(kwargs => ({ text, kwargs })));
  const answers = pyCall(cases.map(c => ({ call: "compat_cases.dumps", args: [c.text], kwargs: c.kwargs })));
  cases.forEach((c, i) => {
    const o = c.kwargs as any;
    const actual = dumps(loads(c.text), { ensureAscii: o.ensure_ascii ?? true, indent: o.indent, sortKeys: o.sort_keys, separators: o.separators });
    assert.equal(actual, (answers[i] as any).value, `${c.text} ${JSON.stringify(c.kwargs)}`);
  });
});

test("repr of strings matches Python", () => {
  const answers = pyCall(TEXTS.map(text => ({ call: "builtins.repr", args: [text] })));
  TEXTS.forEach((text, i) => assert.equal(repr(text), (answers[i] as any).value, JSON.stringify(text)));
});

test("round matches Python", () => {
  const cases: [number, number][] = [];
  for (const x of [0.5, 1.5, 2.5, -0.5, -1.5, 2.675, 0.125, 0.375, 1.005, 12.345, 0.0001234, 99.995, 1234.5678, 1 / 3, 2 / 3, 0.285, 0.615]) {
    for (const n of [0, 1, 2, 3]) cases.push([x, n]);
  }
  const answers = pyCall(cases.map(([x, n]) => ({ call: "builtins.round", args: [x, n] })));
  // === and not Object.is: recordings are JSON, which writes Python's -0.0 as 0.
  cases.forEach(([x, n], i) => assert.ok(Number(pyRound(x, n)) === Number((answers[i] as any).value), `round(${x}, ${n})`));
});

test("URL quoting matches Python", () => {
  const texts = ["a b", "a+b", "a/b?c=d&e", "~*-._", "é한😀", "(x) [y] {z}", "'\"<>#%", "MeSH[mh] AND 2020:2024[dp]"];
  const answers = pyCall([
    ...texts.map(text => ({ call: "compat_cases.quote", args: [text] })),
    ...texts.map(text => ({ call: "compat_cases.quote", args: [text, ""] })),
    ...texts.map(text => ({ call: "compat_cases.quote_plus", args: [text] })),
    { call: "compat_cases.urlencode", args: [texts.map((text, i) => [`k${i}`, text])] },
    { call: "compat_cases.urlencode", args: [[["n", 5], ["t", true], ["f", 1.5], ["none", null]]] },
  ]);
  const n = texts.length;
  texts.forEach((text, i) => {
    assert.equal(quote(text), (answers[i] as any).value, `quote ${text}`);
    assert.equal(quote(text, ""), (answers[n + i] as any).value, `quote safe='' ${text}`);
    assert.equal(quotePlus(text), (answers[2 * n + i] as any).value, `quote_plus ${text}`);
  });
  assert.equal(urlencode(texts.map((text, i) => [`k${i}`, text] as [string, unknown])), (answers[3 * n] as any).value);
  assert.equal(urlencode([["n", 5], ["t", true], ["f", 1.5], ["none", null]]), (answers[3 * n + 1] as any).value);
});

test("whitespace, length and ordering match Python", () => {
  const answers = pyCall([
    ...TEXTS.map(text => ({ call: "compat_cases.split", args: [text] })),
    ...TEXTS.map(text => ({ call: "compat_cases.squash", args: [text] })),
    ...TEXTS.map(text => ({ call: "compat_cases.strip", args: [text] })),
    ...TEXTS.map(text => ({ call: "compat_cases.strip", args: [text, " .é"] })),
    ...TEXTS.map(text => ({ call: "compat_cases.length", args: [text] })),
    { call: "compat_cases.sort", args: [TEXTS] },
  ]);
  const n = TEXTS.length;
  TEXTS.forEach((text, i) => {
    assert.deepEqual(pySplit(text), (answers[i] as any).value, `split ${JSON.stringify(text)}`);
    assert.equal(squash(text), (answers[n + i] as any).value, `squash ${JSON.stringify(text)}`);
    assert.equal(pyStrip(text), (answers[2 * n + i] as any).value, `strip ${JSON.stringify(text)}`);
    assert.equal(stripChars(text, " .é"), (answers[3 * n + i] as any).value, `strip chars ${JSON.stringify(text)}`);
    assert.equal(pyLen(text), (answers[4 * n + i] as any).value, `len ${JSON.stringify(text)}`);
  });
  assert.deepEqual([...TEXTS].sort(cpCompare), (answers[5 * n] as any).value);
});

test("html.unescape matches Python, HTML 5 names included", () => {
  const texts = [
    "plain", "&amp; &lt;b&gt; &quot;q&quot; &#39;", "&checkmark; &NotNestedGreaterGreater; &bne; &fjlig;", "&ampx &notit; &notin;",
    "&copy2026 &COPY; &Copy;", "&#x1F600; &#128512; &#0; &#x80; &#x9F; &#xD800; &#x110000; &#1; &#xFFFE;", "&#65 &#x41 &# &#x;",
    "&unknown; & ; &; a&b", "&" + "a".repeat(40) + ";", "&lt&gt&amp", "Europe PMC: risk &lt; 5&percnt; (&plusmn;1)",
  ];
  const answers = pyCall(texts.map(text => ({ call: "compat_cases.unescape", args: [text] })));
  texts.forEach((text, i) => assert.equal(htmlUnescape(text), (answers[i] as any).value, text));
});
