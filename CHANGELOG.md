# Changelog

## 0.6.1 - 2026-12-23

- `setup bot --edit` no longer resets a bot's report destination to Bot Chat. Since 0.1.9 it passed `--deliver bot-chat` to `hermes cron edit` on every run, together with the routine's instructions and name, so a routine moved to Telegram or another target went back to Bot Chat each time, including when the user only chose **7. done**. It now updates the instructions and name only. New bots still report to Bot Chat.

## 0.6.0 - 2026-12-22

- Renamed to Evidence Review. The npm package is now `evidence-review`, with the `evidence-review` and `evidence-review-viewer` commands; `med-lit-mcp` stays on npm as a deprecated shim that forwards to it, so existing `npx med-lit-mcp …` commands keep working.
- The ChatGPT desktop plugin is Evidence Review (`@evidence-review`); the legacy `med-lit` plugin remains listed, hidden from new installs, so 0.5.x installs update in place. The Codex/ChatGPT Work server key stays `med-lit` and the Claude Desktop extension keeps its internal name `med-lit`.
- Data and tools are unchanged: settings, keys and reviews stay in `~/.config/med-lit-mcp`, `~/.local/share/med-lit-mcp`, `~/med-lit`, `.med-lit/` and `med-lit.settings.json`, and the tools keep their names (`med_lit_read`, `med_lit_run`, `med_lit_bot`, `med_lit_settings`).
- New `EVIDENCE_REVIEW_*` environment names (for example `EVIDENCE_REVIEW_CONFIG_DIR`) are accepted and normalized to the existing `MED_LIT_*` settings at startup.
- Hermes, Claude Code and pi registrations move from the old `med-lit` key to `evidence-review` when they re-register; the old entry is removed only after the new one is saved, and interactive setup asks before replacing a legacy entry.
- `evidence-review-viewer` no longer passes `viewer` to the server twice.

## 0.5.7 - 2026-12-22

- The Codex plugin carries the server in `plugins/med-lit/server` and starts it with `node` instead of `npx`, so the marketplace plugin can set up the service without an npm download.
- The installed background service updates itself when a newer plugin version discovers it: the next app launch replaces the server copy under `work-server`, keeps the port, token and Codex block and shows one “updated to version X” notice (`updated` in the log). The check reads files only; an equal or older version, an opt-out, a conflicting configuration and a running review search (`search-running` in the log) leave the installation untouched and a later launch retries. A failed update rolls back to the previous copy and shows the usual failure notice.
- The plugin installs the background service at the first launch under ChatGPT desktop, without a question. Only turning it off opens a dialog.
- Turning off is durable: it writes an opt-out marker (`work-opt-out`) before removing the service, and the old `declined` marker counts too, so the plugin does not install again until an explicit turn_on or `connect codex`. `connect codex` clears the opt-out.
- A failed setup shows one notice per failure code, retries once per launch and clears the memory on success. The plugin description now says what installing does and how to turn it off.
- The background service binds a free local port at install time — 17853, 18853, 19853 or 27853, in order — and records it in `work-service.json`, so reserved port blocks no longer block setup. Existing installations keep their port; older test builds used the fixed 47853.
- Added an optional compact MCP interface for Codex and ChatGPT. It groups actions under three tools, returns one JSON text block and batches work while keeping evidence and researcher checkpoints.
- Added a local HTTP service for ChatGPT Work and Codex. Set it up once and keep ChatGPT desktop connected. The plugin checks settings first and keeps its stdio fallback for local sessions. The tested marketplace app server did not surface `requires_local_executor`.

## 0.5.6 - 2026-12-18

- Updated three dependencies with published security advisories:
  - pypdf 6.19.0 → 6.21.4 fixes 18 advisories (10 high, 7 medium, 1 low) in the Python server. `pyproject.toml` now requires pypdf 6.21.4 or later.
  - certifi 2026.7.22 → 2026.11.20 fixes GHSA-6q48-6c7w-9gw2 (critical).
  - fast-xml-parser 5.11.2 → 5.12.1 fixes GHSA-7cfw-w2rf-f3jc and GHSA-474x-hrwr-fgx4. The npm server and the Claude Desktop extension bundle it.

## 0.5.5 - 2026-12-15

- Fixed Hermes v1.0.4 registration for `connect hermes`, `setup --client hermes`, `setup bot` and `create_bot`. med-lit checks the selected profile's `mcp add --help` and uses the supported method to set a 180-second connection timeout.
- Registration now reports when Hermes saves a disabled MCP entry or fails to save the timeout. Either error stops bot setup before it creates a scheduled job.
- Opening a scheduled project with `setup bot --edit` now updates the med-lit version pinned in the shared `medlitbot` profile. See [Updating](docs/setup.md#updating).
- Updated the [Hermes Desktop instructions](docs/bots.md#bots-in-hermes-desktop) for **Chats → Agents** and **Routines**, with the **Bots** path for the older layout.

See the [README](README.md#whats-new-in-054) for earlier releases.
