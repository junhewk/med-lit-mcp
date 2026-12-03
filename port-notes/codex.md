# Done

- Ported all of `src/med_lit_mcp/medsearch/` into `src/medsearch/`: models, configuration, HTTP, XML/JSON parsers, query compilation, providers, ranking/deduplication, repair, artifacts, orchestration, preprint detection, and CLI. `index.ts` supplies the package version; the command dispatcher calls `cli.main(argv): Promise<number>` instead of a separate `__main__` module.
- Retained the hermes-medical-search 0.2.1 / MIT origin notice in `models.ts` and `index.ts`.
- Added `src/compat/etree-extra.ts` for descendant paths, attribute predicates, `itertext`, `findtext`, and `iterfind`, without editing the shared XML implementation. Python string/integer/date behavior lives in medsearch's supporting files; case folding reuses the shared `src/compat/casefold.ts`.
- Ported every original medsearch test, preserving its name (with a parameter suffix for parametrized cases). The original Python suite has 101 cases; the TypeScript suite has **124 passing tests**, including 23 additional parity/regression tests.
- Recorded 232 Python 0.4.0 oracle answers under `test/oracle/recordings/medsearch__*.json`. Comparisons cover all five query dialects, both Semantic Scholar endpoints, precision selection, validation/errors, the original XML fixtures, provider normalization, deduplication, scoring, repair, CLI usage/errors, slugs, and digests.
- A fixed-clock two-source search compares every artifact byte for byte with Python: question, strategy, manifest, preflight, both native source files, results, ranked results, and summary. The Python fixture uses no network and temporary directories only.
- Verified `.venv/bin/python -m pytest -q tests/medsearch`: all 101 original cases pass.
- Verified `node --import tsx --test test/medsearch/*.test.ts`: all 124 tests pass using saved recordings, without Python or network access. Also ran recording passes with `MED_LIT_ORACLE_PYTHON=.venv/bin/python`.
- Scoped strict TypeScript check passes for `src/medsearch/*.ts`, `src/compat/etree-extra.ts`, and `test/medsearch/*.ts`, using the repository's compiler options. Ran the requested `pnpm typecheck`; remaining errors are outside this assignment (see Requests).
- HTTP replay boundary: `src/medsearch/http.ts` exports `hooks.request(request: Request): Promise<Response>`. All ordinary provider requests use it. `HttpSession` also accepts an optional in-memory `transport` with the same request/response contract. HTTP sleep/clock hooks and orchestrator `hooks.providerFor` support deterministic tests.
- CLI output uses `cli.hooks.stdout`/`stderr`, defaulting to the child process's streams, for the launcher's redirected search logs. No module starts the CLI on import. All imports used by `src/search.ts` are present, including `yearsAgo`, `HTTPError`, and the repair/semantics helpers.
- Did not commit or edit other workers' files, the Python source, or the original Python tests.

# Differences

- Version metadata and User-Agent use the existing shared `src/version.ts` (`0.5.0` in this checkout), whereas the reference interpreter reports `0.4.0`. Loaded Python strategies retain their original `tool_version` and digest. Byte comparisons supply the same version to both implementations; no artifact format or schema version changes.
- The shared `now()` helper has JavaScript's millisecond precision, formatted as Python microseconds with trailing zeroes. Python can generate finer timestamps. Fixed identical timestamps produce identical artifact bytes.
- Global `fetch` owns connection pooling; `HttpSession.aclose()` is a no-op rather than closing a private httpx pool. The configured timeout applies while awaiting headers and resets for each body read; fetch does not expose httpx's distinct pool/connect timeout phases. Native transport exception detail can differ, but provider-facing status/error prefixes, retry counts, bounded delays, and response-body excerpts are preserved.
- `Retry-After` HTTP dates use native `Date.parse` in place of `email.utils.parsedate_to_datetime`; standard HTTP dates and numeric delays match, while unusual obsolete/malformed date spellings can differ. Text decoding uses Node's supported encodings (with explicit Python-compatible Latin-1 handling); codecs absent from Node fall back to UTF-8. JSON separately detects Unicode byte encodings, as httpx does.
- The required shared `compat/etree.ts` rejects entity declarations; Python's standard ElementTree accepts internal entities. XML syntax errors can have different low-level detail/locations. Provider XML errors still produce the original `<source> returned invalid XML` message.
- CLI help/usage is captured from argparse at 80 columns. It does not reflow for a different terminal width. `main` returns its exit code, as requested, instead of raising Python's `SystemExit`.
- 2.2 wording changes: none; the assigned engine contains no user-facing `uvx med-lit-mcp` instructions.
- Sandbox execution note: Node child-process isolation and `spawnSync` can hang inside this environment's sandbox. Test/oracle runs were repeated outside the sandbox with approval; no production or test workaround was added to shared code. The ordinary requested Node command then executed all named tests correctly.

# Known issues

- `medsearch/query.py`, `_blocks`: PICO's default sensitivity query requires population and intervention only; preserved as directed in `PORTING.md`.
- `medsearch/artifacts.py`, `RunStore.initialize`: writes question/strategy files before checking an existing manifest's strategy digest. A mismatched initialization can replace those files before raising; preserved.
- `medsearch/parsers.py`, `_pubmed_date` / `_pmc_date`: joins whichever year/month/day components are present. A missing month with a present day can yield a two-component date that looks like year-month; preserved.
- `medsearch/parsers.py`, `_day`: Python `isdigit()` accepts some nondecimal characters which `int()` rejects. Those unusual day strings can raise `ValueError`; the port preserves that behavior rather than silently correcting it.

# Requests

- No shared-file edits are required for medsearch. The final repository-wide `pnpm typecheck` still reports errors outside this assignment: `test/bot.test.ts:313` calls a missing `Connection.commit`; `test/matching.test.ts:14,52,190,212` has narrowing/callback argument errors; `test/setup_ui.test.ts:110` passes optional undefined header values to a `Record<string, string>`. Those owners/lead should resolve these before the repository-wide check can pass. The medsearch sources/tests and XML extension pass their own strict check.
