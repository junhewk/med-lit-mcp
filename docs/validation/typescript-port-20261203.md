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
- Clients: Codex CLI 0.173.0, Claude Code 2.1.335, and on jkworkstation Hermes Agent 0.21.5
  (Node 22.23.5) and dsh-tui 0.20.2.
- Every run used temporary `HOME`, `MED_LIT_CONFIG_DIR`, `MED_LIT_STATE_DIR`,
  `MED_LIT_PROJECTS_DIR`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `HERMES_HOME`. The contact
  address was a placeholder (`med-lit-differential@example.org`). No real settings, keys or
  reviews were read or written.

macOS is covered by its own section below, Claude Desktop and ChatGPT desktop on macOS included.
Not covered: Windows (both desktop apps there included), Hermes Desktop, Scopus (no key) and deep mode. The CI matrix has not run yet because the branch has
not been pushed.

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
| The commands students type (`npx -y med-lit-mcp …`) from a local registry, Hermes and dsh with a local model | registered; both ran a basic review to a saved report |
| Claude Desktop 18.35363 on macOS, the `.mcpb` | after one fix (the search engine in a worker thread), a full review in chat to a saved report; a Cowork task reaches the same extension |
| ChatGPT desktop 26.1123 on macOS (Work), the plugin | a full review to the wiki; the agent stopped before the report. Four med-lit faults found in both desktop reviews, fixed (below) |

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

## macOS

MacBook Pro, macOS 15.8.3 (arm64), the same commit copied over as a git bundle into `/tmp`. A
Claude Code session on that Mac ran the checks from a written brief. Every client CLI ran inside a
`sandbox-exec` profile that allowed writes only to the test's temporary folders. The Mac's own
med-lit settings and reviews and its Codex, Claude and Hermes folders were not written.

| Check | Result |
| --- | --- |
| Typecheck, lint | clean |
| Tests, Homebrew Node 26.14.0 and the official Node 22.13.0 | first run: 570 pass, 1 fail (below), 1 skipped (Windows); after the fix (662e198): 571 pass, 0 fail, 1 skipped on both |
| `npm pack`, then `npx --package=<tgz>`: `--version`, `--check`, stdio (42 tools) | works; stdout only JSON-RPC |
| `scripts/install.sh --dev … --yes --no-register` with macOS's `/bin/bash` 3.2 | exit 0; under a write-deny sandbox, nothing written outside the temporary folders |
| `.mcpb` built and unpacked, `node server/index.mjs` (also with unfilled `${user_config…}` values) | 42 tools; placeholders read as unset |
| The six differential runs against Python 0.4.0 | the same as Linux: 0 differences in the five replays, the one expected in compat |
| Codex 0.173, Claude Code 2.1.335 and Hermes 0.22.4 in temporary homes | 0.4.0 uvx entries replaced, plugins installed (0.5.0, enabled), `remove` works; the `--dev` entry passes `hermes mcp test` (42 tools) and starts under `env -i PATH=/usr/bin:/bin` |

The failing test was `test_a_checkout_runs_its_built_server`. macOS's temporary folder
`/var/folders/…` is a link to `/private/var/folders/…`. The install script reports the checkout
path as given, while the test expected the resolved path. The test now makes its folder under the
resolved temporary path. The script did not change.

What a Mac app started from the Dock sees:

- `launchctl getenv PATH` is empty, so such an app gets launchd's default
  `/usr/bin:/bin:/usr/sbin:/sbin`.
- Homebrew's node and npx are in `/opt/homebrew/bin`, and the nodejs.org installer's are in
  `/usr/local/bin`. Neither folder is on that default PATH.
- The plugins start plain `npx`, as article-review's plugin does. They work only if the app builds
  a fuller PATH itself, for example from the login shell. ChatGPT desktop does on this Mac, where
  nvm loads Node from `.zshrc`: its plugin started `npx` (see ChatGPT desktop below). Claude
  Desktop does not.
