# Done

Modules (all from `src/med_lit_mcp/*.py` 0.4.0):

- `src/search.ts`: question normalization and validation (MeSH checks, warnings, drafts), identifier lookups
  (PubMed/Crossref by title), known-article matching, result import, Europe PMC, `addSkipped`, the background
  search process (`searchCommand`, `searchArgv`, launch/poll/wait, `startSearch`, `startUpdate`, `resumeSearch`,
  `_ACTIVE`), and `htmlUnescape` (see Differences).
- `src/triage.ts`, `src/screening.ts`, `src/research.ts` (with `EVALUATION_RULES`, `REPORT_RULES`, `reportBrief`,
  `nextReport`, `recordReport`, `recordEvaluation`, `researchNext`, `renderReport`, `recordLimits`, `reportPath`).
- Tests: `test/search.test.ts`, `test/screening.test.ts`, `test/research.test.ts` (every Python test, same names),
  plus oracle comparisons recorded in `test/oracle/recordings/{search,screening,research}.json`.
  `test/search-fakes.ts` holds `FakeProcess`, `writeResults` (tests/test_search.py's), `option` and `writeStderr`;
  bot, server and settings tests can import them.
- `test/helpers.ts`: one `setUps.push` (as helpers.py) patches `search.hooks.findIdentifiers` and
  `search.hooks.resolveMesh` for every test.

Test status:

- `test/search.test.ts`: 21/21 pass (18 ported + 3 oracle: normalize_question/record_uid/titles_match/normalize_sources,
  europepmc_query, html.unescape).
- `test/screening.test.ts` (13 ported + 1 oracle) and `test/research.test.ts` (22 ported + 1 oracle) cannot load yet:
  `src/matching.ts` (dsh) is missing, and research imports `wiki.ts`, which also needs `src/contracts.ts` (dsh).
  Run against a local stand-in for those two modules (only `fold`/`containsVerbatim` real, kept in my scratchpad,
  not in the repo): screening 14/14 pass, research 22/23 pass. The one failure is
  `test_bot_projects_are_refused`, which needs `src/bot.ts` (`createBot`), not yet written.
- `pnpm typecheck`: my files' only errors are the missing `./matching.ts` (research.ts, screening.ts) and
  `../src/bot.ts` (research.test.ts).

Signatures match what `src/server.ts` calls (checked against its wiring): `validateQuestion(question, sources, owner)`,
`startSearch(project, question, sources, {limitPerSource, waitSeconds})`, `resumeSearch(runId, waitSeconds,
{retryFailedSources})`, `addSkipped(runId, uids)`, `loadDraft`, `setCriteria(runId, include, exclude, {replace, reasons})`,
`screening.nextBatch(runId, batchSize, {newRound})`, `recordDecisions(runId, revision, decisions, {client})`,
`review(runId, uid, decision, reason, {criterion, client})`, `triage.nextBatch(runId)`, `recordScores(runId, revision,
scores)`, `researchNext(name, runId, confirm)`, `nextReport(runId, offset)` (sync), `recordReport(runId, answer, body,
findings, limitations)`, `recordEvaluation(runId, sufficient, assessment, gaps, adequate, question)`, `reportBrief(manifest)`.
Everything that locks a run, sleeps, spawns or reaches the network is async; `nextReport`, `renderReport`, `loadDraft`,
`recordLimits` and the pure helpers are sync.

# Differences

- Background search: `searchCommand()` is `selfCommand("medsearch")` (lead's instruction) instead of
  `[sys.executable, "-m", "med_lit_mcp.medsearch"]`; `searchArgv` appends `run …` or `search <dir>` as Python does.
  `spawn` with `detached: true` (start_new_session), `stdio: ["ignore", out, err]`, `cwd` the run folder, `unref()`.
  Added `windowsHide: true` so no console window opens for it on Windows.
  Popen raises when the program cannot start; spawn reports it as an `error` event, so the launch awaits
  `spawn`/`error` and rethrows. `_ACTIVE` keeps the ChildProcess; `poll()` reads `exitCode`, or minus the signal
  number for `signalCode`, as Popen.poll() reports a signal.
- Test seams: tests patch `search.hooks` (`spawn` for `subprocess.Popen`, `processAlive` for `os.kill`, `safeHttp`,
  `ncbiPause`, `pubmedByTitle`, `crossrefByTitle`, `findIdentifiers`, `resolveMesh`) and `research.hooks`
  (`wikiEvidence` for `_wiki_evidence`, `workPlan` for `wiki.work_plan` as research calls it).
- `html.unescape` (Europe PMC abstracts): implemented in search.ts with Python's algorithm (charref regex, invalid
  charref table, invalid code points, longest legacy-name prefix) but with the HTML 4 entity names (plus `&apos;`,
  `&lang;`/`&rang;` as HTML 5 maps them) instead of all 2,231 HTML 5 names: a rare HTML 5-only name such as
  `&checkmark;` stays as written. The oracle test compares 10 strings with Python's `html.unescape`. A full table
  belongs in a shared `src/compat/html.ts` (see Requests); I could not add the generated table myself.
- `str.isdigit()` is `\p{Nd}` (Python also counts superscript digits; not reachable with identifiers here).
- Network failures: Python catches `OSError`/`URLError`/`ValueError`/`JSONDecodeError`; the port also catches
  fetch's `TypeError("fetch failed")`, `TimeoutError` and `AbortError`. Their messages (in `lookup failed: …` and a
  failed Europe PMC search's `search_error`) are Node's, not urllib's.
- `_stderr_tail` reads the log as UTF-8 with replacement; Python used the locale encoding (`read_text`), which
  is UTF-8 except on Windows code pages.
- research `_wiki_evidence`: the relationships query names its two `canonical_name` columns apart
  (`AS source_name`, `AS target_name`) because the TS connection returns rows keyed by column name; the values are
  the same.
- research `_terms` compares questions' term groups as sorted JSON strings in place of frozensets of frozensets
  (same equality).
- research appendix `name.capitalize()` upper-cases the first character (Python title-cases it; differs only for
  digraph letters such as `ǆ`).
- search's default search settings come from the settings schema (`defaultFor(defs.SearchSettings)`) since
  settings.ts exports no `searchDefaults()`.

# Known issues seen (ported as-is, not fixed)

- search `import_results`: the local `dropped` list is never filled, so each update first records
  `dropped_over_cap: []`; `triage.select_candidates` overwrites it later for capped updates.
- search `_crossref_by_title`: `issued.date-parts` of `[[]]` raises IndexError, which `find_identifiers` does not
  catch (it catches OSError/ValueError/URLError/JSONDecodeError), so one malformed Crossref item fails the import.
- search `poll`: when `import_results` fails part-way, its partial changes to the in-memory manifest (articles,
  `already_known`, …) are saved by `_fail` together with the failure.
- screening `_pending` sets `screening` on an article with no title or abstract without moving an older
  revision's screening to `screening_history` (unreachable today: changing criteria moves them first).
- research `research_next`: after `confirm=…` re-reads the manifest, `articles` (used for the uncertain list and
  the fetch count) still refers to the earlier copy.
- research `_day`: month `00` gives "December" (`MONTHS[-1]`), months 13+ raise IndexError.

# 2.2 wording changes

- search.ts `validateQuestion` warning: was `scopus needs SCOPUS_API_KEY (uvx med-lit-mcp keys set scopus), so it
  will fail`, now `` `scopus needs SCOPUS_API_KEY (${COMMAND} keys set scopus), so it will fail` `` (COMMAND from
  config.ts; marked `// 2.2 exception` in the code). No other `uvx med-lit-mcp` text in these four modules.

# Requests

- `src/fetch.ts` (fetch/wiki worker): please export `ncbiPause` (`_ncbi_pause`, which search.py imports).
  Until then search.ts uses fetch's export when present and otherwise its own copy of the pause (same intervals,
  but a separate clock of the last NCBI call).
- `src/compat/html.ts` (lead): Python's `html.unescape` with the full HTML 5 entity table, for search.ts (and any
  other module that unescapes). The full table, generated from Python's `html.entities.html5`, is at
  `/tmp/claude-1000/-home-jk-programming-med-lit-mcp/331b7ca2-1782-46b1-93d8-370efa479357/scratchpad/html5-entities.json`
  (scratchpad, may be cleared); search.ts's `htmlUnescape` can then delegate to it.
- `src/compat/py.ts` (lead): an exported `IndexError` (search.ts and research.ts each define a local one).
- `src/settings.ts` (lead): an exported `searchDefaults()` like `researchDefaults()`, for search.ts.
- Missing dependencies: `src/matching.ts` (`containsVerbatim`; screening.ts and research.ts import it) and
  `src/contracts.ts` (wiki.ts) from dsh, `src/bot.ts` (`createBot`, research test) — the screening and research
  test files run once these land.
