# agent-c: setup, clients, onboarding, bots, viewer

## Done

All test files pass with `node --import tsx --test test/<name>.test.ts`. `pnpm typecheck` shows no
errors in these files; the only errors left are in test/matching.test.ts, which is not mine.

| Test file | Result | Contents |
|---|---|---|
| test/clients.test.ts | 193 pass | All 12 Python tests; 177 tomlkit cases; 4 registration tests |
| test/setup.test.ts | 35 pass | All 16 Python tests; 18 argparse error texts; 1 help test |
| test/setup_ui.test.ts | 17 pass | All 17 Python tests; real MCP handshake gives 42 tools |
| test/onboarding.test.ts | 6 pass | All 6 Python tests |
| test/web.test.ts | 3 pass | The Python test; 2 port tests |
| test/platforms.test.ts | 2 pass, 1 skip | The Windows DACL test skips off Windows, as in Python |
| test/bot.test.ts | 18 pass | All 18 Python tests |
| test/bot_management.test.ts | 11 pass | All 11 Python tests |

The 12 clients tests are 8 ClientTests and 4 PiRegistrationTests. The 177 tomlkit cases come
from test/fixtures/tomlkit-codex.json. The 18 argparse texts are errors captured from Python
0.4.0. Every Python test keeps its Python name.

test/connect.test.ts (6) and test/server.test.ts (8) also pass with these modules.

### Modules

- **src/onboarding.ts**
  - Exports: `currentForm`, `requireInteractive`, `status`, `closeForm`, `openForm` (async) and
    `defaults(mode, changes)`.
  - `hooks.openBrowser` races setup_ui's opener against 30 s.
  - The form server runs in-process and is unref'd. It closes itself once it is finished or
    idle.
- **src/setup_ui.ts**, plus **src/setup/index.html** (byte-identical; checked with cmp).
  - The page is read at run time through `new URL("./setup/index.html", import.meta.url)`.
  - Unchanged from Python: Host, Origin and token checks; the 15-minute idle expiry; a token of 32
    random bytes; no address or token in any MCP result.
  - `checkConnection(command)` is a small stdio MCP client. It sends initialize with mcp 1.30's
    clientInfo and protocolVersion 2025-11-25, then notifications/initialized, tools/list, and
    tools/call `guide {topic: "workflow"}`.
    - The child gets mcp's default environment whitelist.
    - Limit: 180 s. After it closes the child's stdin, it waits 2 s before killing the child.
  - `hooks`: `checkConnection`, `chooseFolder`, `testKey`, `temporaryFile`, `createServer`,
    `uiCommand`, `openBrowser`.
- **src/clients.ts**
  - Edits Codex `config.toml` through src/compat/tomlkit.ts (new). Only
    `[mcp_servers.med-lit]` and its sub-tables change, in tomlkit 0.15.1's format; every other
    byte is kept. smol-toml parses and validates. Parse-error messages are unchanged.
  - Writes the pi `mcp.json`.
  - Exports `serverEnvironment` and `launchPath`.
- **src/cli_setup.ts**
  - `main(argv): Promise<number>` handles `setup`, `keys` and `setup bot`.
  - Hidden TTY input replaces getpass.
  - argparse texts come from src/compat/argparse.ts (new), which implements:
    - long-option prefixes and `--opt=value`;
    - optional positionals matched one run at a time, as Python 3.12 does;
    - errors and help as argparse prints them.
  - `hooks`: `which`, `findHermes`, `registerClient`, `testKey`, `uiMain`, `runCommand`, `input`,
    `getpass`.
- **src/cli_bot.ts**
  - Implements `setup bot` and `--edit`, the Hermes profile `medlitbot`, cron jobs, and the
    Desktop Bot Mode metadata in profile.yaml.
  - `hooks`: `findHermes`, `hermes`, `ensureProfile`, `findJob`, `createJob`, `jobCommand`.
- **src/bot.ts**
  - `botStart`, `botNext` and `botFinish` are async. `botBrief` is sync, and an await on it works.
  - Exports for other modules: `latestUpdate`, `synthesisAllowance`, `runAlive`, `readState`,
    `createBot`, `setQuestion`, `setCriteria`, `setStatus`, `setHermes`, `cronPrompt`.
  - `hooks.processAlive`.
