# Port notes: dsh (matching, contracts, guides)

## Done

- `src/compat/difflib.ts` — `SequenceMatcher` ported from CPython's `difflib.py`: `ratio`,
  `getMatchingBlocks`, `findLongestMatch`, junk handling and the autojunk heuristic
  (`n >= 200`, `len(idxs) > n // 100 + 1`). The venv runs Python 3.14.2; the algorithm and results
  are the same as 3.12's. `quick_ratio`, `real_quick_ratio`, `get_opcodes` and
  `get_grouped_opcodes` are not ported — nothing in the port uses them.
  Verified against Python with a throwaway 309-case script (random strings over six alphabets
  incl. Korean, Chinese, Greek sigma, ß/ligatures; >200-char strings and 250×"e" for autojunk;
  `isjunk = space` cases; `ratio`, `get_matching_blocks` and `find_longest_match`): all match.
  It is not a committed oracle test because `test/oracle/call.py` cannot chain method calls
  (`SequenceMatcher(...).ratio()`); `similarity` pins `ratio` through 25 recorded pairs.
- `src/matching.ts` — all of `matching.py`. `functools.cache` → a per-call `Map`;
  `unicodedata.normalize` → `String.prototype.normalize`; `unicodedata`-style predicates via
  Unicode property escapes (see Differences).
- `src/contracts.ts` — all of `contracts.py`; every constant and generated text compared
  character for character with Python 0.4.0.
- `src/guides.ts` — all of `guides.py`; imports `EVALUATION_RULES` and `REPORT_RULES` from
  `./research.ts` (another worker's module, not in this checkout yet). All 14 `GUIDES` texts were
  verified byte-for-byte against Python's `GUIDES` with a throwaway script that stubs research.ts
  with Python's own `EVALUATION_RULES`/`REPORT_RULES` (re-run after the recording: all 14 match).
- `test/matching.test.ts` — every test of `tests/test_matching.py` (names kept) plus four oracle
  comparison tests: fold/name_key/key_tokens/content_tokens/initials/trigrams over 36 values
  (plurals, punctuation, acronyms, accents, Korean, Chinese, ligatures, fullwidth, Roman numerals);
  contains_verbatim / looks_like_acronym / acronym_matches / split_acronym /
  find_acronym_definitions (incl. dict key order); similarity over 25 pairs (incl. >200-char
  strings and 250×"e" for autojunk, empty strings, Korean/Chinese/accented names) with
  PyFloat/`1.0` serialization checks; candidates with `threshold`/`limit` kwargs.
  Recorded in `test/oracle/recordings/matching.json`.
- `test/contracts.test.ts` — the nine contract constants (`get`) and three generated texts
  (`call`) against Python. Recorded.
- `test/guides.test.ts` — every `GUIDES[topic]` against Python's `GUIDES`. Recorded; skips until
  `src/research.ts` exists (see below).
- Commits: `port: matching.py with difflib.SequenceMatcher…`, `port: contracts.py…`,
  `port: guides.py…` on `ts-port`.

### Skipped tests (and why)

- `test/matching.test.ts` → `test_statistics_software_is_never_an_entity`: **skipped** — it is the
  `JunkNameTests` case that imports `med_lit_mcp.wiki.is_junk_name`; `src/wiki.ts` is another
  worker's module and is not in this checkout. Ported as a dynamic import with
  `t.skip("src/wiki.ts is not ported yet")`; it runs by itself once `wiki.ts` lands.
- `test/guides.test.ts` → `test_guides_match_python`: **skipped** — `guides.ts` imports
  `research.ts`, which is not in this checkout yet (the task brief expects this). The oracle
  answer is already recorded, so the comparison runs from the recording the moment `research.ts`
  arrives.

## Differences

- No 2.2 wording changes: none of these modules contains a `uvx med-lit-mcp` instruction.
- `str.casefold()`: JavaScript has no casefold. Implemented as `toLowerCase()` plus a 183-entry
  table of every code point whose Python 3.14 casefold differs from `toLowerCase` (ß→ss,
  ligatures, Cherokee, Greek iota subscripts, µ→μ, and the unconditional ς→σ). Final_Sigma:
  Python's casefold is context-free (`casefold("ΑΣ") == "ασ"`), and the table folds the ς that
  `toLowerCase` produces back to σ, so string-level behaviour matches. Fuzz-verified against
  Python on 4000 random strings (0 mismatches).
- `str.isupper()`: implemented as "some `\p{Uppercase}` and no `[\p{Cased}--\p{Uppercase}]`"
  (the `v` flag), which matches Python's "all cased characters are uppercase and there is one"
  including titlecase (Lt makes it False) and Other_Uppercase (Ⅷ True, ǅ False). Fuzz-verified.
- Python's `\w` on str is L*, Nd and `_`. PORTING.md suggests `[\p{L}\p{N}_]`; I used
  `[\p{L}\p{Nd}]` for `matching.py`'s `[^\W_]` because Python's `\w` excludes Nl/No (½, Ⅻ).
- Node's ICU is Unicode 17.0, the venv's Python unicodedata is 16.0.0: `normalize("NFKC")` and
  the case/property tables can differ only for characters added in Unicode 17.
- `difflib`: `setSeq1`/`setSeq2` compare sequences by value where Python compares by `is`; a
  value-equal sequence yields the same blocks, so skipping the cache clear cannot be observed.
  `findLongestMatch`/`getMatchingBlocks` return `{a, b, size}` objects instead of named tuples.
- `AliasScanner.scan` returns a `Map<number, number>` (Python `dict[int, int]`): integer-like
  keys would reorder in a JS object (PORTING.md). `AliasScanner.index` keys the token tuples by
  `JSON.stringify`.
- `similarity`/`candidates` scores are `pyRound`/`pyFloat` results, so whole values stay
  `PyFloat` and `dumps` writes `1.0` like Python; the tests assert the float kind.
- `find_acronym_definitions` returns a plain object: its keys are `name_key(acronym)` values,
  which always start with a letter, so integer-like key reordering cannot occur.

## Known issues

- Nothing seen in `matching.py`, `contracts.py` or `guides.py` beyond the issues already recorded
  in PORTING.md. (Ported as-is, not fixed.)

## Requests

- None. When `src/wiki.ts` and `src/research.ts` land, the two skipped tests enable themselves;
  no oracle re-recording is needed.
