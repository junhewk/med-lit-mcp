# Changelog

## 0.5.5 - 2026-12-15

- Fixed Hermes v1.0.4 registration for `connect hermes`, `setup --client hermes`, `setup bot` and `create_bot`. med-lit checks the selected profile's `mcp add --help` and uses the supported method to set a 180-second connection timeout.
- Registration now reports when Hermes saves a disabled MCP entry or fails to save the timeout. Either error stops bot setup before it creates a scheduled job.
- Opening a scheduled project with `setup bot --edit` now updates the med-lit version pinned in the shared `medlitbot` profile. See [Updating](docs/setup.md#updating).
- Updated the [Hermes Desktop instructions](docs/bots.md#bots-in-hermes-desktop) for **Chats → Agents** and **Routines**, with the **Bots** path for the older layout.

See the [README](README.md#whats-new-in-054) for earlier releases.