- **src/bot_management.ts**
  - `sources()`, `create(name, fromRun, schedule, changes, confirmed)` and
    `manage(project, action, schedule, changes, question, sources, include, exclude, confirmed)`
    are all async.
  - Also exports `validateSchedule`, `launcher` and `timezoneName`.
- **src/web.ts** (`med-lit-viewer`, `main(argv)`), plus **src/viewer/index.html**
  (byte-identical).
  - `Handler(directory).listener` is a node:http request listener.
- **Test support** (new): test/capture.ts, plus test/fixtures/tomlkit-codex.json and its generator.
  - test/capture.ts captures what a command prints. It passes the runner's binary report chunks
    through; otherwise a test that prints while another test finishes swallows that test's result
    under `node --test`.
  - Fixture generator: tomlkit 0.15.1, script in this session's scratchpad, `tomlcorpus.py`. Ask
    me if you want it in the repo.

## Differences (with reasons)

### Client registration

- **Unsupported TOML shapes are refused.** tomlkit edits these; the port leaves the file unchanged
  and raises ClientConfigurationError "The client MCP configuration is invalid; the file was not
  changed." The shapes are:
  - an inline `mcp_servers = {…}`;
  - med-lit as an inline table or as dotted keys;
  - med-lit's tables split across the file;
  - on remove, a scalar `mcp_servers` or a scalar `med-lit`.

  Reason: reproducing tomlkit's output for these needs its whole container model. Codex writes
  none of these shapes. Each one is a case in the corpus test.
