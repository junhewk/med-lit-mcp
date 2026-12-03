# TypeScript port 0.5.0 against Python 0.4.0 — 2026-12-03

0.5.0 is a port of the Python package 0.4.0 to TypeScript, so that every client can start med-lit
with Node's `npx` instead of uv. Its rule: the server a model sees, every file it writes, and
every command a researcher types stay those of 0.4.0. The only wording changes are the sentences
that told users to run `uvx med-lit-mcp` (listed at the end). This record lists what was checked,
how, and what is still different.

## Environment and scope

- Linux (Ubuntu, kernel 6.8), branch `ts-port`.
- Node 22.23.4, and the official Node 22.13.0 build (the oldest supported) for the test suite and
  one whole review.
- Python 0.4.0 in the checkout's `.venv` (Python 3.12.3, mcp 1.30.0, pydantic 2.13.5, httpx 0.28.1,
  pypdf 6.19.0) as the reference.
- Clients: Codex CLI 0.173.0, Claude Code 2.1.335, and Hermes Agent 0.21.5 on jkworkstation
  (Node 22.23.5).
- Every run used temporary `HOME`, `MED_LIT_CONFIG_DIR`, `MED_LIT_STATE_DIR`,
  `MED_LIT_PROJECTS_DIR`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `HERMES_HOME`. The contact
  address was a placeholder (`med-lit-differential@example.org`). No real settings, keys or
  reviews were read or written.

Not covered here: Windows, macOS, ChatGPT desktop, Claude Desktop, Hermes Desktop, Scopus (no key)
and deep mode. The CI matrix has not run yet because the branch has not been pushed.

## Summary

| Check | Result |
| --- | --- |
| Stdio, byte for byte (23 requests: initialize, tools/list, prompts/list, guides, errors) | identical |
| Tool argument validation (2,922 cases against FastMCP + pydantic) | identical values and error texts |
| Whole reviews call by call, 6 replays (full and basic mode, source and bundle, PDFs, Node 22.13) | 0 differences |
| A review 0.4.0 made, reopened by 0.5.0 (19 calls, 44 files) | 1 expected difference (below) |
| Test suite: 573 tests, every Python test name kept | 571 pass, 2 skip, 0 fail (Node 22.23.4 and 22.13.0) |
| `npm pack`, then `npx` from another folder | works; stdout stays clean |
| Plugins from a local marketplace (Codex, Claude Code) | install; start `npx -y med-lit-mcp@0.5.0 mcp` |
| Upgrade from a 0.4.0 registration (Codex, Claude Code, Hermes) | replaced; `remove` works |
| Live network, the bundle (full and basic review) | both reach "done" |

## The MCP surface

The same 23 JSON-RPC requests were sent to both servers over stdio: initialize, tools/list,
prompts/list, the guide topics, and calls that fail. The two responses were identical byte for
byte. This covers 42 tools with their schemas, annotations and descriptions, the prompts, the
server instructions, and the error texts. `--check` printed the same stdout.

Tool arguments: `test/validation.test.ts` holds 2,922 cases. They cover every tool and argument,
odd values, nested questions, decisions, entities and evaluations, and every date form speedate
accepts. Each case gives the same validated value or the same error text as FastMCP and pydantic.

## Whole reviews, call by call

`test/differential/run.mts` drives a scripted review through a server over stdio. It records every
HTTP response (the cassette), then replays the cassette to Python 0.4.0 and to the port.

- Python is replayed through `test/differential/py/sitecustomize.py` (httpx and urllib), Node
  through `test/differential/replay.mjs` (fetch).
- Each run compares every call's result and every file both servers wrote: project and state JSON,
  search artifacts, source texts, wiki pages, `sgb-export.json`, the report, and every SQLite
  table.
- Before comparing, run ids, times, the temporary root, the version, and the two digests that hash
  creation times are normalized.
- Python replayed against itself gives 0 differences, so the normalization hides no real change.

A full review is 71 calls. It runs search of PubMed, PMC, OpenAlex and Semantic Scholar, criteria,
triage, 3 screening batches, fetch of 3 articles, 3 extractions, 2 syntheses, export, 3 report
portions, the saved report, and status and list calls. A basic review is 51 calls; it has no fetch
and no wiki.

