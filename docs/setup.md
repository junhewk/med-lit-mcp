# Setup

med-lit-mcp is on [npm](https://www.npmjs.com/package/med-lit-mcp) and runs on [Node.js](https://nodejs.org/) 22.13 or later. If you don't have Node.js, install the LTS from [nodejs.org](https://nodejs.org/) first, then reopen your agent. Claude Desktop users can skip the terminal entirely.

| Client | Installation | Email, folder and keys |
| --- | --- | --- |
| ChatGPT desktop | Add the marketplace `junhewk/med-lit-mcp` and install the [**med-lit** plugin](#codex-and-chatgpt-desktop-the-plugin) | Say “Set up med-lit” in a new desktop chat with local computer access. The private form opens in your browser. |
| Codex | Plugin: `codex plugin marketplace add junhewk/med-lit-mcp`, then `codex plugin add med-lit@med-lit` | Say “Set up med-lit” in a new Codex session; private local browser form |
| Claude Code | Plugin: `/plugin marketplace add junhewk/med-lit-mcp`, then `/plugin install med-lit@med-lit` | Say “Set up med-lit” in a new Claude Code session; private local browser form |
| Hermes (terminal or Desktop) | `npx -y med-lit-mcp@0.5.6 connect hermes` | Run `/reload mcp` in an existing session, then say “Set up med-lit” to open the private local browser form |
| pi | `npx -y med-lit-mcp setup --client pi`, or the [install script](#hermes-claude-code-codex-and-pi-install-script) | Terminal prompts |
| Claude Desktop (Chat and Cowork) | [`.mcpb` extension](#claude-desktop-no-command-line) | Claude's settings form |

Instead of a plugin, Codex and Claude Code can also be connected from a terminal: `npx -y med-lit-mcp connect codex` or `npx -y med-lit-mcp connect claude-code`. Use one or the other, not both (see [Upgrading from 0.4.0](#upgrading-from-040-and-earlier)).

For a development checkout, build it (`pnpm install && pnpm build`), then run `node server/med-lit-mcp.mjs connect <agent> --dev .` from the repository. See [Development](development.md).

## Codex and ChatGPT desktop: the plugin

[Chat and Work now share the ChatGPT view](https://learn.chatgpt.com/docs/whats-new/chat-and-work). Codex has its own view in the desktop app. If your app still shows a separate **Work** tab, start your chat there.

1. Install Node.js 22.13 or later (the [nodejs.org](https://nodejs.org/) LTS), then quit and reopen ChatGPT or Codex so it finds Node.
2. Add the plugin marketplace `junhewk/med-lit-mcp` and install **med-lit**. In the Codex CLI:

   ```bash
   codex plugin marketplace add junhewk/med-lit-mcp
   codex plugin add med-lit@med-lit
   ```

3. Start a new Codex session or a new ChatGPT desktop chat with local computer access. In ChatGPT, choose a local folder and approve access if prompted. Say **“Set up med-lit.”**

   A short-lived local browser form opens. Enter your contact email, reviews folder and optional database keys there and select **Save settings**, then return to the conversation and say you have finished.
4. Ask: **“Start a med-lit review. Help me define the question, then wait for my approval before searching.”**

The plugin starts the server with `npx -y med-lit-mcp@<version> mcp`. The first start downloads med-lit from npm, which can take a minute. Later starts use npm's cache. The plugin allows 180 seconds for the server to start and 600 seconds for a tool call. Cloud-only chats cannot launch this local stdio server.

The plugin forwards `MED_LIT_CONFIG_DIR` when set in the app server's environment. If it is unset, med-lit uses `~/.config/med-lit-mcp`, or `$XDG_CONFIG_HOME/med-lit-mcp` if `XDG_CONFIG_HOME` is available to the server. Enter credentials in the private local form.

<a name="restore-the-med-lit-plugin-in-work"></a>

### Restore the med-lit plugin connection

If the agent mentions `uvx` or cannot find `med_lit_settings`, start a new desktop chat with local computer access or a new Codex session. If the issue persists, an earlier manual connection may be taking precedence over the plugin.

1. Check that **med-lit** is installed and enabled in ChatGPT desktop or Codex.
2. If you want to use the plugin, run the following from your home folder in Terminal or PowerShell. This removes the manual `med-lit` server registration from Codex. It keeps the plugin, other servers, saved email, keys and reviews.

   ```sh
   npx -y med-lit-mcp@latest remove codex
   ```

3. Restart the client. Open a new desktop chat with local computer access or a new Codex session, then ask the agent to check med-lit settings. Enter private values only in the local form.

If you use a manual connection on purpose, update it with `npx -y med-lit-mcp@latest connect codex` instead.

### Windows cannot save the form

If an older version says it cannot save or check the settings, [update med-lit](#updating) to 0.5.3 or later and reopen the form from a new conversation. You can keep Korean folder names. Earlier releases could misread the Windows permissions listing for the **private settings folder**, which is separate from the folder for your reviews.

If saving still fails, follow the message in the form. For a reviews folder error, choose a writable folder. For a private settings error, check that your Windows account can write to the settings folder and change its permissions. On managed computers, Windows PowerShell must be allowed to set file permissions. If the computer blocks that operation, contact your administrator. Keep your email and keys out of chat.

## Hermes, Claude Code and Codex: connect first, configure privately

```bash
npx -y med-lit-mcp@0.5.6 connect hermes
npx -y med-lit-mcp connect claude-code
npx -y med-lit-mcp connect codex
```

Run the command for your agent or install the plugin above. The command replaces an earlier med-lit registration without asking for an email or keys. To confirm before replacing an entry, use `setup --client hermes`, `setup --client claude-code` or `setup --client codex`. The install scripts accept the same `--client` choices (`-Client` on Windows).

Start a new conversation or run `/reload mcp` in an existing Hermes session. Hermes v1.0.4 also accepts `/reload-mcp` as an alias. Ask your agent to open the setup form.

> Set up med-lit.

Your agent opens a short-lived local browser form. Enter your contact email, reviews folder and optional
database keys there and select **Save settings**. Keep the chat open while completing the
form, then return to it and say you have finished.
The open MCP connection picks up the saved values without another reload. To change them later,
ask your agent to open med-lit settings again. The form's address and access token are not returned to
the model. Configuration status contains booleans, never your email, keys, key suffixes or folder.

The form opens on the machine running the MCP server. With SSH or a headless server, use your own
terminal on that machine instead:

```bash
npx -y med-lit-mcp setup --terminal --no-register
```

For a browser form launched directly from your terminal, use `setup --ui --client hermes`,
`setup --ui --client claude-code` or `setup --ui --client codex`. Registration happens before the form opens.
`--terminal` retains the earlier terminal prompts, and explicit `--email`/`--projects-dir` arguments
retain scripted setup. Keep private values out of agent-run command arguments and chat messages.
The one-time connection, Node.js prerequisite and local server remain necessary. Each agent needs its own
MCP registration. On the same machine and user account they share med-lit's saved email and keys,
unless `MED_LIT_CONFIG_DIR` points to different directories. Client configuration contains only
launch metadata and routing settings, never your email or database credentials.

`npx -y med-lit-mcp remove <agent>` takes the registration out again (`hermes`, `claude-code`, `codex` or `pi`). It keeps your saved settings, keys, reviews and bots.

Review defaults and scheduled bot settings can then be changed in conversation: “Use 35 records per
source for new reviews” or “Keep this review updated every Monday at 9 AM.” Scheduled bots still
require Hermes on the server machine, regardless of which agent manages them. See [Bots](bots.md).

## Hermes, Claude Code, Codex and pi: install script

Download [`scripts/install.sh`](https://github.com/junhewk/med-lit-mcp/blob/main/scripts/install.sh) (macOS, Linux) or [`scripts/install-windows.ps1`](https://github.com/junhewk/med-lit-mcp/blob/main/scripts/install-windows.ps1) (Windows), or clone the repository, then run:

```bash
bash install.sh                                              # macOS, Linux
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1   # Windows
```

The same command installs and updates. The script needs Node.js 22.13 or later with npx: if it is missing, the script says where to get it. It then runs the release it names (`npx -y med-lit-mcp@0.5.6 setup`) and checks the saved configuration. Options: `--client NAME` (repeatable: `hermes`, `claude-code`, `codex`, `pi`; default: every one found), `--email`, `--projects-dir`, `--yes`, `--no-register`, `--terminal` (PowerShell: `-Client`, `-Email`, `-ProjectsDir`, `-Yes`, `-NoRegister`, `-Terminal`). The scripts only run `setup`, which you can also run yourself:

```bash
npx -y med-lit-mcp setup
```

Terminal setup asks for your contact email (needed for PubMed and Unpaywall), a folder for your reviews (default `~/med-lit`), optionally API keys, and optionally your default [review settings](configuration.md#review-settings), including how many articles a Hermes bot screens per run. Each key is typed with hidden input, tested against its provider right away, and saved in `~/.config/med-lit-mcp/keys.json` with restricted file permissions. Keys never go into the chat or into the clients' configuration files. An explicit `--client hermes`, `--client claude-code` or `--client codex` uses the connect-first flow above; `--terminal` opts into terminal prompts.

Setup then registers med-lit with every Hermes, Claude Code, Codex and pi CLI it finds on the machine. For pi it writes only the `med-lit` entry of pi's `mcp.json`. Install the optional pi package with `pi install` ([med-lit in pi](pi.md)).

Hermes Desktop shares the CLI configuration. Setup can find Desktop's `hermes` launcher even when it is missing from your `PATH`. Start a new chat or run `/reload mcp` to load the tools. If you use the Node.js bundled with Hermes Desktop under `~/.hermes/tools`, run the command with that folder's `npx` so Hermes uses the same Node.js to start med-lit.

Manage keys later without rerunning setup:

```bash
npx -y med-lit-mcp keys              # which keys are set, and from where
npx -y med-lit-mcp keys set scopus   # add or replace one (ncbi, openalex, semantic-scholar, scopus, scopus-insttoken)
npx -y med-lit-mcp keys test         # check every key against its provider
npx -y med-lit-mcp keys remove openalex
```

For unattended use: `npx -y med-lit-mcp setup --email you@example.org --yes` accepts the defaults, skips the key questions and registers with every client found; `--client hermes`, `--client claude-code`, `--client codex` or `--client pi` limits it to one. `--yes` also accepts replacing an existing registration.

### How clients start med-lit

Registration writes `npx -y med-lit-mcp@<version> mcp` with absolute paths: the Node.js executable and npm's npx script beside it, and Node's folder at the front of the server's `PATH`. Desktop apps started from the Dock or the Start menu often have a short `PATH` without Node's folder, and npm's launchers need `node` on it. The plugins write plain `npx` instead, since a plugin cannot know where Node.js is installed.

### Codex

```bash
npx -y med-lit-mcp connect codex
```

This writes only the `med-lit` entry in `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), preserving other settings and comments, with a 180-second startup timeout and a 600-second tool timeout. Restart the client or start a new session, then use `/mcp` to check the connection. The ChatGPT desktop app and Codex CLI share this native configuration on the same host. An entry here takes the place of the plugin's server of the same name. [Official MCP documentation](https://learn.chatgpt.com/docs/extend/mcp)

## ChatGPT desktop: install script and browser form

The install script opens the settings form and registers a native connection through the configuration ChatGPT desktop shares with Codex. This route supports macOS and Windows.

1. Install Node.js 22.13 or later from [nodejs.org](https://nodejs.org/) if you do not have it.
2. Download the install script for your system (see above) and run it with the ChatGPT option:

   ```bash
   bash install.sh --chatgpt                                              # macOS
   powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 -ChatGPT   # Windows
   ```

3. Your browser opens the med-lit settings form. Fill in your contact email, reviews folder (use **Choose folder…** or keep the suggested path) and optional database keys.
4. Select **Save and connect**. Wait for **med-lit is ready**, which means the actual server connection passed verification. If it fails, the form offers **Retry connection**.
5. Restart ChatGPT and start a new desktop chat with local computer access. Choose your reviews folder and approve access if prompted. If your app still shows a separate **Work** tab, start there and open the folder with **Choose project** or **File → Open Folder…**.
6. Copy the message from the Ready page into ChatGPT, or ask **“Start a med-lit review. Help me define the question, then wait for my approval before searching.”**

Run the script again to change settings, repair the connection or update med-lit.
- Blank key fields keep saved keys; **Remove saved key** removes one.
- Keys stay in private local files and are entered in the form, never in a conversation.
- The form expires after 15 minutes of inactivity. Cancelling before Save changes no settings.

The form needs neither a setup plugin nor the standalone Codex CLI. See [Installation and release](installation.md).

## Claude Desktop (no command line)

1. Download `med-lit-<version>.mcpb` from the [latest release](https://github.com/junhewk/med-lit-mcp/releases/latest).
2. In Claude Desktop open **Settings → Extensions → Advanced settings → Install Extension…** and choose the file.
3. Fill in the form: your email address (needed for PubMed and Unpaywall), optionally a folder for your reviews (default `~/med-lit`) and any API keys. Claude Desktop stores the keys encrypted.
4. **Switch the extension on.** Its switch shows "Disabled" until you turn it on.
5. In a chat or a Cowork task, ask Claude to start a new review.

The extension carries the server itself and runs it with the Node.js built into Claude Desktop. Chat and Cowork both reach it, so Cowork needs no install of its own. To change a setting or add a key later, open the extension in **Settings → Extensions**.

In Claude Desktop, use the extension rather than the med-lit plugin (**Customize → Plugins**). Desktop ignores a plugin's local server in chat, and the plugin starts `npx`, which an app opened from the Dock often cannot find.

## Registering by hand

### Hermes, Claude Code or Codex

`connect` and `setup` handle registration for you. To register by hand, first save your settings with `npx -y med-lit-mcp setup --no-register`.

**Hermes v1.0.4** saves the timeout after registration. Run the first command, confirm that Hermes saved the server, then run the next two commands.

```bash
hermes mcp add med-lit --command npx --args -y med-lit-mcp@0.5.6 mcp
hermes config set mcp_servers.med-lit.connect_timeout 180
hermes mcp test med-lit
```

If `hermes mcp add --help` lists `--connect-timeout`, put `--connect-timeout 180` before `--args` and skip `config set`. Put any `--env` settings before `--args` too. Hermes treats everything after `--args` as part of the server command. med-lit reads email and keys from its settings folder, so leave them out of the command.

**If registration fails**, check what Hermes saved. On v1.0.4 the first tool discovery has a 30-second timeout. The 180-second setting applies to later connections.

- If a slow download leaves the server marked `(disabled)`, run `npx -y med-lit-mcp@0.5.6 --version` to cache the package, then retry `npx -y med-lit-mcp@0.5.6 connect hermes` in your usual profile.
- If only the timeout failed to save, retry the `config set` command above. Check the result with `hermes config get mcp_servers.med-lit.connect_timeout` and `hermes mcp test med-lit`.
- For a bot, use `hermes -p medlitbot` for these checks. If creation stopped before scheduling, retry the same bot setup after fixing the connection. For an existing schedule, follow the [bot update steps](#updating).

**Claude Code and Codex** each need one command. Run the one for your client.

```bash
claude mcp add med-lit --scope user -- npx -y med-lit-mcp@0.5.6 mcp
codex mcp add med-lit -- npx -y med-lit-mcp@0.5.6 mcp
```

For manual Codex registration, use the absolute path to `npx` if the desktop app has a minimal `PATH` (and add Node's folder to the server's `PATH`), and set `startup_timeout_sec = 180` and `tool_timeout_sec = 600` in `[mcp_servers.med-lit]`. `connect codex` does this for you.

### Claude Desktop

Instead of the extension, you can add the server to `claude_desktop_config.json`: `~/Library/Application Support/Claude/` on macOS, `~/.config/Claude/` on Linux. Desktop starts servers with a minimal `PATH`, so use the absolute path printed by `which npx` and put Node's folder on the server's `PATH`.

```json
{
  "mcpServers": {
    "med-lit": {
      "command": "/usr/local/bin/npx",
      "args": ["-y", "med-lit-mcp@0.5.6", "mcp"],
      "env": {"PATH": "/usr/local/bin:/usr/bin:/bin", "NCBI_EMAIL": "you@example.org"}
    }
  }
}
```

## Upgrading from 0.4.0 and earlier

Until 0.4.0 med-lit was a Python package that clients started with `uvx med-lit-mcp`. From 0.5.0 it is an npm package. Your saved email, keys, reviews folder, projects and bots are in the same files and are read as they are: nothing needs to be exported or migrated. What changes is how each client starts the server.

| Client | Do this once |
| --- | --- |
| Codex, ChatGPT desktop | Install the plugin (above), then `npx -y med-lit-mcp remove codex`: an existing `med-lit` entry in Codex's `config.toml` (written by 0.4.0's setup or its ChatGPT form) would otherwise take the plugin's place. Or keep a native entry: `npx -y med-lit-mcp connect codex`, or the install script with `--chatgpt`, which asks before replacing the old registration. |
| Claude Code | `npx -y med-lit-mcp connect claude-code` replaces the old registration. To use the plugin instead, run `npx -y med-lit-mcp remove claude-code` before installing it, so the tools are not listed twice. |
| Hermes | Run `npx -y med-lit-mcp@0.5.6 connect hermes`, then `/reload mcp` in Hermes. To update the separate `medlitbot` profile's pinned server version, run `npx -y med-lit-mcp@0.5.6 setup bot --edit "<project name>"` for each scheduled project and choose **7. done**. |
| pi | `npx -y med-lit-mcp connect pi`. |
| Claude Desktop | Install the new `.mcpb`; it replaces the old extension. |

Do not run 0.4.0 and 0.5.0 on the same reviews at the same time: their review locks do not see each other. Once every client is connected again, uv is no longer needed for med-lit.

## Updating

**ChatGPT desktop and Codex.** Refresh the `med-lit` marketplace and update the **med-lit** plugin. Open a new desktop chat with local computer access or a new Codex session and ask the agent to check med-lit settings. If you have the Codex CLI, you can update from a terminal on the same computer.

```sh
codex plugin marketplace upgrade med-lit
codex plugin add med-lit@med-lit
```

**Claude Code.** Use `/plugin marketplace update`, update the plugin and start a new session.

**Manual connections.** Run `npx -y med-lit-mcp@latest connect <agent>` or the current install script again. For Hermes, run `npx -y med-lit-mcp@0.5.6 connect hermes` and then `/reload mcp`. For pi, run `/reload`. Restart other clients. The ChatGPT install script asks before replacing an earlier registration. Open a new desktop chat with local computer access after restarting ChatGPT. Saved settings and reviews are kept.

**Scheduled bots.** `connect hermes` updates the current profile. Scheduled jobs use a separate server pinned in the shared `medlitbot` profile. Run the following command for each scheduled bot project, replacing `SDM watch` with the project's name.

```bash
npx -y med-lit-mcp@0.5.6 setup bot --edit "SDM watch"
```

Choose **7. done** to keep the schedule and review settings. Opening the editor updates the shared server command and refreshes that project's job instructions. Check the pinned package with `hermes -p medlitbot config get mcp_servers.med-lit.args` and the schedules with `hermes -p medlitbot cron list`.

If an earlier upgrade removed the bot's MCP entry, the editor registers it again. An existing disabled entry stays disabled. Run `hermes -p medlitbot mcp test med-lit` and fix any connection error. Once the test passes, run `hermes -p medlitbot mcp enable med-lit` if you want the server active, then reopen the editor to refresh the job.