- The registrations from `connect` and `setup` do not depend on that. They start an absolute node
  on npm's `npx-cli.js`, and their `PATH` entry puts Node's folder first. Without that entry, the
  package's `#!/usr/bin/env node` program fails with `env: node: No such file or directory`.

### A review driven by a model

A Claude Code 2.1.335 session (Opus 5.5) on the Mac ran a full-mode review through the built
server. It loaded only that server (`--mcp-config` with `--strict-mcp-config`), with temporary
folders and the placeholder contact. The tester played the researcher. The question was the one
from the October test: how large language models support shared decision making. The settings
were 2023 onward, English, 15 records per source, at most 20 screened and 3 full texts.

The model went through every stage the server leads:

- It drafted and checked the question.
- It waited for approval, then searched PubMed, PMC and OpenAlex: 45 records, 37 after
  duplicates.
- It proposed criteria and raised a judgment call (LLM-simulated patients for training).
- It ranked the titles and screened the top 20: 12 included, 2 excluded and 6 put to the
  researcher.
- It fetched 2 PMC full texts. The third article had no full text and fell back to its abstract.
- It extracted from 3 articles and synthesized 6 entities with subagents.
- It exported the wiki: 69 entity pages and 3 source pages.
- It saved a 24 KB report on 15 included articles, with an answer, the strength of the evidence
  and the limits of the run.

Of all the tool calls, one failed: the expected "No project yet; call create_project …" at the
start, which 0.4.0 gives as well.

One reading problem, not a port difference: after validate_question, the model said the MeSH
headings were "not confirmed". The saved question kept both ("Decision Making, Shared", "Large
Language Models") with no removal note, which is how 0.4.0 leaves confirmed headings. Their
`resolved_mesh` stays empty until the search runs, and the model read the empty list as a failed
check.

Hermes Desktop's Node on this Mac is `~/.hermes/tools/node-26.7.0-darwin-arm64/bin` (node, and npx
beside it). The port's search for it finds that folder. It is used only when npx is not on PATH.

Observations, unchanged in the code:

- `--dev` registers `process.execPath`. With Homebrew that is the versioned
  `/opt/homebrew/Cellar/node/26.14.0/bin/node`, which `brew upgrade node` removes. Ordinary
  registrations use `/opt/homebrew/bin/node` and `/opt/homebrew/lib/node_modules/npm/bin/npx-cli.js`,
  which survive upgrades.
- A registration's PATH is the whole PATH of the shell `connect` ran in, duplicates included.
- `connect hermes` says "registered with Hermes" when Hermes saved the entry disabled because its
  connection test failed. 0.4.0 has the same check (it looks for "Saved").

### Claude Desktop

Claude Desktop 18.35363.0 (Electron 45.4.1, built-in Node 24.22.3) on the same Mac, 2026-12-04.
The `.mcpb` built from this branch was installed under Settings → Extensions with the
researcher's own contact address and no keys. Unlike the checks above, this was not sandboxed: the
review is the researcher's own, in `~/med-lit`. The steps in Desktop were the researcher's; the
logs (`~/Library/Logs/Claude`) and the project folder were read afterwards.

- Desktop starts the extension with its built-in Node ("Using UtilityProcess … built-in node is
  compatible", "Using built-in Node.js for MCP server") and lists 42 tools.
- With the first build, `start_search` failed. Desktop's log at that moment:
  `MCP server tried to launch the app executable via child_process (spawn); refused`. The search
  engine is a detached process started with `process.execPath`, and in Desktop's utility process
  that is the app itself. Fixed: under Electron (`process.versions.electron`) the engine runs in a
  worker thread of the server, its output in the run's log files (`searchInThread`,
  `startSearchThread` in `src/search.ts`); everywhere else it stays a detached process. Two tests
  were added: the engine in a thread writes its output and exit status, and a thread past the time
  limit is stopped. The first skips on Node 22.13.0 and 22.20.0, which do not apply the tests'
  TypeScript loader (`--import tsx`) in a worker thread ("Unknown file extension .ts"); 22.23.4 and
  24 do. The bundle needs no loader: on 22.13.0 it ran the engine in a thread by hand (`--version`
  exit 0; a missing strategy, exit 2 with the error on stderr). The run the refused launch left stays `running` with no pid until it is next
  polled, which fails it.