| Cassette | Mode | Port as | Calls | Files | Differences | Misses |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Recorded live by 0.4.0 | full | source | 71 | 44 | 0 | 0 |
| Recorded live by 0.4.0 | full | bundle | 71 | 44 | 0 | 0 |
| Recorded live by the bundle (other articles) | full | bundle | 71 | 43 | 0 | 0 |
| Recorded live by the bundle | basic | bundle | 51 | 32 | 0 | 0 |
| The previous full one, Unpaywall pointed at 2 PDFs | full | bundle | 71 | 43 | 0 | 0 |
| The same | full | bundle on Node 22.13.0 | 71 | 43 | 0 | 0 |

What the recordings contain:

- Two PMC full texts.
- Abstract fallbacks after PMC answers with no body, and after Europe PMC 500s and timeouts.
- An NCBI 429 with retry.
- In the PDF run: a LibreOffice article PDF (embedded subset fonts, ligatures), and a hand-written
  PDF in the unembedded standard Helvetica (WinAnsi `é`, a line-end hyphen). pdf.js needs its
  standard-font data from the bundle's `pdfjs-dist/` folder to read the second one. Both servers
  read both PDFs (`unpaywall_pdf`) and wrote the same text, SHA-256 for SHA-256.

Cassettes are not committed because they hold the full texts of articles.

## Reviews 0.4.0 made, reopened by 0.5.0

`run.mts compat` takes the folders 0.4.0 left after the recorded review and opens them twice: once
with 0.4.0, and once with the port, from the same snapshot. It makes 19 calls: list_projects,
list_runs, get_run_status, research_next, list_articles ×2, project_settings, wiki_tasks,
next_wiki_article, next_synthesis, list_duplicate_candidates, find_entities, next_report ×3,
export_wiki, med_lit_settings, and the build_wiki prompt.

All 44 files were identical afterwards. One call differs, as expected: export_wiki reports
`graph_written: true`. This is because `sgb-export.json` names its generator `med-lit-mcp 0.5.0`
where 0.4.0 wrote 0.4.0, so the first export by 0.5.0 rewrites that file once.

## Tests

Every Python test was ported with its name. The exception is the three install-script tests that
became Node checks with the rewritten scripts: `test_runs_this_release_then_setup_then_check`,
`test_a_checkout_runs_its_built_server` and `test_missing_node_explains_how_to_install_it`.

The 573 tests (Python had 313) add the following:

- Pure functions compared with Python 0.4.0's own answers. These are recorded under
  `test/oracle/recordings/`, so the tests need no Python. They include 232 search-engine answers
  and 177 Codex `config.toml` edits checked against tomlkit 0.15.1.
- A search whose artifacts are compared byte for byte with Python's.
- The compat layer against Python itself: `json.dumps` options, `repr`, `round` (ties judged on
  the exact binary value), URL quoting, whitespace splitting, lengths in code points, code-point
  sorting, and `html.unescape` with the full HTML5 table.

Results with Node 22.23.4 and with Node 22.13.0: 571 pass, 0 fail, 2 skipped. The skipped tests are
the Windows DACL check, and the missing-Node check, which cannot run where Node is installed in
`/usr/bin`. Running each file on its own gives the same 573 tests. `pnpm typecheck` and `pnpm lint`
are clean.

Node 22.13.0 first failed 61 tests. Node added `StatementSync.columns()` in 22.16, and the port's
SQLite layer used it to tell whether a statement returns rows. On older Node it now asks SQLite
(`EXPLAIN`, a `ResultRow` instruction). On Node 22.23 the two answers agreed for every statement
the suite runs.

## Package and installs

- **Bundle.** `pnpm build` writes `server/med-lit-mcp.mjs` (4.9 MB), `server/med-lit-viewer.mjs`,
  pdf.js's cmaps, standard fonts and wasm, the two HTML pages and `THIRD_PARTY_LICENSES.md`. The
  package has no runtime dependencies: fast-xml-parser and its helpers, pdfjs-dist and smol-toml
  are inside the bundle.
- **npm pack.** `med-lit-mcp-0.5.0.tgz`: 3.0 MB, 208 files. From an unrelated folder with an empty
  npm cache, `npx -y --package=<tgz> med-lit-mcp --version`, `--check` and `mcp` work. npm's
  notices go to stderr, so the MCP stdout stays clean.
- **Claude Desktop extension.** `pnpm build:mcpb` validates the manifest with @anthropic-ai/mcpb
  2.1.2 and packs `med-lit-0.5.0.mcpb`: 3.0 MB, 206 files, server type node,
  `compatibility.runtimes.node` ">=22.13.0". Unpacked, `node server/index.mjs` with an unfilled
  projects folder and an empty key answers initialize and lists 42 tools.
