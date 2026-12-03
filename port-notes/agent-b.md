# Done

- `src/fetch.ts` (fetch.py): hosts, parameters, timeouts, retries (`PDF_ATTEMPTS = 2`), result keys
  and messages as in Python. `fetchBatch(runId, uids, {maxItems, retryFailed, retryAbstractOnly})`
  is async. `saveArticle` returns `[text, contentType, sourceUrl, method, digest]` for test/helpers.ts.
  The functions the Python tests patch are in `hooks`: `safeHttp`, `unpaywallLocations`, `pdfText`,
  `monotonic`. `ncbiPause` is exported for search.ts (lead request), so search and fetch share
  one clock.
- `src/pdf.ts`: pdf.js 6.4.299, legacy build, worker module imported in-process, no canvas.
  - `setPdfjsDataRoot(root)` overrides the data folder.
  - By default the data folder is `new URL("./pdfjs-dist/", import.meta.url)` when it holds
    `cmaps/` (the bundle: scripts/build.mts copies cmaps/, standard_fonts/ and wasm/ to
    server/pdfjs-dist/), else the installed `pdfjs-dist` package.
- `src/compat/casefold.ts` (new): Python's `str.casefold()`. It is a table of the 297 code points
  where casefold differs from lower(), generated from Python 3.12, and agrees with Python on every
  code point.
- `src/wiki.ts` (wiki.py), with the lead's signatures.
  - Async: `nextArticle`, `recordExtraction`, `nextSynthesis`, `recordSynthesis`, `finishArticles`.
  - Sync: `getPage`, `findEntities`, `mergeEntities`, `listDuplicateCandidates`,
    `resolveDuplicates`, `workPlan`, `withdrawArticle`.
  - Also exported for other modules and tests: `synthesisQueue` (bot.ts uses it), `synthesisContext`,
    `patchSections`.
  - bot.ts and wiki_export.ts are imported lazily (Python's in-function imports).
- `src/wiki_export.ts` (wiki_export.py). `exportEntity` and `exportWiki` are async. `fileName` is
  exported for the comparison test.
- `test/helpers.ts`: the `unpaywallLocations` line in `useCase` (Unpaywall answers `[]`).
- `test/fetch.test.ts`: 13/13 pass.
  - The 10 tests of tests/test_fetch.py, with the same names.
  - Three port tests:
    - `pmc_body` compared with Python on 8 XML cases.
    - pdf.js reads a generated two-page PDF exactly as pypdf does.
    - The Unpaywall request URL and its answers.
- `test/wiki.test.ts`: 34/34 pass with the landed matching.ts, contracts.ts, guides.ts and bot.ts.
  - The 29 tests of tests/test_wiki.py (WikiTests, PageUpdateTests, ContractTests), with the same
    names.
  - Five port tests:
    - `paginate`, `is_junk_name`, `_patch_sections` and `_file_name` compared with Python on many
      cases (recordings in test/oracle/recordings/wiki.json).
    - `port_export_matches_python_end_to_end`. A 32-step scenario runs in Python 0.4.0
      (test/oracle/wiki_scenario.py, which uses tests/helpers.py's Case) and in TS. The scenario
      covers extraction with acronyms, junk names, rejected relations, duplicates, a merge with a
      rename, new pages, section updates, a refused citation of a withdrawn source, user and stale
      pages with CRLF, a withdrawn article, and repeated exports.
    - Every step's JSON result and every exported file (entities/, sources/, index.md, log.md,
      .med-lit/sgb-export.json) are byte-identical. Only the project folder, the project id,
      timestamps and the generator version are masked.
    - The recording is test/oracle/recordings/wiki_scenario.json, keyed by a hash of the scenario,
      so CI needs no Python. If the scenario changes, set MED_LIT_ORACLE_PYTHON to record it again.
- Typecheck and lint (`--noUnusedLocals`) are clean for my files.

# Differences

- **PDF text: pdf.js instead of pypdf.**
  - What stays the same: only raw text extraction changed. pdfText keeps Python's `%PDF-` check, the
    80-page limit, dehyphenation (`(\w)-\n(\w)`), whitespace squashing and the `\n\n` page join.
  - How the raw text is built: pdf.js text items joined, with `\n` after an item that ends a line
    (`hasEOL`). `disableNormalization: true` keeps ligatures ("ﬁ") as pypdf does; pdf.js's default
    NFKC would turn them into "fi".
  - Measured on 5 local open-access PDFs (BMJ 2025, Environ Health Prev Med 2018, PRISMA-ScR 2018,
    Mertz 2020, Selvaraj 2026):
    - Text length is within ±1% and the page count is the same.
    - Word-level similarity with pypdf: 0.97, 0.95, 0.98, 0.95, 0.99.
    - On a simple generated PDF the output is identical.
  - About 575 differing hunks are spacing only.
    - pypdf has the extra space in 467 of them: words split at kerning gaps ("develo pment",
      "perf ormed") and a space before superscript citations ("reporting. 1" where pdf.js gives
      "reporting.1").
    - pdf.js has the extra space in 108: letter-spaced headings ("A R T I C L E I N F O") and some
      rotated margin text that loses its spaces ("by gueston").
  - 22 hunks are hyphens at line ends. pypdf keeps the space glyph a typesetter puts after a real
    hyphen ("clinician- \npatient" becomes "clinician- patient"). pdf.js drops it, so Python's
    dehyphenation joins the words ("clinicianpatient"). Soft hyphens ("corre-\nlations") are joined
    by both.
  - 19 hunks are unmapped glyphs. pypdf writes glyph names ("/g415", "/uniF603"); pdf.js writes raw
    control characters, or "•" where pypdf gives "\x81".
  - Speed: 130–430 ms per paper, plus about 1.6 s to load pdf.js the first time.
- **Version.** The User-Agent (`med-lit-mcp/<VERSION> (medical literature review)`) and the graph
  export's `"generator": "med-lit-mcp <VERSION>"` carry this package's version (0.5.0), where
  Python wrote 0.4.0. The end-to-end test masks only this.
- **HTTP: global fetch instead of urllib.**
  - Same URL, parameters, User-Agent and `Accept-Encoding: identity`. undici adds its own default
    headers (`accept: */*`, `accept-language: *`, `sec-fetch-mode: cors`).
  - Redirects: up to 20 are followed; urllib stops at 10.
  - The 20 s timeout covers the whole request; urllib's covered each socket operation.
  - Error texts: an HTTP status is `HTTP Error <code>: <reason>`, as urllib; a timeout is `timed
    out`. Other network errors are `<urlopen error …>` with Node's text inside (for example
    "getaddrinfo ENOTFOUND …"), not the OS text Python showed.
  - fetch does not read `file:` or `ftp:` URLs; urlopen would have.
