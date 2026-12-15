# Installation and release

## Supported routes

| User | Entry point | Settings | Package source |
| --- | --- | --- | --- |
| ChatGPT desktop | The med-lit plugin from the `junhewk/med-lit-mcp` marketplace | Private browser form opened from chat | npm, the release the plugin pins |
| Codex | The plugin, or `npx -y med-lit-mcp connect codex` | Private browser form opened from chat after connection | npm, the release the plugin or registration pins |
| Claude Code | The plugin (`/plugin install med-lit@med-lit`), or `npx -y med-lit-mcp connect claude-code` | Private browser form opened from chat after connection | npm, the release the plugin or registration pins |
| Hermes | `npx -y med-lit-mcp@0.5.5 connect hermes`, `setup --client hermes`, or scripts with `--client hermes` / `-Client hermes` | Run `/reload mcp` in an open chat, then say “Set up med-lit” to open the private browser form | npm, the release the registration pins |
| pi on macOS or Linux | `scripts/install.sh --client pi` (or `npx -y med-lit-mcp setup --client pi`) | Terminal prompts | npm, the release the registration pins |
| pi on Windows | `scripts\install-windows.ps1 -Client pi` (or `npx -y med-lit-mcp setup --client pi`) | Terminal prompts | npm, the release the registration pins |
| ChatGPT desktop without the plugin | The install scripts with `--chatgpt` / `-ChatGPT` | Local browser form | npm release matching the form |
| Claude Desktop | `med-lit-<version>.mcpb` | Claude extension form | The extension carries the server |

For either ChatGPT route, start a new desktop chat with local computer access. If your app still
shows a separate **Work** tab, start there. Cloud-only chats cannot run the local stdio server.
See the [user installation steps](setup.md).