- **Codex plugin.** Installed from a local marketplace (`codex plugin marketplace add <checkout>`,
  then `codex plugin add med-lit@med-lit`). `codex mcp get med-lit` shows
  `npx -y med-lit-mcp@0.5.0 mcp` with timeouts of 180 and 600 s.
- **Claude Code plugin.** `claude plugin marketplace add` and `claude plugin install
  med-lit@med-lit` succeed: version 0.5.0, enabled.
- **Install script.** `scripts/install.sh --dev <checkout> --email … --yes --no-register` runs the
  checkout's build, saves the email and prints `--check`. It wrote nothing outside the temporary
  configuration folder.

### Upgrading from a 0.4.0 registration

- **Codex.** A `[mcp_servers.med-lit]` entry in `config.toml` takes the place of the plugin's
  server of the same name.
  - `connect codex` replaces a 0.4.0 entry (`/usr/local/bin/uvx med-lit-mcp`). The new entry is
    the absolute node plus npm's `npx-cli.js`, `-y med-lit-mcp@0.5.0 mcp`, with 180 and 600 s
    timeouts. The rest of the file is kept byte for byte.
  - With the plugin installed, `remove codex` deletes the entry, and `codex mcp get med-lit` then
    shows the plugin's command.
- **Claude Code.** `connect claude-code` replaces a user-scope uvx entry, and `remove claude-code`
  removes it. A second `remove` says there is none.
- **Hermes** (temporary `HERMES_HOME`). `connect hermes` from the packed tarball replaces a 0.4.0
  entry (`hermes mcp add med-lit --command uvx … --args med-lit-mcp`).
  - Hermes saved the new entry disabled. `hermes mcp add` tries the connection, and
    `med-lit-mcp@0.5.0` is not on npm yet.
  - Registered from the unpacked package with `--dev`, the entry is enabled, and
    `hermes mcp test med-lit` lists the tools.
  - `remove hermes` removes it.
- **pi.** Covered by tests only; pi is not installed on either machine.

## Live network

The bundle ran a full review and a basic review against the real databases through the scripted
client.

- The full review fetched 1 PMC full text and fell back to 2 abstracts. It built 2 syntheses,
  exported the wiki and saved a report with 3 findings.
- The basic review screened and saved a report with 3 findings.
- Both reached research_next `done`.
- These recordings are the second and third cassettes above.

## Differences from 0.4.0

- **Logging.** FastMCP logged "Processing request of type …" to stderr on every request; the port
  logs nothing there.
- **PDF text.** It now comes from pdf.js instead of pypdf. Measured on 5 open-access journal PDFs:
  - 95–99 % of words agree, text lengths are within 1 %, and the page counts match.
  - Most differences are spaces. pypdf splits words at kerning gaps ("develo pment"); pdf.js
    spaces out letter-spaced headings.
  - A real hyphen at a line end that the typesetter followed by a space is joined by the unchanged
    dehyphenation: "clinician-patient" becomes "clinicianpatient".
  - Simple PDFs give identical text.
- **HTTP.** Node's fetch replaces urllib and httpx.
  - The URLs, parameters, User-Agent and retry rules are the same.
  - undici adds `accept`, `accept-language` and `sec-fetch-mode` headers.
  - Up to 20 redirects are followed; urllib stopped at 10.
  - The 20 s timeout covers the whole request.
  - Network error texts are Node's (for example `getaddrinfo ENOTFOUND`).
- **Registration.** The command is the absolute node plus npm's `npx-cli.js`, and the client's
  entry carries Node's folder at the front of `PATH`.
  - This is needed because the package's program is `#!/usr/bin/env node`, and GUI clients often
    start servers without Node on PATH.
  - Consequence: running `setup` again from a shell with a different PATH reports a Codex
    registration conflict, where 0.4.0 reported none.
  - `--dev <checkout>` registers `node <checkout>/server/med-lit-mcp.mjs mcp`.
- **Locks.** A review lock is an in-process queue plus an exclusive SQLite transaction on the lock
  file. 0.4.0 used `flock`, so the two versions do not see each other's locks. The upgrade notes
  say not to run both on the same reviews.