- With the fix, a full-mode review in a Desktop chat ran to the end. The question was approved,
  then PubMed, PMC and OpenAlex returned 20 records each: 60, 46 after duplicates. Criteria were
  approved, titles triaged and abstracts screened: 7 included. All 7 were fetched (limit 8). The
  wiki has 196 entity pages, 16 of them with a synthesis, and the report was saved. The run's
  `search_pid` is null: the engine ran as a thread, and nothing more was refused.
- The chat did not run on the Mac. During the review Desktop started no local session; it announced
  the extension's 42 tools through its device bridge (`localMcpBridge`), and its web log tags the
  session `remote_cowork`. The wiki step showed one step per article ("Wiki extraction PMC…"), then
  the duplicate review and four synthesis batches.
- A Cowork task started on the Mac (a local session: `[CCD] session spawn`) called
  `med_lit_settings` through the same extension and reported the contact address set and no keys.
  Cowork needs no install of its own.
- The plugin is not a route for Desktop. Started with launchd's default PATH, its `npx` fails
  (`spawn npx ENOENT`), and this Mac's login shell (`zsh -l`) does not find npx either, because nvm
  loads from `.zshrc`. Anthropic's plugin documentation says a plugin's local server is ignored in
  chat.
- The model noted three flaws in its own syntheses, none from Desktop: a bracketed insertion
  "[made]" inside a quotation (`ChatGPT.md`), a related-entity line without a citation
  (`AI literacy.md`), and one quotation cited to three sources. `record_synthesis` checks that a
  page cites its entity's sources, not each sentence or quotation.

### ChatGPT desktop

ChatGPT 26.1123.101703 on the same Mac, 2026-12-04, in a Work conversation. The plugin was installed
from this branch's marketplace (`codex plugin marketplace add junhewk/med-lit-mcp --ref ts-port`,
`codex plugin add med-lit@med-lit`), so it started `npx -y med-lit-mcp@0.5.0 mcp` from npm, a build
without the worker-thread fix. Like the Desktop review, this was the researcher's own, in
`~/med-lit`, with no keys; the project folder and the Work folder were read afterwards.

