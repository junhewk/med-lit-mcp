# Installation and release

## Supported routes

| User | Entry point | Settings | Package source |
| --- | --- | --- | --- |
| ChatGPT desktop | Marketplace plugin for `@evidence-review` and the [local service it installs](setup.md#codex-and-chatgpt-desktop-the-plugin) | Private browser form | Installed server copy |
| Codex | Plugin or `connect codex` | Private browser form | Plugin stdio or shared local service |
| Claude Code | The plugin (`/plugin install evidence-review@med-lit`), or `npx -y evidence-review connect claude-code` | Private browser form opened from chat after connection | npm, the release the plugin or registration pins |
| Hermes | `npx -y evidence-review@0.6.0 connect hermes`, `setup --client hermes`, or scripts with `--client hermes` / `-Client hermes` | Run `/reload mcp` in an open chat, then say “Set up Evidence Review” to open the private browser form | npm, the release the registration pins |
| pi on macOS or Linux | `scripts/install.sh --client pi` (or `npx -y evidence-review setup --client pi`) | Terminal prompts | npm, the release the registration pins |
| pi on Windows | `scripts\install-windows.ps1 -Client pi` (or `npx -y evidence-review setup --client pi`) | Terminal prompts | npm, the release the registration pins |
| ChatGPT desktop without the plugin | The install scripts with `--chatgpt` / `-ChatGPT` | Local browser form | npm release matching the form |
| Claude Desktop | `evidence-review-<version>.mcpb` | Claude extension form | The extension carries the server |

For Work, keep ChatGPT desktop running and this computer connected. Start an ordinary new Work chat.
See [setup](setup.md) and [troubleshooting](setup.md#restore-the-evidence-review-plugin-connection).

Every route needs Node.js 22.13 or later (`node:sqlite` without a flag), except Claude Desktop, which
runs the extension with its own Node.js. Until 0.4.0 Evidence Review was a Python package started with
`uvx med-lit-mcp`; [Upgrading from 0.4.0](setup.md#upgrading-from-040-and-earlier) lists what each
client needs once. Until 0.2.0, ChatGPT desktop users had a signed macOS `.dmg` and a Windows
`Install med-lit.bat`; their test records stay in [validation](validation.md).

## Plugins

The repository is a plugin marketplace for both plugin systems:

- **Codex and ChatGPT desktop:** `.agents/plugins/marketplace.json` lists `plugins/evidence-review`, whose
  `.codex-plugin/plugin.json` declares [`requires_local_executor`](https://developers.openai.com/plugins/deploy/desktop-only) and points to the Codex-only skill in
  `.codex-plugin/skills/`. For [marketplace installs](validation.md#chatgpt-desktop-run-location), the tested app server did not surface the flag.
  `.codex-plugin/mcp.json` starts the committed copy in `plugins/evidence-review/server` with `node`, so it needs
  no npm download. The startup timeout is 180 seconds and the tool timeout 600 seconds. Its `cwd` of `.`
  resolves to the installed plugin folder. Its `env_vars` list forwards the settings folders and the
  variables that show whether a desktop session or an unattended one started the server.
  When `MED_LIT_CONFIG_DIR` is unset, Evidence Review uses its [default settings folder](configuration.md#email-folders-and-keys).
  We tested pointing the marketplace at a separate git tag instead. The app then shows no description
  before installation, so the server stays in this repository.
  The server reads email and keys from private local files.
- **Claude Code:** `.claude-plugin/marketplace.json` lists the same folder, whose
  `.claude-plugin/plugin.json` starts `npx -y evidence-review@<version> mcp`.

The plugins carry no settings. The researcher says “Set up Evidence Review” and enters email and keys in the
private browser form. A `med-lit` server registered in the client's own configuration (Codex's
`config.toml`) takes the place of the plugin's server of the same name, so local sessions see one set of tools.

### ChatGPT Work service

The plugin in ChatGPT desktop, `connect codex` and the installers copy the server into the private Evidence Review settings folder.
A macOS LaunchAgent, Linux systemd user unit or Windows per-user scheduled task starts it at login
and restarts it on failure. If Windows denies the sign-in trigger, the service starts with ChatGPT desktop.
The service launches the absolute Node.js executable with the pinned
bundle and `serve`. No npm download is needed at login. If the recorded Node.js executable disappears, select Node.js 22.13 or later and run
`npx -y evidence-review@0.6.0 connect codex`.

The Windows fallback uses the same limited task without a trigger. Setup starts it immediately.
A second Codex entry, `med-lit-start`, runs the installed bundle during discovery and exposes
no tools. It checks the enable file and running process before asking Task Scheduler to start
the matching stopped task. Removing the service removes both managed entries and the task.
No registry or Startup folder changes are needed.

The service accepts Streamable HTTP at `http://127.0.0.1:<port>/mcp`. A new installation binds the
first free of 17853, 18853, 19853 and 27853 and records the port in `work-service.json`; an existing
installation keeps its port (older ones used 47853). It rejects browser origins and
unexpected hosts. Each session gets its own compact tool state. The random bearer token lives in
`http.token` and the Authorization header in Codex's private `config.toml`. Keep both files private.
Setup refuses an unmanaged or changed entry. See the [paths for each OS and steps for older entries](setup.md#replace-an-older-codex-registration).
`npx -y evidence-review@0.6.0 remove codex` stops the service and removes its
registration and token, and it writes the opt-out marker so the installed plugin does not start the
service again until you connect or turn on explicitly. It keeps the plugin, review files and database credentials.

### First use from the app

With the build dependencies and Python 3 installed, `pnpm build:codex-plugin` builds the server, copies it
to `plugins/evidence-review/server` and packs the same plugin as a local test marketplace in
`dist/evidence-review-work.zip` with Korean instructions. Node.js 22.13 or later must be on the app's PATH.

Only the bundled plugin starts the installation. The helper checks the
desktop process chain because Codex sends the same MCP client name for different front ends.
It skips unattended sessions, existing installations and conflicting configurations.
Installation needs no question: the first launch under ChatGPT desktop installs the service at once.
A confirmed turn-off is durable: it writes an opt-out marker (`work-opt-out`), so the still
installed plugin does not install again until an explicit turn_on or `connect codex`. The old
`declined` marker in `work-prompted` counts as an opt-out too; older `asked` markers are ignored.
You can [request setup again](setup.md#codex-and-chatgpt-desktop-the-plugin) in a local chat.

An installed service updates itself when a newer plugin version discovers it: the next app launch
replaces the server copy under `work-server` with the newer bundle, keeps the port, token and Codex
block and shows one “updated to version X” notice (`updated` in the log). The check reads the
version folder only and never PowerShell; an equal or older version, an opt-out, a conflicting
configuration and a running review search (`search-running` in the log) all leave the installation
untouched and a later launch retries. A failed update rolls back to the previous copy and shows the
usual failure notice.

The helper saves the ChatGPT process ID and start time privately in `work-prompt-launch`
before installing, so repeated discovery in one launch cannot install twice.
The private settings folder also contains `work-setup.log`, with up to 50 fixed status codes,
and `work-setup-failed`, the last failure code: the failure notice is shown again only when the
code changes or after an explicit turn_on, and success clears it.
If nothing appears, send just the log file. The launch identifier stays on this computer.

On Windows, the plugin answers `initialize` immediately. One discovery keeps `tools/list`
pending for the installation, up to 150 seconds. The success notice lasts 20 seconds and
errors last 18 seconds. A second discovery can list tools while setup runs.
macOS and Linux keep the detached helper. If setup stops before the Codex entry is saved,
the next launch repairs it without asking.
The [Windows checks](validation.md#windows-work-service-and-dialog) describe the task and how to test it.

The helper uses the same registration as `connect codex`. Work still opens the private form on request.
Removal sends the tool reply before requesting native confirmation. A request alone does
not establish that setup or removal succeeded.

The plugin has a second entry, `evidence-review-update`, with no tools. Codex does not start the plugin's own
`med-lit` server once the service is registered under that name, so this entry checks for updates.

### Compact MCP for Codex and ChatGPT

`evidence-review mcp --compact` or `MED_LIT_COMPACT=1` groups the same actions under
`med_lit_read`, `med_lit_run` and `med_lit_bot`. Other clients keep the full interface by default.
Set `args.help=true` for an action's arguments, `rules=true` to repeat instructions or `next=false` to skip
the next batch. Use `abstracts=true` for abstracts alongside wiki evidence in a full report.
When a guide says `record_report(run_id=...)`, use the tool that lists `record_report` and pass
`{action:"record_report", args:{run_id:...}}`. For wiki delegates, filter by `tools` and pass along
the allowed `actions` and the full `contract`. If a batch stops, check `saved_indices` before retrying.
If a write returns `next_action`, call it separately without repeating the write.
The server budgets 39,000 bytes per result. For smaller clients, set `MED_LIT_RESPONSE_BYTES` lower.

## connect and remove

Use `connect codex` for the shared service. Hermes and Claude Code use their CLIs and pi uses its
configuration file. For those three clients `connect` replaces a previous registration and `remove`
takes it out. None of these commands changes saved settings, keys, reviews or bots.

For Hermes, Evidence Review checks `hermes mcp add --help` first. If the command supports
`--connect-timeout`, Evidence Review passes `--connect-timeout 180` during registration. On Hermes v1.0.4
it runs `hermes config set mcp_servers.evidence-review.connect_timeout 180` immediately after Hermes saves
the entry. Bot registration uses `hermes -p medlitbot` for all three commands. See the
[setup guide](setup.md#hermes-claude-code-or-codex) for initial discovery and troubleshooting.

For stdio registrations the command is `npx -y evidence-review@<version> mcp`, written as absolute paths: the Node.js
executable and npm's npx script beside it, with Node's folder put first on the server's `PATH`.
Desktop apps started from the Dock or Start menu often get a `PATH` without Node's folder, and npm's
launchers start with `#!/usr/bin/env node`. When `npx` is not on `PATH`, the Node.js Hermes Desktop
ships under `~/.hermes/tools` is used. With `--dev CHECKOUT`, the command is
`node CHECKOUT/server/evidence-review.mjs mcp`.

## The install scripts

`scripts/install.sh` (macOS and Linux) and `scripts/install-windows.ps1` (Windows) do the same steps,
and the same command installs and updates:

1. **Check Node.js.** If Node.js 22.13 or later with npx is missing, the script says where to get it
   and stops.
2. **Pick the server.** It runs the release it names (`npx -y evidence-review@<version>`), which also
   makes it what clients start. With `--dev CHECKOUT` / `-Dev`, it runs a built checkout instead
   (`node CHECKOUT/server/evidence-review.mjs`).
3. **Run setup.** The scripts pass `--local-http` for Codex. An explicit `--client hermes`, `--client claude-code` or `--client codex` registers
   before configuration; the user then asks that agent to open the private form. Otherwise `evidence-review setup` saves the email, reviews folder and optional keys and registers
   the server with the clients found, or with the ones named by `--client` / `-Client`. With
   `--chatgpt` / `-ChatGPT` it opens the browser form instead (`setup --local-http --ui --client chatgpt` for the Work service). Other
   options pass through: `--email`, `--projects-dir`, `--yes`, `--no-register`, `--terminal`.
4. **Check.** It runs `evidence-review --check` and prints the saved configuration as the server reads it.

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
  and verifies the service when the user selects Save and connect. **`connect.ts`** reuses its registration.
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
  connection and verifies HTTP initialization and tool listing before showing Ready.
- **`local_registration.ts`** manages the Codex configuration block atomically. **`local_service.ts`**
  manages the login service. **`clients.ts`** retains stdio registration for the plain setup CLI and pi.
- **Keys and settings.** The CLI and the browser form share the existing configuration and key
  storage. Credentials sit in private files; client configuration holds connection details, including the local HTTP token for Work. Routing preserves isolated Evidence Review stores and the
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
pnpm build                       # server/evidence-review.mjs, one file, with THIRD_PARTY_LICENSES.md
pnpm build:mcpb dist-extension   # the Claude Desktop extension, validated and packed with the mcpb CLI
```

The npm package holds `server/` (the bundle, the setup form and viewer pages, pdf.js's fonts and
character maps), the pi extension, `README.md`, `LICENSE` and `NOTICE`. `npm pack` builds first.

## Release

1. **Set the version** everywhere it is pinned: `pnpm version:set X.Y.Z` (package.json, src/version.ts,
   both plugin manifests, the Claude Code plugin's npx pin, the docs' commands). Then run
   `pnpm build:codex-plugin` and commit `plugins/evidence-review/server`. `test/release.test.ts` checks them.
   The search engine's comparisons with Python pass the version to Python, so record them once for the
   new version: `MED_LIT_ORACLE_PYTHON=.venv/bin/python pnpm test`, with 0.4.0 in `.venv` on the
   reference Python (3.12.3; see [Comparing with Python](development.md#comparing-with-python)).
2. **Test.** Review and test the versioned source; see the [release gates](validation.md#release-gates).
3. **Write the README's "What's new in X.Y.Z" section.** It becomes the GitHub release's notes; the
   release workflow stops before publishing without it (`scripts/release-notes.mts`).
4. **Push the tag `vX.Y.Z`.** The release workflow then:
   1. checks that the tag matches the version and that the README has its notes;
   2. type-checks, runs the test suite and checks that the Codex plugin carries the same build;
   3. publishes `evidence-review` and the deprecated `med-lit-mcp` shim to npm with trusted publishing (no stored token; provenance attached), the shim after the package it depends on;
   4. builds the Claude Desktop extension and attaches it to a new GitHub release, "evidence-review X.Y.Z".

CI runs the tests, the build, `npm pack` with `npx` from another folder and both install scripts on
Linux, macOS and Windows with Node 22.13, 22 and 24.

npm offers the trusted-publisher setting only for a package that exists, so the first npm version is
published by hand (`npm publish --access public` from a clean, built checkout); then add this
repository's `release.yml` as the package's trusted publisher on npmjs.com. The Python package on PyPI
stays at 0.4.0.

## Development

```bash
pnpm install && pnpm build
node server/evidence-review.mjs connect codex --dev .     # register this checkout's build
scripts/install.sh --dev . --chatgpt                  # the browser form, from this checkout
pnpm test
```