- **Codex `config.toml`.** The editor refuses shapes Codex never writes (an inline `mcp_servers`,
  med-lit as an inline table or dotted keys, or split across the file). It leaves the file
  unchanged and says so; tomlkit would have edited them.
- **Commands.**
  - Help is fixed at 80 columns.
  - The settings form and the viewer answer HTTP/1.1 with `Connection: close`.
  - The viewer lists no folders.
  - Console browsers are not tried.
- **Text and Unicode.**
  - Node's ICU is Unicode 17, Python's unicodedata 16. This matters only for characters new in 17.
  - `casefold`, `isdigit`, `isupper` and `html.unescape` are tables generated from Python. They are
    checked on every code point, or by fuzzing.
- **Time zone names.** These come from the system's zone rules (KST, CET/CEST, EST/EDT and others
  checked). On Windows, ICU's long name is used.
- **Integer-like JSON keys.** These would be ordered first by JavaScript. med-lit writes none; the
  places where keys could be numbers use Maps.
- **Version strings.** The User-Agent and the graph export's generator say 0.5.0.

## 0.4.0 bugs kept as they were

They were ported unchanged so the versions compare call by call. Fixing them is a separate change.

- `import_results` records `dropped_over_cap: []` on every update before triage fills it.
- A Crossref item with empty `date-parts` raises IndexError and fails the import.
- When `import_results` fails part-way, `poll` saves its partial changes together with the failure.
- After a `confirm=…`, `research_next` uses the earlier copy of the articles for the uncertain list
  and the fetch count.
- The report's `_day` turns month `00` into December, and months 13 and above raise.
- `wiki._context` shifts the 500-character excerpt when folding changes a sentence's length.
- A non-UTF-8 `.md` in the wiki makes export_wiki fail instead of leaving the file alone.
- A minimum of 0 sources cannot be requested; it falls back to the setting.
- Two new section headings that differ only in case are both appended.
- A malformed run entry breaks the sort in the update log.
- A mismatched `RunStore.initialize` can replace question and strategy files before it raises.
- PubMed/PMC dates with a day but no month look like year-month.
- From the 2026-12-03 class test:
  - the PICO default search requires only population and intervention;
  - `fetch_articles` without uids takes the next pending article;
  - `record_report` keeps an escaped `\n` literally;
  - screening accepts a re-submitted include over med-lit's own uncertain downgrade;
  - `export_wiki` runs before any extraction;
  - the `.mcpb`'s `ncbi_email` is not required.

## Wording changes (uvx to npx)

`COMMAND` is `npx -y med-lit-mcp`. In the code each change carries a `2.2 exception` comment with
the old text.

| Where | 0.4.0 | 0.5.0 |
| --- | --- | --- |
| missing contact email (every tool that needs it) | ``Alternatively, run `uvx med-lit-mcp setup --terminal` in your own terminal. In ChatGPT desktop Work/Codex, reopen the med-lit installer.`` | ``Alternatively, run `npx -y med-lit-mcp setup --terminal` in your own terminal.`` The installer sentence is gone: the ChatGPT plugin has no installer, and its users take the form the same message names first. |
| validate_question warning | `scopus needs SCOPUS_API_KEY (uvx med-lit-mcp keys set scopus), so it will fail` | `… (npx -y med-lit-mcp keys set scopus) …` |
| bot-project errors (server ×3, bot ×2) | `` `uvx med-lit-mcp setup bot` ``, `` `uvx med-lit-mcp setup bot --edit` `` | `` `npx -y med-lit-mcp setup bot` ``, `` `npx -y med-lit-mcp setup bot --edit` `` |
| setup_status / open_setup_form without a form (×2) | `uvx med-lit-mcp setup --terminal --no-register` | `npx -y med-lit-mcp setup --terminal --no-register` |
| `setup`, end | `Manage keys later with: uvx med-lit-mcp keys` | `Manage keys later with: npx -y med-lit-mcp keys` |
| `setup`, no launcher | `uvx was not found. Install uv first: https://docs.astral.sh/uv/getting-started/installation/` | `npx was not found. Install Node.js first: https://nodejs.org/` |
| settings form, no launcher | `uv was not found. Install uv, then run the med-lit install script again.` | `npx was not found. Install Node.js, then run the med-lit install script again.` |
| `setup bot`, end | `Change it later with: uvx med-lit-mcp setup bot --edit "<name>"` | `Change it later with: npx -y med-lit-mcp setup bot --edit "<name>"` |