- **unregisterCodex drops the blank line** that addTable put before the table (the lead's change).
  Python had no unregister.
- **Registrations carry PATH.** The env of the Codex, Hermes, Claude Code and bot-profile
  registrations gets `PATH` = the launcher's folder, followed by setup's PATH. This is the
  registration design below.
  - Consequence: Python treats DISPLAY and DBUS_SESSION_BUS_ADDRESS as part of the desired env,
    and PATH now joins them. A later `setup` run from a shell with a different PATH therefore sees
    a Codex registration conflict ("already registered with different settings") and needs
    `--yes`/replace, where Python saw none.
  - pi's entry gets no env, as in Python. pi is itself a Node program, so node is on its PATH.
- **bot_management.launcher** fallback: Python used `[sys.executable, "-m", "med_lit_mcp"]` when
  uvx was missing. The port tries `serverCommand(null)` (npx) first, then `selfCommand("mcp")`.

### Commands and servers

- **argparse:**
  - Help and usage are fixed at 80 columns. Python wraps them to the terminal width.
  - `pyInt` accepts only ASCII digits. Python's int() also reads other Unicode decimal digits.
- **Browser opening:**
  - Console browsers (lynx, w3m, links, www-browser) are not tried.
  - `BROWSER` is split on the path separator. `%s` is substituted, otherwise the URL is appended.
    Each entry is waited for. This is close to webbrowser's behaviour but not identical.
- **Connection check:** when the check fails, the save answer is `connected: false` for any error.
  Python caught `Exception`, so the result is the same, but JavaScript has no BaseException split.
- **HTTP version:** the form and viewer servers answer HTTP/1.1 with `Connection: close`. Python's
  http.server answered HTTP/1.0, which also gives one response per connection.
- **Viewer:** no directory listing. SimpleHTTPRequestHandler lists folders without an
  index.html; the viewer folder always has one.

### Time zone

`timezone` in bot_management results reads the abbreviation from the zone's POSIX rule: the TZif
footer, or `TZ` itself. This gives what Python's `str(datetime.now().astimezone().tzinfo)` gives.
- Checked identical for KST, EST/EDT, CET/CEST, UTC, IST, `-03`, `EST5EDT` and `<+0530>-5:30`.
- When the rule cannot be read, ICU's name is used. On Windows that is ICU's long name ("Korean
  Standard Time"); Windows Python gave "Korea Standard Time".

### Tests that changed because the launcher changed (2.2)

- `test_dev_checkout_runs_through_uv_run` now expects
  `[node, <checkout>/server/med-lit-mcp.mjs, "mcp"]`.
- `test_hermes_desktop_uvx_is_used_when_uv_is_not_on_path` now finds Hermes Desktop's bundled
  Node under `~/.hermes/tools`.
- `test_the_form_registers_the_matching_pypi_release_with_an_absolute_uv` now expects
  `[<abs npx>, "-y", "med-lit-mcp@<VERSION>", "mcp"]`.
- `test_a_source_checkout_needs_uv_on_path`: `--dev` now needs nothing on PATH, so the test
  asserts that it succeeds with the running Node.
- `test_unattended_setup_saves_settings_and_registers_every_client` and the SetupBotTests use a
  fake `npx` where Python used a fake `uvx`.

### Other test changes

- `test_synthesis_tasks_follow_the_allowance`: Python patched `wiki._synthesis_queue` to queue 12
  entities. wiki.ts calls `synthesisQueue` directly, so it cannot be patched. The test records a
  real extraction of 12 entities from one article with `wiki_min_sources: 1`, then makes the same
  assertions (tasks "Up to 5", "Up to 2"; export at 0; 3 tasks by default).
- `test_lock_blocks_other_process_and_releases_after_exception`: the probe takes
  `BEGIN EXCLUSIVE` on the lock file (store.ts's lock) instead of a portalocker lock.
- `test_windows_private_store_has_only_current_user_access` counts icacls entries instead of
  reading a win32security DACL. It skips off Windows and has not been run.
- setup_ui and onboarding tests start the server with `selfCommand("mcp")` instead of
  `python -m med_lit_mcp`.

## Known issues

- Windows has not been run.
  - `.cmd`/`.bat` launchers (npx.cmd, hermes.cmd, claude.cmd) are run as
    `cmd.exe /d /s /c "<line>"`, with cross-spawn's double meta-escaping and
    `windowsVerbatimArguments`. This is untested.
  - The Windows DACL test has not been run.
- The layout of Hermes Desktop's bundled Node is a guess.
  - Searched: `~/.hermes/tools` up to 3 levels deep for `npx` with `node` beside it (newest folder
    by numeric version sort), then `~/.hermes/bin/npx`.
  - Windows looks for `npx.cmd` beside `node.exe`.
  - I had no Hermes Desktop install to check this against.
- The PATH-drift conflict described above.
- The 2.2 exception covers only my modules' texts. Other modules, and tool descriptions, that
  mention `uvx med-lit-mcp …` belong to their owners.

## 2.2 wording changes

`COMMAND` is `npx -y med-lit-mcp` (src/config.ts). Each change carries a
`// 2.2 exception: was "<old>"` comment.

| File | Old | New |
|---|---|---|
| cli_setup.ts `serverCommand` | `uvx was not found. Install uv first: https://docs.astral.sh/uv/getting-started/installation/` | `npx was not found. Install Node.js first: https://nodejs.org/` |
| cli_setup.ts `setup` end | `Manage keys later with: uvx med-lit-mcp keys` | `Manage keys later with: npx -y med-lit-mcp keys` |
| setup_ui.ts `uiCommand` | `uv was not found. Install uv, then run the med-lit install script again.` | `npx was not found. Install Node.js, then run the med-lit install script again.` |
| onboarding.ts `status` / `openForm` (×2) | `uvx med-lit-mcp setup --terminal --no-register` | `npx -y med-lit-mcp setup --terminal --no-register` |
| bot.ts `readState` | ``…; create one with `uvx med-lit-mcp setup bot` `` | ``…; create one with `npx -y med-lit-mcp setup bot` `` |
| bot.ts `botStart` | ``…; resume it with `uvx med-lit-mcp setup bot --edit` `` | ``…; resume it with `npx -y med-lit-mcp setup bot --edit` `` |
| cli_bot.ts `create` | `Change it later with: uvx med-lit-mcp setup bot --edit "<name>"` | `Change it later with: npx -y med-lit-mcp setup bot --edit "<name>"` |

The registered command changed too.

| Case | Python | Port |
|---|---|---|
| Release | `uvx med-lit-mcp` (setup_ui: `uv tool run --python 3.11 --from med-lit-mcp==<v> med-lit-mcp`) | `npx -y med-lit-mcp@<VERSION> mcp`, as below |
| Checkout | `uv run --directory <checkout> med-lit-mcp` | `node <checkout>/server/med-lit-mcp.mjs mcp` |

## Registration design

`cli_setup.serverCommand(dev)` is the one function that builds the command. setup, setup_ui,
connect.ts and the bot profile all use it.

### How the command is built

1. **`--dev <checkout>`:**
   `[process.execPath, <abs checkout>/server/med-lit-mcp.mjs, "mcp"]`. This needs nothing on
   PATH.
2. **Find npx.**
   - npx on PATH, as an absolute path (`which`, with PATHEXT on Windows).
   - Otherwise Hermes Desktop's bundled Node (above).
   - If neither is found: SystemExit "npx was not found. Install Node.js first: https://nodejs.org/".
3. **`npxLauncher(npx)`** turns npx into absolute Node plus npm's script, so no shell script and
   no `#!/usr/bin/env node` is involved in starting npx itself.
   - On Unix, when npx's realpath ends in `.js` (the usual symlink to
     `lib/node_modules/npm/bin/npx-cli.js`): `[<npx's folder>/node, <npx-cli.js>]`. If no
     executable node sits beside npx, `process.execPath` is used instead.
   - On Windows, when `<npx folder>\node_modules\npm\bin\npx-cli.js` exists:
     `[<folder>\node.exe, that script]`.
   - Otherwise (a version manager's shim, for example), `[npx]` itself.
4. **Append** `-y med-lit-mcp@<VERSION> mcp`.

### Without Node on PATH

GUI clients (Claude Desktop, Hermes Desktop, the Codex app) often start servers with a PATH that
lacks Node's folder. Two things make the command work anyway:

- The client starts an absolute node binary on an absolute script.
- The package's own bin, which npx starts, is `#!/usr/bin/env node`, so it needs `node` on PATH.
  `clients.serverEnvironment` therefore adds
  `PATH = <folder of command[0]>` + `<setup's PATH, without that folder>` to the env of the Codex,
  Claude Code and Hermes registrations. `cli_bot.ensureProfile` adds the same PATH to the bot
  profile's `--env`.

`launchPath(command)` returns null when command[0] is not absolute (a bare `npx` shim). The
client's own PATH is then used.

The test "the registered command starts when the client's PATH lacks Node's folder"
(test/clients.test.ts) proves this:
- It builds an nvm-like prefix: `bin/node` linked to the running Node, and `bin/npx` linked to a
  fake `npx-cli.js`. The fake starts a `#!/usr/bin/env node` program, as npm does.
- It sets setup's PATH to an empty folder.
- It runs the registered command with only `{PATH: <registration's PATH>}` and checks that it
  starts.
- It runs the command once more with the empty PATH alone and checks that it fails. This shows
  the PATH entry is what makes it work.

Another test covers Hermes Desktop's bundled Node with nothing on PATH. A third covers the
"npx was not found" message.

## Requests

- **wiki.ts (agent-b), optional:** a `hooks` object through which wiki's own calls go, at least
  `synthesisQueue`. Python's `test_synthesis_tasks_follow_the_allowance` patched
  `wiki._synthesis_queue`. I worked around this with a real 12-entity extraction, so nothing is
  blocked. The `synthesisQueue` export that bot.ts needs already exists.
- No changes are needed in shared foundation files.

## Exported names for connect.ts and the server

- `cli_setup.serverCommand(dev: string | null): string[]` throws SystemExit when npx is missing.
- `cli_setup.hooks.registerClient(name, path, command, console): Promise<string>`, used with
  `new Console(true)`.
- Hermes: `cli_setup.registerHermes(hermes, command, console)` and
  `cli_setup.unregisterHermes(hermes): Promise<boolean>`.
- Claude Code: `cli_setup.registerClaudeCode(claude, command, console)` and
  `cli_setup.unregisterClaudeCode(claude): Promise<boolean>`.
- Codex: `clients.registerCodex(command, {replace, client})` and
  `clients.unregisterCodex(): Promise<boolean>`.
- pi: `clients.registerPi(command, {replace})` and `clients.unregisterPi(): Promise<boolean>`.
- `cli_setup.main(argv)`, where argv starts with "setup" or "keys". `web.main(argv)` is
  med-lit-viewer.
- Server tools:
  - onboarding: `openForm`, `status`, `defaults(mode, changes)`;
  - bot_management: `sources`, `create`, `manage`;
  - bot: `botStart`, `botNext`, `botFinish`, `botBrief`.
