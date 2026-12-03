# Lead notes (feed docs/validation/typescript-port-<date>.md and the final report)

## Results so far (2026-12-03)

- Stdio byte identity: 23 requests replayed against Python 0.4.0 and the port, 0 byte differences
  (initialize, tools/list, prompts/list, guide topics, errors). `--check` stdout identical.
- Tool arguments: 2922 validation cases (every tool and argument, odd values, nested question /
  decision / entity / evaluation, speedate date forms) give the same validated values and error text
  as Python's FastMCP + pydantic (test/validation.test.ts).
- Compat layer against Python itself (test/compat.test.ts): json.dumps options, repr, round
  (ties judged on the exact binary value: round(2.675, 2) = 2.67), urllib quoting, str.split/strip,
  len in code points, code-point ordering. Found and fixed: round(2.675, 2) gave 2.68; round(-0.5)
  lost its sign.
- Differential harness (test/differential/run.mts): live Python recording of a full-mode review,
  281 calls (search of PubMed/PMC/OpenAlex/Semantic Scholar, screening, 3 full texts, extraction,
  synthesis, export, report). Python replayed against itself: 0 differences after normalizing ids,
  times, root paths and the two digests that hash creation times (preflight_digest,
  strategy_digest).
- Codex plugin, local marketplace (`codex plugin marketplace add <checkout>`, `codex plugin add
  med-lit@med-lit`, temp CODEX_HOME): `codex mcp get med-lit` shows `npx -y med-lit-mcp@0.5.0 mcp`,
  startup_timeout_sec 180, tool_timeout_sec 600.
- Claude Code plugin, local marketplace (temp CLAUDE_CONFIG_DIR): `claude plugin marketplace add`,
  `claude plugin install med-lit@med-lit` succeed; version 0.5.0, enabled.
- A `[mcp_servers.med-lit]` entry in Codex config.toml overrides the plugin's server of the same
  name (`codex mcp get med-lit` showed the uvx entry after the plugin was installed). Upgrade path:
  remove the old entry (`npx -y med-lit-mcp remove codex`) or replace it (`connect codex`).

## Differences to report

- FastMCP logged "Processing request of type …" to stderr for every request; the port does not.
- Python's stderr from --check came after stdout (buffering); same text.
- JSON object keys that look like integers ("12") are ordered first by JS objects; Python keeps
  insertion order. med-lit writes no such keys (see PORTING.md).
- Bundle: `pnpm build` gives server/med-lit-mcp.mjs (4.9 MB, packages: fast-xml-parser and its
  helpers, pdfjs-dist, smol-toml); `--version`, `--check`, `connect --help`, `setup --help` work.
- Claude Desktop extension: `pnpm build:mcpb` validates the manifest with @anthropic-ai/mcpb 2.1.2
  and packs med-lit-0.5.0.mcpb (3.0 MB, 206 files). Unpacked, `node server/index.mjs` with an
  unfilled `${user_config.projects_dir}` and an empty key answers initialize (med-lit 0.5.0) and
  lists 42 tools. Whether Claude Desktop's built-in Node is >= 22.13 (node:sqlite) is an instructor
  check (compatibility.runtimes.node is ">=22.13.0").
- connect/remove (test/connect.test.ts, 6 tests): Codex config.toml with a 0.4.0 uvx entry is
  replaced and the rest kept byte for byte; remove leaves the file as before connect; pi likewise.
