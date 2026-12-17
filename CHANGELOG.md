# Changelog

## Unreleased

- Updated three dependencies with published security advisories:
  - pypdf 6.19.0 → 6.21.4 fixes 18 advisories (10 high, 7 medium, 1 low) in the Python server. `pyproject.toml` now requires pypdf 6.21.4 or later.
  - certifi 2026.7.22 → 2026.11.20 fixes GHSA-6q48-6c7w-9gw2 (critical).
  - fast-xml-parser 5.11.2 → 5.12.1 fixes GHSA-7cfw-w2rf-f3jc and GHSA-474x-hrwr-fgx4. The npm server bundles it, so the fix reaches users with the next npm release.

## 0.5.5 - 2026-12-15

- Fixed Hermes v1.0.4 registration for `connect hermes`, `setup --client hermes`, `setup bot` and `create_bot`. med-lit checks the selected profile's `mcp add --help` and uses the supported method to set a 180-second connection timeout.
- Registration now reports when Hermes saves a disabled MCP entry or fails to save the timeout. Either error stops bot setup before it creates a scheduled job.
- Opening a scheduled project with `setup bot --edit` now updates the med-lit version pinned in the shared `medlitbot` profile. See [Updating](docs/setup.md#updating).
- Updated the [Hermes Desktop instructions](docs/bots.md#bots-in-hermes-desktop) for **Chats → Agents** and **Routines**, with the **Bots** path for the older layout.

See the [README](README.md#whats-new-in-054) for earlier releases.
