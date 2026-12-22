# Development

```bash
pnpm install
pnpm typecheck && pnpm lint
pnpm test
pnpm build                                   # server/evidence-review.mjs
npx @modelcontextprotocol/inspector node server/evidence-review.mjs mcp
```

Node.js 22.13 or later and pnpm (through corepack: `corepack enable`). Without a build, the server
also runs from source: `node --import tsx src/main.ts mcp`.

To run a server from a checkout, register its build: `node server/evidence-review.mjs connect <agent> --dev /path/to/evidence-review`
registers `node /path/to/evidence-review/server/evidence-review.mjs mcp`, which runs whatever the checkout was
last built to. `setup --dev /path/to/evidence-review` and `setup bot --dev /path/to/evidence-review` register the
same command. Rebuild (`pnpm build`) after a change.

To test the setup flows from this checkout, run the install scripts with `--dev` (Windows: `-Dev`):

```bash
scripts/install.sh --dev . --client codex
scripts/install.sh --dev . --client claude-code
scripts/install.sh --dev . --client hermes
scripts/install.sh --dev . --chatgpt
```

For the release steps, see [Installation and release](installation.md).

## Layout

| Path | What it is |
| --- | --- |
| `src/main.ts`, `src/cli.ts` | The `evidence-review` program: `mcp` (the server), `setup`, `keys`, `connect`, `remove`, `viewer` |
| `src/server.ts`, `src/mcp/` | Tool and prompt wiring, and the stdio JSON-RPC server with argument validation |
| `src/surface/` | The published tool and prompt definitions (names, schemas, annotations, descriptions) and the server instructions |
| `src/search.ts`, `screening.ts`, `triage.ts`, `fetch.ts`, `wiki.ts`, `wiki_export.ts`, `research.ts` | The review stages |
| `src/medsearch/` | The database search engine, run by `start_search` as a background process (`evidence-review medsearch`) |
| `src/cli_setup.ts`, `clients.ts`, `connect.ts`, `setup_ui.ts`, `onboarding.ts` | Setup, client registration and the private settings form |
| `src/bot.ts`, `bot_management.ts`, `cli_bot.ts` | Scheduled Hermes bots |
| `src/compat/` | Python's behaviour where Node differs: JSON formatting, `repr`, `round`, string methods, URL quoting, `html.unescape`, `difflib`, tomlkit formatting, pydantic validation |
| `scripts/build.mts`, `build-mcpb.mts`, `version.mts` | The bundle, the Claude Desktop extension, the version pins |
| `plugins/evidence-review/`, `.agents/plugins/`, `.claude-plugin/` | The Codex/ChatGPT and Claude Code plugins and their marketplaces |

## Search engine

The database search engine in `src/medsearch/` (query compilation, MeSH resolution, PubMed/PMC/OpenAlex/Semantic Scholar/Scopus clients, deduplication and ranking) was merged from [hermes-medical-search](https://github.com/junhewk/hermes-medical-search) 0.2.1 (MIT) and is maintained here. For debugging it can run on its own: `node server/evidence-review.mjs medsearch --help`.

## The TypeScript port and Python 0.4.0

0.5.0 is a port of the Python package 0.4.0 to TypeScript. Its rule: tool names, argument schemas,
results and their key order, every message, prompt and guide, and every file written to disk are
those of 0.4.0, so a researcher's projects, settings and bots carry over and the model sees the
same server. The only wording changes are the sentences that told users to run `uvx med-lit-mcp`;
they now name `npx -y evidence-review`. Bugs found in 0.4.0 were ported as they were and recorded, not
fixed, so the two versions can be compared call by call.

Conventions that keep it that way:

- **Names.** `snake_case` functions became `camelCase` in a file of the same base name
  (`wiki_export.py` → `src/wiki_export.ts`); data keeps Python's names (dict keys, JSON fields,
  SQLite columns, constants). Python's keyword-only parameters are a final options object:
  `fetch_batch(run_id, uids, *, max_items=5)` → `fetchBatch(runId, uids, { maxItems = 5 } = {})`.
- **Sync or async.** Anything that locks a run, uses the network, sleeps or waits for a process is
  async; SQLite (`node:sqlite`) and file reads and writes are synchronous. A SQLite transaction is
  never held across an `await`.
- **Locks.** A lock is an in-process queue per lock file plus an exclusive SQLite transaction on the
  same file, which works on all three systems and is released when a process dies. 0.4.0 held
  `flock` on that file; the two versions do not see each other's locks.
- **Messages.** Errors a user or model sees are the Python exception classes in `compat/py.ts`
  (`ValueError`, `KeyError`, `OSError_`, …), printed with `errorText(e)`, never a bare `Error`.

### Python semantics

Code that formats, sorts, splits, rounds, quotes or hashes uses `src/compat/`:

