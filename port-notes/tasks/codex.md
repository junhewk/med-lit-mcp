# Task for codex: port the search engine (medsearch)

Read `PORTING.md` first and follow it. Your notes file: `port-notes/codex.md`.

## Port

`src/med_lit_mcp/medsearch/*.py` → `src/medsearch/*.ts`, all of it: `models`, `config`, `http`,
`parsers`, `query`, `providers`, `ranking`, `repair`, `artifacts`, `orchestrator`, `preprints`,
`cli` (and `__main__`/`__init__` as needed). Keep the NOTICE origin (hermes-medical-search 0.2.1,
MIT) in a header comment of `src/medsearch/models.ts` or an `index.ts`.

- `http.py` (httpx AsyncClient: per-host intervals, retries, Retry-After, timeouts) → global
  `fetch` with the same hosts, parameters, headers, intervals, retry counts, delays and timeouts.
  Requests go through one function that tests can replace (a `hooks` object), so the tests and
  the lead's replay harness can serve recorded responses.
- XML (`parsers.py`, `providers.py`): `src/compat/etree.ts`. Add what you need from
  ElementTree there (`itertext`, `findtext`, `iterfind`, `.//` paths) in a new file
  `src/compat/etree-extra.ts` if you prefer not to edit the shared one.
- `cli.py` runs as the background search process that `search.py` starts
  (`python -m med_lit_mcp.medsearch …`). Export `main(argv: string[]): Promise<number>` from
  `src/medsearch/cli.ts` with the same arguments, outputs and exit codes; the lead's command
  dispatcher will call it as `med-lit-mcp medsearch …`. It writes to its log files, never stdout
  of the MCP server.
- Output files (`artifacts.py`: manifest, strategy, ranked-results.jsonl and the rest) must be
  byte-identical to Python's for the same input: `dumps` from `compat/json.ts` with the same
  options, `pyRound`/`pyFloat` for scores.
- `query.py`'s compiled queries (PubMed, PMC, OpenAlex, Semantic Scholar, Scopus, Europe PMC),
  `precision_query`, warnings: identical strings.

`src/search.ts` (another worker) imports from you: from `cli`, `config`, `http`, `models`,
`preprints`, `providers`, `repair` (see `src/med_lit_mcp/search.py`'s imports for the names).

## Tests

`tests/medsearch/test_*.py` → `test/medsearch/*.test.ts`, every test. Add comparison cases with
Python through `pyCall` (`test/oracle.ts`, recording with `MED_LIT_ORACLE_PYTHON=.venv/bin/python`)
for query compilation, parsers (on the fixtures the Python tests use), ranking and repair. Run
`node --import tsx --test test/medsearch/*.test.ts` and `pnpm typecheck` (errors in files that are
not yours can be ignored).

## Done when

All medsearch tests pass, comparison cases agree with Python, your notes file lists what is
done, every difference and its reason, and any known issue you saw. Then reply with one line:
`codex: medsearch done` and the test count.
