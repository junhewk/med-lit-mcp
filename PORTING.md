# Porting med-lit-mcp 0.4.0 from Python to TypeScript

Working notes for the port on branch `ts-port`. Read all of this before writing code. When the
port is done this file moves to `docs/development.md` or is deleted.

## The rule

**Behaviour, wording and file formats stay exactly as in Python 0.4.0.** Tool names, argument
schemas, result keys and their order, every message a tool returns or raises, every file written
to disk (JSON formatting included), SQLite schema and queries, HTTP requests. The model reads
these texts; projects made by Python must open and continue here.

- If you see a bug or an improvement: **do not fix it**. Port it as it is and add a line to
  `port-notes/<your-name>.md` under "Known issues" (file, function, what you saw).
- If something cannot be the same in Node (a library behaves differently), make it as close as
  possible and record it under "Differences" in your notes file, with the reason.
- The one allowed wording change: text that tells a user to run `uvx med-lit-mcp …`. Use the
  `COMMAND` constant from `src/config.ts` (`npx -y med-lit-mcp`) and put a comment
  `// 2.2 exception: was "<old text>"` above it. List each one in your notes file.

The Python source stays in `src/med_lit_mcp/` (read-only reference) and its tests in `tests/`.
Python 0.4.0 runs here: `.venv/bin/python` (see "Comparing with Python").

## Layout and names

| Python | TypeScript |
|---|---|
| `src/med_lit_mcp/<name>.py` | `src/<name>.ts` (same base name: `wiki_export.ts`, `cli_setup.ts`) |
| `src/med_lit_mcp/medsearch/<name>.py` | `src/medsearch/<name>.ts` |
| `tests/test_<name>.py` | `test/<name>.test.ts` |
| `tests/medsearch/test_<name>.py` | `test/medsearch/<name>.test.ts` |
| `src/med_lit_mcp/setup/index.html`, `viewer/index.html` | `src/setup/index.html`, `src/viewer/index.html` (copied byte for byte) |

- Functions and methods: `snake_case` → `camelCase` (`record_decisions` → `recordDecisions`,
  `_private_helper` → `privateHelper`, not exported unless another module or a test needs it).
- Parameters: positional-or-keyword parameters stay positional, same order and defaults.
  Keyword-only parameters (after `*`) go into a final options object with camelCase keys:
  `fetch_batch(run_id, uids, *, max_items=5)` → `fetchBatch(runId, uids, { maxItems = 5 } = {})`.
- Data stays as Python names it: dict keys, JSON fields, dataclass fields (`record.source_id`,
  `item.publication_date`). Never rename a key that reaches JSON, the disk or a tool result.
- Constants keep their `UPPER_CASE` names.
- Another module's function you need but that is not ported yet: import it by the name these
  rules give (`import { recordDecisions } from "./screening.ts"`). The owner of that module
  follows the same rules, so the names meet. Typecheck errors for modules still missing are
  expected until they land.

## Sync or async

Node has one thread; Python ran each tool in a worker thread. So:

- **async**: anything that takes a lock (`withFileLock`, `lockedRun`, the project registry),
  does network I/O (`fetch`), sleeps, or waits for a child process. And anything that calls one
  of those. `time.sleep(x)` → `await sleep(x * 1000)`.
- **sync**: file reads and writes (`fs.*Sync`), SQLite (node:sqlite is synchronous), pure logic.
- `with locked_run(path) as manifest:` → `await lockedRun(path, async manifest => { … })`.
  `with database(project.db) as conn:` → `database(project.db, conn => { … })` (sync body) or
  `await databaseAsync(project.db, async conn => { … })`.
- Never hold a SQLite transaction open across an `await`.

## Python semantics: use src/compat/

