# Task for dsh: port matching, contracts and guides

Read `PORTING.md` first and follow it. You work in `~/med-lit-mcp-port` on jkworkstation (a
clone of branch ts-port). Your notes file: `port-notes/dsh.md`. In this clone, commit your work
to branch `ts-port` when a part is done (small commits, message "port: <what>"); do not push.

## Port

1. `src/med_lit_mcp/matching.py` → `src/matching.ts`, with `difflib.SequenceMatcher` ported
   faithfully to `src/compat/difflib.ts` (the parts matching.py uses: `ratio`, matching blocks,
   `find_longest_match`, junk handling and `autojunk` exactly as CPython 3.12's `difflib.py`).
   Python's `unicodedata.normalize` → `String.prototype.normalize`; `unicodedata.category` →
   Unicode property escapes. `functools.cache` → a Map cache.
2. `src/med_lit_mcp/contracts.py` → `src/contracts.ts`.
3. `src/med_lit_mcp/guides.py` → `src/guides.ts`. It imports `EVALUATION_RULES` and
   `REPORT_RULES` from `./research.ts`, which another worker writes; import them by those names.

The texts in contracts and guides are read by the model: every character must match Python's,
including line breaks and spaces. Python f-strings and implicit string concatenation → template
literals or `+`; check the result, not the source.

## Tests

- `tests/test_matching.py` → `test/matching.test.ts`, every test.
- Comparison with Python for matching: `pyCall` from `test/oracle.ts` with many cases (names with
  plurals, punctuation, acronyms, accents, Korean and Chinese text, long sentences for
  `contains_verbatim`, pairs for `similarity`). Record answers with
  `MED_LIT_ORACLE_PYTHON=.venv/bin/python node --import tsx --test test/matching.test.ts`.
- `test/contracts.test.ts`: compare each contract text with Python's, e.g.
  `pyCall([{ get: "med_lit_mcp.contracts.SYNTHESIS_CONTRACT" }])` and
  `pyCall([{ call: "med_lit_mcp.contracts.extraction_contract", args: [...] }])`.
- `test/guides.test.ts`: compare every `GUIDES[topic]` with `pyCall([{ get: "med_lit_mcp.guides.GUIDES" }])`.
  It will fail until `src/research.ts` exists; that is expected.
- Run one file: `node --import tsx --test test/matching.test.ts`.

## Done when

matching and contracts tests pass and agree with Python; guides is written and its test is
ready. Notes file filled in. Commit. Then reply with one line: `dsh: done` and the test count.