Every route needs Node.js 22.13 or later (`node:sqlite` without a flag), except Claude Desktop, which
runs the extension with its own Node.js. Until 0.4.0 med-lit was a Python package started with
`uvx med-lit-mcp`; [Upgrading from 0.4.0](setup.md#upgrading-from-040-and-earlier) lists what each
client needs once. Until 0.2.0, ChatGPT desktop users had a signed macOS `.dmg` and a Windows
`Install med-lit.bat`; their test records stay in [validation](validation.md).

## Plugins

The repository is a plugin marketplace for both plugin systems:

- **Codex and ChatGPT desktop:** `.agents/plugins/marketplace.json` lists `plugins/med-lit`, whose
  `.codex-plugin/plugin.json` describes the plugin (with the suggested first prompt) and
  `.codex-plugin/mcp.json` starts `npx -y med-lit-mcp@<version> mcp` with a 180-second startup timeout
  and a 600-second tool timeout. Its `cwd` of `.` resolves to the installed plugin folder. This
  keeps npm from using the open project's package or registry settings to start the server.
  Its `env_vars` list forwards only `MED_LIT_CONFIG_DIR` when set in the app server's environment.
  When it is unset, med-lit uses its [default settings folder](configuration.md#email-folders-and-keys).
  The server reads email and keys from private local files.
- **Claude Code:** `.claude-plugin/marketplace.json` lists the same folder, whose
  `.claude-plugin/plugin.json` starts the same command.

The plugins carry no settings. The researcher says “Set up med-lit” and enters email and keys in the
private browser form. A `med-lit` server registered in the client's own configuration (Codex's
`config.toml`) takes the place of the plugin's server of the same name, which is why upgrading users
remove 0.4.0's entry.

## connect and remove

`med-lit-mcp connect <agent>` registers med-lit with `hermes`, `claude-code`, `codex` or `pi` the way
`setup --client` does, but replaces an earlier med-lit registration without asking; `remove <agent>`
takes it out. Hermes and Claude Code are registered through their own CLIs (`hermes mcp add`,
`claude mcp add --scope user`); Codex and pi by editing only the `med-lit` entry of their
configuration files, so neither CLI is needed. Neither command touches saved settings, keys, reviews
or bots.

For Hermes, med-lit checks `hermes mcp add --help` first. If the command supports
`--connect-timeout`, med-lit passes `--connect-timeout 180` during registration. On Hermes v1.0.4
it runs `hermes config set mcp_servers.med-lit.connect_timeout 180` immediately after Hermes saves
the entry. Bot registration uses `hermes -p medlitbot` for all three commands. See the
[setup guide](setup.md#hermes-claude-code-or-codex) for initial discovery and troubleshooting.

The registered command is `npx -y med-lit-mcp@<version> mcp`, written as absolute paths: the Node.js
executable and npm's npx script beside it, with Node's folder put first on the server's `PATH`.
Desktop apps started from the Dock or Start menu often get a `PATH` without Node's folder, and npm's
launchers start with `#!/usr/bin/env node`. When `npx` is not on `PATH`, the Node.js Hermes Desktop
ships under `~/.hermes/tools` is used. With `--dev CHECKOUT`, the command is
`node CHECKOUT/server/med-lit-mcp.mjs mcp`.

## The install scripts

`scripts/install.sh` (macOS and Linux) and `scripts/install-windows.ps1` (Windows) do the same steps,
and the same command installs and updates:

1. **Check Node.js.** If Node.js 22.13 or later with npx is missing, the script says where to get it
   and stops.
2. **Pick the server.** It runs the release it names (`npx -y med-lit-mcp@<version>`), which also
   makes it what clients start. With `--dev CHECKOUT` / `-Dev`, it runs a built checkout instead
   (`node CHECKOUT/server/med-lit-mcp.mjs`).
3. **Run setup.** An explicit `--client hermes`, `--client claude-code` or `--client codex` registers
   before configuration; the user then asks that agent to open the private form. Otherwise `med-lit-mcp setup` saves the email, reviews folder and optional keys and registers
   the server with the clients found, or with the ones named by `--client` / `-Client`. With
   `--chatgpt` / `-ChatGPT` it opens the browser form instead (`setup --ui --client chatgpt`). Other
   options pass through: `--email`, `--projects-dir`, `--yes`, `--no-register`, `--terminal`.
4. **Check.** It runs `med-lit-mcp --check` and prints the saved configuration as the server reads it.

Details:

- **No checkout needed.** The scripts do not depend on a checkout: a downloaded single file works.
- **Piped scripts.** `install.sh` is written for the bash 3.2 that macOS ships. When the script
  itself arrives through a pipe, setup reads its prompts from the terminal.
- **Windows PowerShell.** `install-windows.ps1` runs in Windows PowerShell 5.1 and PowerShell 7, and
  calls `npx.cmd`.

## Shared implementation

- **`cli_setup.ts`** owns command parsing, registration before private setup for Hermes, Claude Code
  and Codex, and the terminal prompts. `setup --ui` supports each of these clients and ChatGPT.
  The three chat clients register before opening the form; the ChatGPT desktop installer registers
  and verifies the connection after the form is saved. **`connect.ts`** reuses its registration.
- **`onboarding.ts`** opens the local form from an MCP tool without returning its private URL, and
  reports only configuration status. It refreshes file-backed settings in the running MCP process.
- **`platforms.ts`** uses Windows PowerShell to set access to the private settings folder and files
  using the current user's security identifier. It passes paths as Unicode environment values and
  reads no localized account names. If Windows cannot set private permissions, the save stops.
- **`bot_management.ts`** exposes preview/approval-based bot creation and changes using the existing
  Hermes profile/cron adapter. Scheduled bot scopes cannot invoke management operations.
- **`setup_ui.ts`** serves the browser form on loopback and opens the browser asynchronously. In a
  connected agent chat it saves settings and returns the researcher to that conversation; the open
  MCP connection refreshes the saved values. The ChatGPT desktop installer also registers the
  connection and verifies MCP initialization, tool listing and the workflow guide before showing
  Ready. That installer's registered command runs the npm release matching the form. After an
  update the registration differs, so the form asks before replacing it.
- **`clients.ts`** writes the native med-lit entry:
  - **Codex:** `$CODEX_HOME/config.toml` or `~/.codex/config.toml`, keeping unrelated TOML and
    comments. It uses absolute launcher paths, a 180-second startup timeout and a 600-second tool
    timeout.
  - **pi:** `mcp.json` (see [med-lit in pi](pi.md)).

  Changing an existing connection requires a replacement choice (`connect` makes it).
- **Keys and settings.** The CLI and the browser form share the existing configuration and key
  storage. Credentials sit in private files; client configuration holds the launch command, connected
  client name and optional routing environment. Routing preserves isolated med-lit stores and the
  browser launch environment; contact email and database keys are never copied into registration.
  Reviews remain local. Blank key fields keep saved keys; removing one is explicit.
- **`platforms.ts`** holds Windows/Unix file protection and process handling. Review locks are held
  as exclusive SQLite transactions on the lock file on all three systems; 0.4.0 held `flock` on the
  same file, so the two versions do not see each other's locks.

The form checks Host, Origin and an unpredictable session token, and expires after 15 minutes of
inactivity. Closing it before Save changes no settings. After a connection failure, the user can
retry without re-entering saved settings.

## Build

```bash
pnpm install
pnpm build                       # server/med-lit-mcp.mjs, one file, with THIRD_PARTY_LICENSES.md
pnpm build:mcpb dist-extension   # the Claude Desktop extension, validated and packed with the mcpb CLI
```

The npm package holds `server/` (the bundle, the setup form and viewer pages, pdf.js's fonts and
character maps), the pi extension, `README.md`, `LICENSE` and `NOTICE`. `npm pack` builds first.

## Release

1. **Set the version** everywhere it is pinned: `pnpm version:set X.Y.Z` (package.json, src/version.ts,
   both plugin manifests and their npx pins, the docs' commands); `test/release.test.ts` checks them.
   The search engine's comparisons with Python pass the version to Python, so record them once for the
   new version: `MED_LIT_ORACLE_PYTHON=.venv/bin/python pnpm test`, with 0.4.0 in `.venv` on the
   reference Python (3.12.3; see [Comparing with Python](development.md#comparing-with-python)).
2. **Test.** Review and test the versioned source; see the [release gates](validation.md#release-gates).
3. **Write the README's "What's new in X.Y.Z" section.** It becomes the GitHub release's notes; the
   release workflow stops before publishing without it (`scripts/release-notes.mts`).
4. **Push the tag `vX.Y.Z`.** The release workflow then:
   1. checks that the tag matches the version and that the README has its notes;
   2. type-checks and runs the test suite;
   3. publishes the npm package with npm trusted publishing (no stored token; provenance attached);
   4. builds the Claude Desktop extension and attaches it to a new GitHub release, "med-lit-mcp X.Y.Z".

CI runs the tests, the build, `npm pack` with `npx` from another folder and both install scripts on
Linux, macOS and Windows with Node 22.13, 22 and 24.

npm offers the trusted-publisher setting only for a package that exists, so the first npm version is
published by hand (`npm publish --access public` from a clean, built checkout); then add this
repository's `release.yml` as the package's trusted publisher on npmjs.com. The Python package on PyPI
stays at 0.4.0.

## Development

```bash
pnpm install && pnpm build
node server/med-lit-mcp.mjs connect codex --dev .     # register this checkout's build
scripts/install.sh --dev . --chatgpt                  # the browser form, from this checkout
pnpm test
```