| Python | Use |
|---|---|
| `json.dumps(v, ...)` | `dumps(v, { indent, sortKeys, ensureAscii })` (`compat/json.ts`), never `JSON.stringify` for anything written or hashed |
| `json.loads(text)` | `loads(text)` (keeps `1.0` as a float) |
| tool result text (FastMCP) / `limits.encoded_size` | `toJson(v)` |
| a float that can be whole (`round(x, 3)`, `float(...)`, `x / y` written out) | `pyFloat(x)` / `pyRound(x, n)`: JSON shows `1.0`, not `1` |
| `ValueError(msg)`, `KeyError(k)`, … | `ValueError`, `KeyError`, `PermissionError_`, `FileNotFoundError_`, `RuntimeError` from `compat/py.ts`; never a bare `Error` for something a user or model sees |
| `str(exc)` | `errorText(e)` |
| `repr(x)`, `f"{x!r}"` | `repr(x)` |
| `datetime.now(UTC).isoformat()` | `now()` / `isoformat(date)`; parse with `fromisoformat(text)` |
| truthiness `if x:` on data | `truthy(x)` (`[]`, `{}`, `""`, `0`, `None` are false) |
| `==` on data | `same(a, b)` |
| `copy.deepcopy` | `deepcopy` |
| `len(s)`, `s[a:b]` on text | `pyLen(s)`, `pySlice(s, a, b)` (code points, not UTF-16 units) |
| `s.split()`, `" ".join(s.split())`, `s.strip()` | `pySplit`, `squash`, `pyStrip` (Python's whitespace set) |
| `sorted(strings)` | `sort(cpCompare)` (code-point order; never `localeCompare`) |
| `urllib.parse.urlencode / quote / quote_plus` | `compat/url.ts` (URLSearchParams encodes `*` and `~` differently) |
| `Path.resolve()`, `.is_file()`, `.glob("*/x")` | `resolvePath`, `isFile`, `globChildFiles` (`compat/paths.ts`) |
| `xml.etree.ElementTree` | `compat/etree.ts` (from article-review; extend it if you need more of ElementTree) |
| `difflib.SequenceMatcher` | port faithfully in `src/compat/difflib.ts` (owner: whoever ports matching.py) |

More to know:

- `d.get(k)` is `null` for a missing key, and output must say `null`, never omit the key: write
  `Object.hasOwn(d, k) ? d[k] : null`. `d[k]` on a missing key is a `KeyError` in Python.
- **Key order.** Python dicts keep insertion order; so do JS objects, *except* integer-like keys
  (`"12"`) which JS moves first. If keys can be integer-like (ids, pmids as keys), use a `Map`
  (`dumps` writes Maps in order) or check the order matters nowhere.
- `sorted(...)`, `list.sort()` are stable; so is `Array.prototype.sort`. Tuple keys compare item by
  item: write the comparator so.
- **Regular expressions.** Python `str` patterns are Unicode-aware: `\w` matches letters and
  digits of any script, `\d` any decimal digit, `\s` Python's whitespace, `\b` uses that `\w`.
  In JS use the `u` flag and spell those out (`[\p{L}\p{N}_]`, `\p{Nd}`, `PY_WS` from
  compat/py.ts). `re.IGNORECASE` → `i` with `u`. `re.fullmatch` → `^(?:…)$`. In `re.match`/
  `re.search` a Python `$` also matches before a final `\n`. `re.sub` group references `\1` →
  `$1`; a replacement function gets the match the same way. Python `re.split` with groups
  returns them as JS does.
- Integer division `//` and `%` on negatives: `floorDiv`, `pyMod`.
- `str(x)` of `None`/`True`/`1.0` in messages prints `None`/`True`/`1.0`.
- Hashes: `hashlib.sha256(text.encode()).hexdigest()` → `createHash("sha256").update(text, "utf8").digest("hex")`.
- `uuid.uuid4().hex` → `randomUUID().replace(/-/g, "")`.

## SQLite

`src/store.ts`: `database(file, conn => …)`, `transaction(conn, conn => …)`, and
`conn.execute(sql, params)` returning a cursor with `fetchone()`, `fetchall()`, `scalar()`
(`fetchone()[0]`), `lastrowid`, `rowcount`, as Python's sqlite3. Rows are objects by column name
only: give every selected expression a name (`SELECT COUNT(*) AS n`) or use `scalar()`. Keep the
SQL text identical to Python's. REAL columns come back as plain numbers: wrap with `pyFloat` where
Python would print `1.0` (only `kg_duplicate_candidates.score` is REAL).

## Tests

- `node:test` + `node:assert/strict`. Port each pytest test one for one, keeping its name
  (`test("test_screening_needs_quote", …)`) so the two suites can be compared.
- `test/helpers.ts` is `tests/helpers.py`: `const c = useCase()` in a test file gives the
  temporary environment and `c.project`; `makeRun(c, …)`, `addText(c, …)`, `record(n)`.
- Python's `patch("med_lit_mcp.fetch.unpaywall_locations", …)`: ES modules cannot be patched from
  outside, so a module whose functions tests replace exports a `hooks` object and calls those
  functions through it (`export const hooks = { unpaywallLocations }` … `await hooks.unpaywallLocations(doi)`).
  Tests use `patch(c, hooks, "unpaywallLocations", async () => [])`.
- No network in tests, ever. No real user folders: `useCase` points every MED_LIT_*, HOME,
  CODEX_HOME etc. at a temporary folder.
- Run one file: `node --import tsx --test test/<name>.test.ts`. Typecheck: `pnpm typecheck`.

### Comparing with Python

`pyCall([{ call: "med_lit_mcp.matching.similarity", args: ["a", "b"] }])` (`test/oracle.ts`)
returns what Python 0.4.0 answers (`{ value }` or `{ error, message }`). Answers are recorded under
`test/oracle/recordings/`; recording needs `MED_LIT_ORACLE_PYTHON=.venv/bin/python` (this
machine). Use it generously for pure functions (query compilation, matching, ranking, parsing,
formatting): many cases, compare exactly.

## Ownership while the port runs

Several workers write in this checkout at once. Edit only the files your assignment names, and
new files you create for them. Shared foundation (lead-owned): `src/compat/*` (except a file you
create), `src/store.ts`, `src/config.ts`, `src/keys.ts`, `src/settings.ts`, `src/projects.ts`,
`src/runs.ts`, `src/limits.ts`, `src/ontology.ts`, `src/platforms.ts`, `src/mcp/*`, `src/surface/*`,
`test/helpers.ts`, `test/oracle.ts`, `package.json`. If you need a change there, describe it in
`port-notes/<your-name>.md` under "Requests" and work around it meanwhile. Do not commit; the lead
commits. Do not touch `src/med_lit_mcp/` or `tests/`.

Your notes file `port-notes/<your-name>.md` has four sections: Done, Differences, Known issues,
Requests (and 2.2 wording changes under Differences).

## Known issues already recorded (do not fix)

From the 2026-12-03 class test, kept as they are in the port: PICO default search requires only
population and intervention (`medsearch/query.py` `_blocks`); `fetch_articles` without uids takes the
next pending; `record_report` keeps an escaped "\n" literally; screening accepts a re-submitted
include over med-lit's own uncertain downgrade; `export_wiki` runs before any extraction; the
`.mcpb` `ncbi_email` is `required: false`.