| Python | Use |
| --- | --- |
| `json.dumps(v, …)`, `json.loads` | `dumps(v, { indent, sortKeys, ensureAscii })`, `loads` (keeps `1.0` a float); never `JSON.stringify` for anything written or hashed |
| a float that can be whole (`round(x, 3)`, `float(…)`) | `pyFloat(x)`, `pyRound(x, n)` (ties judged on the exact binary value), so JSON shows `1.0` |
| `repr(x)`, `str(exc)` | `repr(x)`, `errorText(e)` |
| truthiness, `==` and `deepcopy` on data | `truthy`, `same`, `deepcopy` |
| `len(s)`, `s[a:b]` on text | `pyLen`, `pySlice` (code points, not UTF-16 units) |
| `s.split()`, `s.strip()`, `" ".join(s.split())` | `pySplit`, `pyStrip`, `squash` (Python's whitespace set) |
| `sorted(strings)` | `sort(cpCompare)` (code-point order; never `localeCompare`) |
| `urlencode`, `quote`, `quote_plus` | `compat/url.ts` (URLSearchParams encodes `*` and `~` differently) |
| `str.casefold`, `html.unescape` | `compat/casefold.ts`, `compat/html.ts` (tables generated from Python) |
| `datetime.now(UTC).isoformat()` | `now()`, `isoformat`, `fromisoformat` |
| `xml.etree.ElementTree`, `difflib.SequenceMatcher`, tomlkit | `compat/etree.ts` (+ `etree-extra.ts`), `compat/difflib.ts`, `compat/tomlkit.ts` |
| `//` and `%` on negatives | `floorDiv`, `pyMod` |

More to know:

- `d.get(k)` is `null` for a missing key, and output must say `null`, not omit the key.
- **Key order.** JS objects keep insertion order except for integer-like keys (`"12"`), which go
  first. Where keys can be numbers, use a `Map` (`dumps` writes Maps in order).
- **Regular expressions.** Python's `str` patterns are Unicode-aware. In JS use the `u` (or `v`)
  flag and spell classes out: `\w` is `[\p{L}\p{Nd}_]`, `\d` is `\p{Nd}`, `\s` is `PY_WS`.
  `re.fullmatch` is `^(?:…)$`; Python's `$` also matches before a final `\n`.
- **SQLite.** `src/store.ts` gives Python's sqlite3 API: `database(file, conn => …)`,
  `conn.execute(sql, params)` with `fetchone()`, `fetchall()`, `scalar()`, `lastrowid` and
  `rowcount`. Rows are objects by column name, so name every selected expression
  (`SELECT COUNT(*) AS n`) or use `scalar()`. Keep the SQL text identical to Python's.

### Tests

Each pytest test was ported one for one under its own name (`test("test_screening_needs_quote", …)`),
so the suites can be compared. `test/helpers.ts` is `tests/helpers.py`: `const c = useCase()` gives
the temporary environment and `c.project`. ES modules cannot be patched from outside, so a module
whose functions tests replace exports a `hooks` object and calls them through it
(`patch(c, fetch.hooks, "unpaywallLocations", async () => [])`). Tests never use the network or a
real user folder. To capture what a command prints, use `test/capture.ts`: replacing
`process.stdout.write` outright also swallows the test runner's own reports.

### Comparing with Python

`pyCall([{ call: "med_lit_mcp.matching.similarity", args: ["a", "b"] }])` (`test/oracle.ts`) returns
what Python 0.4.0 answers. Answers are recorded under `test/oracle/recordings/`, so the tests run
without Python; to record new cases, install 0.4.0 in `.venv` and set
`MED_LIT_ORACLE_PYTHON=.venv/bin/python`.

`test/differential/run.mts` runs whole reviews through both servers over stdio:

```bash
node --import tsx test/differential/run.mts record <cassette>          # Python 0.4.0, live network
node --import tsx test/differential/run.mts live <cassette> [--bundle] # 0.5.0, live network
node --import tsx test/differential/run.mts compare <cassette> <out>   # both, replaying the cassette
node --import tsx test/differential/run.mts compat <cassette> <out>    # 0.5.0 reopens a review 0.4.0 made
```

`record` and `live` run a full-mode review against the real databases and save every HTTP
response; `MED_LIT_DIFF_MODE=basic` runs a basic review instead. `compare` replays the responses to
both servers (Python through `test/differential/py/sitecustomize.py`, Node through
`test/differential/replay.mjs`) and compares every call's result and every file both wrote, after
replacing run ids, times, digests of times and the temporary root. `--bundle` runs the built
bundle. Cassettes are not committed: they hold full texts of articles.

## Compatibility and validation

Review locks, private credential storage and process recovery support Linux, macOS and Windows.
CI runs typecheck, lint, the tests, the build, `npm pack` with `npx` from another folder and both
install scripts on Linux, macOS and Windows with Node 22.13, 22 and 24. The port's checks against
0.4.0 are recorded in [TypeScript port 0.5.0 against Python 0.4.0](validation/typescript-port-20261203.md).

When testing setup or bot registration, use temporary `MED_LIT_CONFIG_DIR`, `MED_LIT_STATE_DIR`,
`MED_LIT_PROJECTS_DIR`, and the client's own configuration directory (`HERMES_HOME`,
`CLAUDE_CONFIG_DIR` or `CODEX_HOME`). Check the generated registration and the form's reviews folder
before submitting synthetic values. Preserve those paths in the server environment. Never run
these tests against a researcher's saved settings or put real credentials in fixtures or transcripts.

To try the published commands (`npx -y evidence-review connect codex`, a plugin's
`npx -y evidence-review@<version> mcp`) before a release is on npm, pack it and serve the tarball with
`node test/local-registry.mjs evidence-review-<version>.tgz 4873`. Then put
`registry=http://127.0.0.1:4873/` in the `.npmrc` of a temporary `HOME`. Other packages are passed
on to registry.npmjs.org.

Earlier validation (the 0.4.0 Python release and the desktop installers until 0.2.0) is in the
[validation record](validation.md).