- `str.isdigit()` for PMCIDs is `\p{Nd}` plus a table of the other digit code points, generated from
  Python.
- Folder order: Python's `glob` follows scandir order, while Node's readdir is sorted. This only
  affects loops whose result is order-independent (render_log sorts its entries; export compares
  sets).
- wiki_export reads `bot.latest_update(project)` before its transaction, through a lazy import. In
  Python, render_graph read it inside the transaction. `renderGraph` and `writeGraph` therefore
  take it as a last argument (`botUpdate`). It is the same value, because the transaction does not
  touch bot state.
- `record_synthesis(sections=…)` applies the changes in object key order. JavaScript lists
  integer-like keys first, so a heading such as "2" would be applied before the others. Headings
  are text, so this should not happen in practice.
- Reading a page that is not UTF-8 raises ValueError with the same message as Python's
  UnicodeDecodeError (see Known issues). When the bad byte is part of a sequence split across an
  8 KB read, the position in the message may differ.
- `str.title()` is approximated as "a cased character after an uncased one is upper, the rest
  lower". It is only used on entity types, which are ASCII.
- Test only: Python's interrupted-export test patches `store.os.replace`. The TS test patches
  `fs.renameSync` (store.ts renames with it) to throw an ENOSPC error.
- 2.2 wording changes: none. fetch.py, wiki.py and wiki_export.py have no `uvx` text.

# Known issues

Seen and ported as they are, not fixed:

- wiki.py `_context`: the excerpt start is found in `fold(sentence)` but used to slice the unfolded
  sentence. When folding changes the length (NFKC, "ß"→"ss", squashed spaces), the 500-character
  window is shifted.
- wiki_export.py `_generated` / `_write`: a non-UTF-8 `.md` file in entities/ or sources/ (or
  index.md/log.md) raises UnicodeDecodeError, which is not an OSError. export_wiki then fails as a
  whole instead of treating the file as the researcher's own.
- wiki.py `next_synthesis` (`min_sources or settings…`) and `_finish_articles`/`work_plan`
  (`manifest.get("wiki_min_sources") or …`): a minimum of 0 cannot be requested; it falls back to
  the setting.
- wiki.py `_patch_sections`: two new headings that differ only in case are both appended, because
  new headings are not added to the index.
- wiki_export.py `render_log`: an item that is not a dict, or a non-string `wiki_completed_at`, makes
  the tuple sort raise TypeError; only OSError, KeyError and ValueError are skipped.
- fetch.py `pdf_text`, through Python's dehyphenation: with pdf.js, a real hyphen at a line end
  that the typesetter followed by a space is joined like a soft hyphen (see Differences). This is
  how the regex treats pdf.js's text, not a change to the regex.

# Requests

- test/helpers.ts `useCase` deletes every `MED_LIT_*` variable before each test, including
  `MED_LIT_ORACLE_PYTHON`, so `pyCall` cannot record from a test that uses `useCase`. My test
  files read it at load time and set it again around `pyCall`. Either keep
  `MED_LIT_ORACLE_PYTHON` in `useCase`, or have test/oracle.ts read it once at import.
- compat/py.ts has no `OSError`. fetch.ts defines `OSError_` (with `URLError` and `HTTPError` under
  it), and a local `isOsError` that also accepts `TimeoutError_` and `isOSError`. A shared
  `OSError_` in compat/py.ts, recognised by `isOSError` (and `TimeoutError_` as its subclass, as in
  Python), would let other modules catch fetch's errors with `isOSError`.
- casefold is implemented twice. src/compat/casefold.ts (mine) is exported. src/matching.ts has a
  private copy that lowercases the whole string first, then applies a table. One shared
  implementation would be better; mine matches Python on every code point.
- pdf.js data in the bundle: pdf.ts looks for `pdfjs-dist/` beside the module, and scripts/build.mts
  copies `cmaps/`, `standard_fonts/` and `wasm/` to `server/pdfjs-dist/` beside
  `server/med-lit-mcp.mjs`, so they agree. I did not run the built bundle on a PDF; a smoke test
  after `pnpm build` (fetch one PDF, or call `pdfPageTexts` from the bundle) would confirm it.
