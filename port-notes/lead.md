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