- Differential review, Python 0.4.0 vs the port from source (2026-12-03 14:52, cassette of the live
  recording): 71 calls each (initialize, tools/list, prompts/list, 12 guides, settings, project,
  question, search of PubMed/PMC/OpenAlex/Semantic Scholar, criteria, triage, 3 screening batches,
  fetch (2 PMC full texts, 1 abstract only), 3 extractions, 2 syntheses, export, 3 report portions,
  record_report, status and lists) and 44 files (project and state JSON, search artifacts, source
  texts, wiki pages, sgb-export.json, report markdown, every SQLite table): 0 differences, 0
  cassette misses. The PDF path was not exercised by this review (see agent-b's PDF comparison).
- casefold: agent-b's compat/casefold.ts and dsh's table in matching.ts agree on all 1,112,064 code
  points; matching.ts now uses the shared one.
- Bundle differential (`compare --bundle`): 71 calls, 44 files, 0 differences.
- Compat (`compat`: a review 0.4.0 made, reopened by 0.4.0 and by the port; 19 calls: list_projects,
  list_runs, get_run_status, research_next, list_articles ×2, project_settings, wiki_tasks,
  next_wiki_article, next_synthesis, list_duplicate_candidates, find_entities, next_report ×3,
  export_wiki, med_lit_settings, prompts/get): 44 files identical; 1 call differs as expected:
  export_wiki says graph_written true, because sgb-export.json's generator names 0.5.0 where 0.4.0
  wrote 0.4.0 (a 2.2 version string), so the first export by 0.5.0 rewrites that file once.
- npm pack: med-lit-mcp-0.5.0.tgz, 3.0 MB, 208 files. From an unrelated folder with an empty npm
  cache, `npx -y --package=<tgz> med-lit-mcp --version/--check/mcp` work; npm's own notices go to
  stderr, so the MCP stdout stays clean.
- Upgrade path, real CLIs in temporary homes:
  - Codex 0.173 (temp CODEX_HOME): a 0.4.0 entry (`/usr/local/bin/uvx med-lit-mcp`) is replaced by
    `connect codex` with absolute node + npx-cli.js `-y med-lit-mcp@0.5.0 mcp`, 180/600 s timeouts,
    the rest of config.toml kept. With the plugin installed, `remove codex` makes `codex mcp get
    med-lit` show the plugin's `npx -y med-lit-mcp@0.5.0 mcp`.
  - Claude Code 2.1.335 (temp CLAUDE_CONFIG_DIR): a user-scope uvx entry is replaced by `connect
    claude-code`; `remove claude-code` removes it; a second remove says there is none.
  - Hermes 0.21.5 on jkworkstation (temp HERMES_HOME and HOME): a 0.4.0 registration (`hermes mcp
    add med-lit --command uvx … --args med-lit-mcp`) is replaced by `connect hermes` from the packed
    tarball; Hermes saved it disabled because `hermes mcp add` tries the connection and 0.5.0 is not
    on npm yet. Registered from the unpacked package with `--dev`, Hermes enables it and `hermes mcp
    test med-lit` lists the tools. `remove hermes` removes it. After publishing: check that
    `connect hermes` saves the entry enabled (instructor check).
- Live network, the bundle driven by the scripted stdio client (temp folders, placeholder contact):
  full review 71 calls (search, triage, 3 screening batches, fetch of 3: 1 PMC full text, 2 abstract
  only, wiki of 2 syntheses, export, report saved with 3 findings); basic review 51 calls (search,
  screening, report saved with 3 findings, no fetch or wiki). Both reach research_next "done".
- Second differential on the port's own live recordings (different articles from the first): full
  review 71 calls / 43 files, basic review 51 calls / 32 files, Python 0.4.0 and the bundle: 0
  differences, 0 misses. This includes PMC answers without a body and Europe PMC 500s/timeouts,
  where both fall back to the abstract.
- PDFs through the bundle: the live cassette with two Unpaywall answers pointed at PDFs (a
  LibreOffice article with embedded subset fonts and ligatures, 2 pages; a hand-written PDF in the
  unembedded standard Helvetica with WinAnsi é and a line-end hyphen, which makes pdf.js load its
  standard-font data from the bundle's pdfjs-dist/ folder). Python (pypdf 6.19) and the bundle
  (pdf.js) both took `unpaywall_pdf` for both, wrote the same source texts (same SHA-256 names),
  and the whole review compared with 0 differences. Real journal PDFs can still differ (agent-b's
  comparison: 95–99 % of words agree; spacing around line-end hyphens and ligatures).
- agent-c's modules committed; full suite: 573 tests, 571 pass, 2 skipped (Windows only), 0 fail;
  typecheck and lint clean.