- `npx` started: the med-lit tools were there, the browser form saved the contact address, and the
  search ran as a detached process (its output is in the run's `search.stdout.log`).
- The review: PubMed, PMC and OpenAlex returned 20 records each, 55 after duplicates. Screening
  included 17 (2 of them the researcher's own decision on uncertain articles), excluded 25 and left
  11 undecided. The project's fetch limit was 8, as in the Desktop review: 8 were fetched (3 full
  text, 5 abstract only) and 9 skipped, including both of the researcher's.
- The wiki has 144 entity pages; the 8 entities with two or more sources have a synthesis. All 250
  quotations in the relationship lists are verbatim in the stored text, and every synthesis
  paragraph cites its sources, with no quotation or insertion in the prose.
- There is no report. After the wiki the agent zipped the project's pages into its Work folder
  (`~/Documents/Codex/<date>/<conversation>/`) and tried to save the ZIP to ChatGPT's file library,
  which failed. The ZIP holds the same 154 pages as the project folder.

### Faults found in both desktop reviews, fixed

They are med-lit's, not the clients'. Claude Desktop met three of them, or would have: its review
included 7 articles, under the same limit of 8.

- **The fetch limit left out what the researcher chose, without asking.** Fetch followed the search
  ranking only, so the 9 skipped were ranks 38–52, among them the two the researcher had included
  and the articles most directly on the question. Raising the limit afterwards fetched nothing:
  skipped articles were never queued again. Now the researcher's own inclusions are fetched first,
  then the ranking; a raised or removed limit fetches the skipped ones on the next `fetch_articles`;
  and `research_next` stops at a new checkpoint, `fetch_limit`, that lists the articles beyond the
  limit and asks to raise it or keep it (`confirm="keep_fetch_limit"`, recorded in the run as
  `fetch_limit_kept`). More articles beyond it later are asked about again.
- **Nothing said the report follows the wiki.** `research_next` gave that order when the wiki began,
  but `wiki_tasks`' last step said only "Call export_wiki; the wiki is the folder …", and its
  hand-off to a new conversation did not say how to resume. Now, in a review, the export step says to
  call `research_next` next, and the hand-off names the run and the call that resumes it. The wiki
  guide says the same.
- **Every synthesized page had an empty Synthesis section and two Relationships headings** (8 of 8
  here, 15 of 16 in Claude Desktop). A synthesis is written in `## ` sections, Relationships last,
  and the page put them after its own `## Synthesis` and then added its `## Relationships` list.
  Now the export moves the synthesis's sections one level down (`### Overview`, …); the stored text
  is unchanged, so `update` mode still patches sections by name, and the next export fixes existing
  wikis.
- **The full text was not in the wiki.** It was only in `.med-lit/runs/<run>/sources/<sha256>.txt`,
  hidden and named by hash, so a quotation could not be checked from the wiki, and Obsidian, which
  ignores hidden folders, could not reach it. Source pages now end with a Full Text section, the text
  as stored (a line that Markdown would turn into a heading, quote, rule or code block is escaped,
  and `[[` cannot make a link), with a reminder to check the article's license before sharing.

Tests: the fetch order and a raised limit (`test/settings_applied.test.ts`), the checkpoint and
`keep_fetch_limit`, and the hand-off in a review (`test/research.test.ts`), the nested sections and
the full text in the exported scenario, and the two Markdown helpers (`test/wiki.test.ts`). The
comparisons with Python 0.4.0 apply these changes to Python's answers first (`test/since-python.ts`):
the guides, research_next's `confirm` values, the scenario's pages and the hand-off text. Every
other difference still fails. The suite: 579 tests, 578 pass, 1 skip, 0 fail on Node 22.23.4.

### The ChatGPT review finished on 0.5.1, and what 0.5.2 changes

The ChatGPT review above was continued on 0.5.1 in new Work conversations. After the plugin was
removed and installed again, the old conversation no longer reached med-lit: its agent said so and
began writing the report from the files on disk. A new conversation, told to continue the run,
reached it at once. The `fetch_limit` checkpoint listed the 9 articles left out (the two the
researcher included among them: the first 8 were fetched under 0.5.0, before inclusions came first),
the researcher raised the limit to 17, and fetch stored 3 more full texts, 5 abstracts and 1 failure.
The agent then did 5 wiki tasks and stopped, as `wiki.tasks_per_conversation` says.

Two requests med-lit could not meet sent the agent outside it:

- **Open copies med-lit could not find.** For 3 articles med-lit had only the abstract, but the agent
  found free PDFs on the web: a journal's own PDF, a reprint in a collection, and a SciELO PDF.
  OpenAlex lists the first two as closed, and SciELO refuses automated downloads. med-lit had no way
  to take a text from elsewhere, so the agent read them itself.
- **A wiki from full text only.** Asked to build the wiki only from the articles with full text,
  the agent wrote one by hand as Markdown outside med-lit, from 9 articles (6 stored by med-lit, the
  3 above), and reported the wiki finished. med-lit's own wiki stayed half built, with no report.
  Every quotation that could be checked was verbatim (15 from med-lit's texts, 4 against the PDFs;
  SciELO's 2 could not be downloaded), but the synthesis had none of med-lit's checks. Asked why, the
  agent said it should have explained the limit first.

0.5.2:

- **`add_full_text`** stores an included article's full text from a PDF: at a URL, or downloaded by
  the researcher in a browser (`path`, with `url` as where it is published), optionally only some of
  its pages. The text must name the article's title or DOI unless the researcher confirms it is the
  article. The article then counts as full text, and the wiki reads it again. On a copy of this
  project it stored the journal PDF (by path) and the collection's introduction (PDF pages 8-12,
  where both of the agent's quotations are); the SciELO URL was refused with a 403, and the message
  says to download it in a browser.
- **`wiki.full_text_only`** builds the wiki only from articles read in full. Evidence already
  extracted from abstracts leaves the graph, pages that cited it are updated to drop it, and the
  export, its index and the graph export leave abstract-only articles out (run status: `skipped`).
  On the copy, `wiki_tasks` then had only the two added articles left to extract.
- **The instructions** now say that everything the review produces comes from med-lit's tools: when
  the researcher asks for something they cannot do, the agent says so and offers the closest option,
  and never builds a wiki, report or evidence outside med-lit. The fetch guide and step point to
  `add_full_text`.

Tests: `add_full_text` from a URL and from a file, page ranges, the identity check and its refusals
(`test/fetch.test.ts`), its arguments (`test/validation.test.ts`), and full text only on and off
again (`test/wiki.test.ts`). The comparisons with Python leave out the new tool and apply the guide
changes. The suite: 585 tests, 584 pass, 1 skip, 0 fail on Node 22.23.4.

## The commands students type, before publishing

0.5.0 is not on npm yet. To run `npx -y med-lit-mcp …` exactly as students will,
`test/local-registry.mjs` served the packed tarball as `med-lit-mcp` on 127.0.0.1 and sent every
other package name on to registry.npmjs.org. The `.npmrc` of a temporary `HOME` pointed npm at it.

Hermes and dsh ran on jkworkstation in visible herdr panes, each in its own temporary home and
folders. Both used the local Qwen 3.8 Flash Next model through the workstation's gateway. The
tester played the researcher and gave the October question: how large language models support
shared decision making. The settings were basic mode, 2023 onward, 15 records per source, and at
most 20 screened.

| Client | Registration | Review |
| --- | --- | --- |
| Hermes Agent 0.21.5, new `HERMES_HOME` | `npx -y med-lit-mcp setup --email … --yes --no-register`, then `npx -y med-lit-mcp connect hermes`. The entry was enabled: nvm's node 22.22.0 plus `npx-cli.js`. `hermes mcp test` lists the tools. | 37 records, 20 screened, 13 included, report saved, about 5 minutes |
| dsh-tui 0.20.2 (dsh-core 0.2.2-rc.5) | No `connect` target. A `--patch` overlay added `@deepseek-ai/dsh-mcp-client` running `npx -y med-lit-mcp@0.5.0 mcp`, with `HOME`, `PATH` and the three `MED_LIT_*` folders in `env`, 180 s to start and 600 s per tool call. | 36 records, 20 screened, 15 included (the researcher excluded the 2 uncertain ones), report saved |

Each model drafted the question, waited for approval, searched, proposed criteria and waited
again. Then it ranked, screened, put the uncertain articles to the researcher, and wrote the
report from the abstracts.

Notes:

- **A failed call in Hermes, from the model.** Two `validate_question` calls failed. The model
  sent the question as a JSON string that does not parse ("Extra data" at character 982).
  FastMCP's pre-parse, which the port copies, leaves such a string alone, so pydantic's "Input
  should be a valid dictionary or instance of ResearchQuestion" came back, as it would from 0.4.0.
  On its next call the model sent the object.
- **An empty project list in dsh.** With no projects, dsh showed "list_projects returned no
  model-visible content". `list_projects` returns `[]`, which FastMCP sends as an empty `content`
  with `structuredContent: {"result": []}`. 0.4.0 answers byte for byte the same; dsh passes only
  `content` to the model.
- **dsh configuration.**
  - The entries of a patch file go under `- insert:`. Without it, dsh prints `patch: entry
    "med-lit" not found` and starts without the server.
  - dsh's default tool timeout is 60 s, shorter than a search can take.
- **Real settings.** The real `~/.hermes/config.yaml`, `~/.config/med-lit-mcp`, the `~/.dsh`
  patch files and `~/.npmrc` kept their earlier modification times. dsh saved its own sessions
  under `~/.dsh/sessions`.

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
- `connect hermes` and `setup` report "registered with Hermes" when Hermes saved the entry
  disabled because its connection test failed; `cli_setup` only looks for "Saved".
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
