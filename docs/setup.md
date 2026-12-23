# Setup

evidence-review is on [npm](https://www.npmjs.com/package/evidence-review) and runs on [Node.js](https://nodejs.org/) 22.13 or later. If you don't have Node.js, install the LTS from [nodejs.org](https://nodejs.org/) first, then reopen your agent. Claude Desktop users can skip the terminal entirely.

| Client | Installation | Email, folder and keys |
| --- | --- | --- |
| ChatGPT desktop | Install [Evidence Review and the local service](#codex-and-chatgpt-desktop-the-plugin) once | Keep the app open and this computer connected. In a new Work chat, say “@evidence-review check my settings.” |
| Codex | Plugin: `codex plugin marketplace add junhewk/evidence-review`, then `codex plugin add evidence-review@med-lit` | Say “Set up Evidence Review” in a new Codex session; private local browser form |
| Claude Code | Plugin: `/plugin marketplace add junhewk/evidence-review`, then `/plugin install evidence-review@med-lit` | Say “Set up Evidence Review” in a new Claude Code session; private local browser form |
| Hermes (terminal or Desktop) | `npx -y evidence-review@0.6.1 connect hermes` | Run `/reload mcp` in an existing session, then say “Set up Evidence Review” to open the private local browser form |
| pi | `npx -y evidence-review setup --client pi`, or the [install script](#hermes-claude-code-codex-and-pi-install-script) | Terminal prompts |
| Claude Desktop (Chat and Cowork) | [`.mcpb` extension](#claude-desktop-no-command-line) | Claude's settings form |

In ChatGPT desktop the Codex plugin also sets up the local service that Work needs. Claude Code also supports `npx -y evidence-review connect claude-code`.

For a development checkout, build it (`pnpm install && pnpm build`), then run `node server/evidence-review.mjs connect <agent> --dev .` from the repository. See [Development](development.md).

## Codex and ChatGPT desktop: the plugin

Work can coordinate a chat in the cloud and still call Evidence Review on your connected computer. The plugin supplies `@evidence-review` and instructions. The local service supplies the tools for Work.

1. Install Node.js 22.13 or later. Without it the plugin cannot start.
2. In ChatGPT desktop, open **Plugins > Add > Add a marketplace**, enter `junhewk/evidence-review` and install **Evidence Review**. This also installs a background service on this computer and adds Evidence Review entries to the Codex settings. No question is asked. Keep the app open while setup runs. The tools list may take longer to appear.
3. When the notice says Evidence Review is ready, fully quit and reopen ChatGPT desktop. Do the same if you missed the notice. Leave the app running with this computer online and connected to Work.
4. In an ordinary new Work chat, select `@evidence-review` and ask **“Help me set up Evidence Review.”** Enter your contact email, reviews folder and optional database keys in the private form. Return to chat after saving.

The service starts when you sign in to the computer. If Windows denies that, the service starts with ChatGPT desktop. In this mode, open ChatGPT desktop before using Work. Setup adds a second Codex entry to start the task. Neither mode asks for administrator access.

If setup does not happen by itself, fully quit and reopen ChatGPT desktop: the installer retries once per app launch. A failed setup shows one notice on this computer, and the same failure is not shown again unless the failure code changes or you turn the service on explicitly. Turning the service off is durable: the plugin does not install it again until you ask **“@evidence-review turn on the background service”** or run `connect codex`.

Only if restarting does not help, open a new local Codex chat in ChatGPT desktop with **Work in > This computer > Choose project** and ask **“@evidence-review turn on the background service.”** To remove the service, ask **“@evidence-review turn off the background service”** in Work and confirm on this computer. Restart the app. Uninstalling the plugin alone leaves the service running.

When you update the plugin, the service updates itself the next time ChatGPT desktop starts. It waits for a later start if a review search is running.

From a [built checkout](development.md), `node server/evidence-review.mjs connect codex --dev .` installs the same service. The [ChatGPT installer](#chatgpt-desktop-install-script-and-browser-form) does it without the plugin.

For later reviews, start a normal Work chat and ask **“@evidence-review help me define my review question, then wait for approval before searching.”** Review files and database keys stay local. Tool results, including article text, go to the chat.

Local Codex sessions can still use the plugin alone. In the Codex CLI, install it with `codex plugin marketplace add junhewk/evidence-review` and `codex plugin add evidence-review@med-lit`. If both are present, the configured service takes precedence.

<!-- The two anchors keep links from the 0.5.7 README and docs resolving; the heading itself
     generates #restore-the-evidence-review-plugin-connection. -->
<a id="restore-the-med-lit-plugin-in-work"></a>
<a id="restore-the-med-lit-plugin-connection"></a>

### Restore the Evidence Review plugin connection

| Symptom | Possible cause | What to do |
| --- | --- | --- |
| `@evidence-review` appears but settings are unavailable | The computer is disconnected, the service is stopped or local access is restricted. | Keep ChatGPT desktop running on the computer where you installed Evidence Review. Check that Work can use this computer in the current workspace. Reconnect and try a new Work chat. If needed, rerun the service installer. |
| `@evidence-review` is missing | The plugin may be disabled. | Check that **Evidence Review** is installed and enabled. The HTTP registration alone supplies tools. |
| **Work in the cloud isn't available for this project** | The project restricts cloud access. | Try an ordinary new Work chat outside the project with this computer connected. |
| **No such file or directory (os error 2)** | The app cannot find `node`, or Node.js moved. | Install Node.js 22.13 or later, fully quit and reopen ChatGPT desktop. If the service still does not start, run `npx -y evidence-review@0.6.1 connect codex` to record the new path. |
| **Cannot bind 127.0.0.1:17853, 18853, 19853, 27853** | Another process owns every port Evidence Review tries. Setup tries 17853, 18853, 19853 and 27853 in order — also when an upgrade finds its recorded port permanently busy — and records the free one. | Identify the process before stopping it. Retry after a port is free. |
| **Unmanaged or edited** or old `uvx` tools | An earlier or custom registration uses the same name. | Follow [Replace an older Codex registration](#replace-an-older-codex-registration). |

### Replace an older Codex registration

Use the files for the account that runs ChatGPT desktop. Keep both locations private.

| System | Codex configuration | Evidence Review settings and service files |
| --- | --- | --- |
| macOS | `/Users/<name>/.codex/config.toml` | `/Users/<name>/.config/med-lit-mcp/` |
| Linux | `/home/<name>/.codex/config.toml` | `/home/<name>/.config/med-lit-mcp/` |
| Windows | `%USERPROFILE%\.codex\config.toml` | `%USERPROFILE%\.config\med-lit-mcp` |

The Evidence Review folder can contain `config.json`, `keys.json`, `work-service.json` and `http.token` after setup. If set, `CODEX_HOME` contains `config.toml` and `MED_LIT_CONFIG_DIR` contains Evidence Review's files. Otherwise Evidence Review uses `med-lit-mcp` under `XDG_CONFIG_HOME` when set.

1. Quit ChatGPT desktop and Codex. Make a private backup of `config.toml` and open it in a text editor. Never paste it into chat.
2. Find `[mcp_servers.med-lit]`. If it launches an old `uvx` or `npx` command you want to replace, delete that section up to the next table heading. Remove its subtables such as `[mcp_servers.med-lit.env]` the same way. Keep other servers and `[plugins."evidence-review@med-lit"]`. If you see a managed HTTP entry or do not recognize the settings, leave them in place.
3. Save the file. Run `npx -y evidence-review@0.6.1 connect codex`. Reopen ChatGPT desktop and ask `@evidence-review` to check settings in a new Work chat.

Setup refuses a symbolic link for `config.toml`. Use a regular file if you want setup to edit it. If the file uses an inline `mcp_servers = { ... }` table, move each server to its own `[mcp_servers.NAME]` section first.

### Windows cannot save the form

If an older version says it cannot save or check the settings, [update Evidence Review](#updating) to 0.5.3 or later and reopen the form from a new conversation. You can keep Korean folder names. Earlier releases could misread the Windows permissions listing for the **private settings folder**, which is separate from the folder for your reviews.

If saving still fails, follow the message in the form. For a reviews folder error, choose a writable folder. For a private settings error, check that your Windows account can write to the settings folder and change its permissions. On managed computers, Windows PowerShell must be allowed to set file permissions. If the computer blocks that operation, contact your administrator. Keep your email and keys out of chat.

## Hermes, Claude Code and Codex: connect first, configure privately

```bash
npx -y evidence-review@0.6.1 connect hermes
npx -y evidence-review connect claude-code
npx -y evidence-review@0.6.1 connect codex
```

Hermes and Claude Code replace earlier registrations. Codex refuses to overwrite an unmanaged entry. The install scripts accept the same clients through `--client` (`-Client` on Windows).

Start a new conversation or run `/reload mcp` in an existing Hermes session. Hermes v1.0.4 also accepts `/reload-mcp` as an alias. Ask your agent to open the setup form.

> Set up Evidence Review.

Your agent opens a short-lived local browser form. Enter your contact email, reviews folder and optional
database keys there and select **Save settings**. Keep the chat open while completing the
form, then return to it and say you have finished.
The open MCP connection picks up the saved values without another reload. To change them later,
ask your agent to open Evidence Review settings again. The form's address and access token are not returned to
the model. Configuration status contains booleans, never your email, keys, key suffixes or folder.

The form opens on the machine running the MCP server. With SSH or a headless server, use your own
terminal on that machine instead:

```bash
npx -y evidence-review setup --terminal --no-register
```

For a browser form launched directly from your terminal, use `setup --ui --client hermes`,
`setup --ui --client claude-code` or `setup --local-http --ui --client codex`. Hermes and Claude Code register before the form opens. The Work form registers when you save.
`--terminal` retains the earlier terminal prompts, and explicit `--email`/`--projects-dir` arguments
retain scripted setup. Keep private values out of agent-run command arguments and chat messages.
The one-time connection, Node.js prerequisite and local server remain necessary. Each agent needs its own
MCP registration. On the same machine and user account they share Evidence Review's saved email and keys,
unless `MED_LIT_CONFIG_DIR` points to different directories. Client configuration can contain a local service token. It does not contain your email or database credentials.

Use `npx -y evidence-review remove <agent>` for `hermes`, `claude-code` or `pi`. To remove the Work service, ask **“@evidence-review turn off the background service”** or run `npx -y evidence-review@0.6.1 remove codex`. It keeps your saved settings, keys, reviews and bots.

Review defaults and scheduled bot settings can then be changed in conversation: “Use 35 records per
source for new reviews” or “Keep this review updated every Monday at 9 AM.” Scheduled bots still
require Hermes on the server machine, regardless of which agent manages them. See [Bots](bots.md).

## Hermes, Claude Code, Codex and pi: install script

Download [`scripts/install.sh`](https://github.com/junhewk/evidence-review/blob/main/scripts/install.sh) (macOS, Linux) or [`scripts/install-windows.ps1`](https://github.com/junhewk/evidence-review/blob/main/scripts/install-windows.ps1) (Windows), or clone the repository, then run:

```bash
bash install.sh                                              # macOS, Linux
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1   # Windows
```

The same command installs and updates. The script needs Node.js 22.13 or later with npx: if it is missing, the script says where to get it. It then runs the release it names (`npx -y evidence-review@0.6.1 setup`) and checks the saved configuration. Options: `--client NAME` (repeatable: `hermes`, `claude-code`, `codex`, `pi`; default: every one found), `--email`, `--projects-dir`, `--yes`, `--no-register`, `--terminal` (PowerShell: `-Client`, `-Email`, `-ProjectsDir`, `-Yes`, `-NoRegister`, `-Terminal`). The scripts use `setup --local-http` for Codex. Plain `setup` retains stdio for the CLI.

```bash
npx -y evidence-review setup
```

Terminal setup asks for your contact email (needed for PubMed and Unpaywall), a folder for your reviews (default `~/med-lit`), optionally API keys, and optionally your default [review settings](configuration.md#review-settings), including how many articles a Hermes bot screens per run. Each key is typed with hidden input, tested against its provider right away, and saved in `~/.config/med-lit-mcp/keys.json` with restricted file permissions. Keys never go into the chat or into the clients' configuration files. An explicit `--client hermes`, `--client claude-code` or `--client codex` uses the connect-first flow above; `--terminal` opts into terminal prompts.

Setup then registers Evidence Review with every Hermes, Claude Code, Codex and pi CLI it finds on the machine. For pi it writes only the `evidence-review` entry of pi's `mcp.json`. Install the optional pi package with `pi install` ([Evidence Review in pi](pi.md)).

Hermes Desktop shares the CLI configuration. Setup can find Desktop's `hermes` launcher even when it is missing from your `PATH`. Start a new chat or run `/reload mcp` to load the tools. If you use the Node.js bundled with Hermes Desktop under `~/.hermes/tools`, run the command with that folder's `npx` so Hermes uses the same Node.js to start Evidence Review.

Manage keys later without rerunning setup:

```bash
npx -y evidence-review keys              # which keys are set, and from where
npx -y evidence-review keys set scopus   # add or replace one (ncbi, openalex, semantic-scholar, scopus, scopus-insttoken)
npx -y evidence-review keys test         # check every key against its provider
npx -y evidence-review keys remove openalex
```

For unattended use with stdio: `npx -y evidence-review setup --email you@example.org --yes` accepts the defaults, skips the key questions and registers with every client found; `--client hermes`, `--client claude-code`, `--client codex` or `--client pi` limits it to one. `--yes` also accepts replacing an existing registration.

### How clients start Evidence Review

For stdio clients the installer uses absolute paths to Node.js and npm’s npx script. The Claude Code plugin uses plain `npx`. The Codex plugin carries the server and starts it with `node`. The Work service uses the absolute Node.js executable and a private copy of the built server.

### Codex

`connect codex` installs a per-user service, starts it and checks its tools. The plugin does the same in ChatGPT desktop. The installer writes only the Evidence Review block in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`). The connection uses a private bearer token, a 180-second startup timeout and a 600-second tool timeout. Protect this file like a password.

The service starts at login and restarts after a crash. If Windows denies startup at sign-in, it starts with ChatGPT desktop. It uses the settings folder selected at installation (`MED_LIT_CONFIG_DIR`, otherwise the [default](configuration.md#email-folders-and-keys)). Start a new Codex CLI session and check `/mcp`, or open a new Work chat with ChatGPT desktop connected.

The service records the absolute Node.js path in `work-service.json`. Removing a version with a version manager such as nvm can break that path. If Node.js moved or `--check` reports a missing executable, select or install Node.js 22.13 or later, then run `npx -y evidence-review@0.6.1 connect codex`. Restart ChatGPT desktop.

To remove the service, run `npx -y evidence-review@0.6.1 remove codex`. The command stops the service before removing its token and configuration entry. It keeps settings, keys, reviews and the plugin. Local sessions can then use plugin stdio again.

## ChatGPT desktop: install script and browser form

The install script opens the settings form and registers a native connection through the configuration ChatGPT desktop shares with Codex.

1. Install Node.js 22.13 or later from [nodejs.org](https://nodejs.org/) if you do not have it.
2. Run the installer for your system.

   ```bash
   bash scripts/install.sh --chatgpt
   powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 -ChatGPT
   ```

3. Your browser opens the Evidence Review settings form. Fill in your contact email, reviews folder (use **Choose folder…** or keep the suggested path) and optional database keys.
4. Select **Save and connect** to install the background service. The installer checks initialization and tool listing before showing **Evidence Review is ready**.
5. Restart ChatGPT desktop once. Keep this computer connected and start a normal Work chat.
6. Copy the message from the Ready page into ChatGPT, or ask **“Start an Evidence Review review. Help me define the question, then wait for my approval before searching.”**

Run the script again to change settings, repair the connection or update Evidence Review.
- Blank key fields keep saved keys; **Remove saved key** removes one.
- Keys stay in private local files and are entered in the form, never in a conversation.
- The form expires after 15 minutes of inactivity. Cancelling before Save changes no settings.

The form needs neither a setup plugin nor the standalone Codex CLI. See [Installation and release](installation.md).

## Claude Desktop (no command line)

1. Download `evidence-review-<version>.mcpb` from the [latest release](https://github.com/junhewk/evidence-review/releases/latest).
2. In Claude Desktop open **Settings → Extensions → Advanced settings → Install Extension…** and choose the file.
3. Fill in the form: your email address (needed for PubMed and Unpaywall), optionally a folder for your reviews (default `~/med-lit`) and any API keys. Claude Desktop stores the keys encrypted.
4. **Switch the extension on.** Its switch shows "Disabled" until you turn it on.
5. In a chat or a Cowork task, ask Claude to start a new review.

The extension carries the server itself and runs it with the Node.js built into Claude Desktop. Chat and Cowork both reach it, so Cowork needs no install of its own. To change a setting or add a key later, open the extension in **Settings → Extensions**.

In Claude Desktop, use the extension rather than the Evidence Review plugin (**Customize → Plugins**). Desktop ignores a plugin's local server in chat, and the plugin starts `npx`, which an app opened from the Dock often cannot find.

## Registering by hand

### Hermes, Claude Code or Codex

`connect` and `setup` handle registration for you. To register by hand, first save your settings with `npx -y evidence-review setup --no-register`.

**Hermes v1.0.4** saves the timeout after registration. Run the first command, confirm that Hermes saved the server, then run the next two commands.

```bash
hermes mcp add evidence-review --command npx --args -y evidence-review@0.6.1 mcp
hermes config set mcp_servers.evidence-review.connect_timeout 180
hermes mcp test evidence-review
```

If `hermes mcp add --help` lists `--connect-timeout`, put `--connect-timeout 180` before `--args` and skip `config set`. Put any `--env` settings before `--args` too. Hermes treats everything after `--args` as part of the server command. Evidence Review reads email and keys from its settings folder, so leave them out of the command.

**If registration fails**, check what Hermes saved. On v1.0.4 the first tool discovery has a 30-second timeout. The 180-second setting applies to later connections.

- If a slow download leaves the server marked `(disabled)`, run `npx -y evidence-review@0.6.1 --version` to cache the package, then retry `npx -y evidence-review@0.6.1 connect hermes` in your usual profile.
- If only the timeout failed to save, retry the `config set` command above. Check the result with `hermes config get mcp_servers.evidence-review.connect_timeout` and `hermes mcp test evidence-review`.
- For a bot, use `hermes -p medlitbot` for these checks. If creation stopped before scheduling, retry the same bot setup after fixing the connection. For an existing schedule, follow the [bot update steps](#updating).

For Claude Code use `claude mcp add evidence-review --scope user -- npx -y evidence-review@0.6.1 mcp`. For Codex and ChatGPT Work use [the local service](#codex) so the installer creates and protects the access token.

### Claude Desktop

Instead of the extension, you can add the server to `claude_desktop_config.json`: `~/Library/Application Support/Claude/` on macOS, `~/.config/Claude/` on Linux. Desktop starts servers with a minimal `PATH`, so use the absolute path printed by `which npx` and put Node's folder on the server's `PATH`.

```json
{
  "mcpServers": {
    "evidence-review": {
      "command": "/usr/local/bin/npx",
      "args": ["-y", "evidence-review@0.6.1", "mcp"],
      "env": {"PATH": "/usr/local/bin:/usr/bin:/bin", "NCBI_EMAIL": "you@example.org"}
    }
  }
}
```

## Upgrading from 0.4.0 and earlier

Until 0.4.0 Evidence Review was a Python package that clients started with `uvx med-lit-mcp`. From 0.5.0 it is an npm package. Your saved email, keys, reviews folder, projects and bots are in the same files and are read as they are: nothing needs to be exported or migrated. What changes is how each client starts the server.

| Client | Do this once |
| --- | --- |
| Codex, ChatGPT desktop | [Replace an older Codex registration](#replace-an-older-codex-registration) if needed. Install the plugin and [connect the service](#codex-and-chatgpt-desktop-the-plugin). |
| Claude Code | `npx -y evidence-review connect claude-code` replaces the old registration. To use the plugin instead, run `npx -y evidence-review remove claude-code` before installing it, so the tools are not listed twice. |
| Hermes | Run `npx -y evidence-review@0.6.1 connect hermes`, then `/reload mcp` in Hermes. To update the separate `medlitbot` profile's pinned server version, run `npx -y evidence-review@0.6.1 setup bot --edit "<project name>"` for each scheduled project and choose **7. done**. |
| pi | `npx -y evidence-review connect pi`. |
| Claude Desktop | Install the new `.mcpb`; it replaces the old extension. |

Do not run 0.4.0 and 0.5.0 on the same reviews at the same time: their review locks do not see each other. Once every client is connected again, uv is no longer needed for Evidence Review.

## Updating

**ChatGPT desktop and Codex.** Refresh the marketplace, update the plugin and restart ChatGPT desktop. The local service then updates itself. Without the plugin, or if you use only the Codex CLI, run `npx -y evidence-review@0.6.1 connect codex`. Check settings in a new Work chat. The Codex CLI can update the plugin with the following commands.

```sh
codex plugin marketplace upgrade med-lit
codex plugin add evidence-review@med-lit
```

**Claude Code.** Use `/plugin marketplace update`, update the plugin and start a new session.

**Manual connections.** Run `npx -y evidence-review@latest connect <agent>` or the current install script again. For Hermes, run `npx -y evidence-review@0.6.1 connect hermes` and then `/reload mcp`. For pi, run `/reload`. Restart other clients. Saved settings and reviews are kept.

**Scheduled bots.** `connect hermes` updates the current profile. Scheduled jobs use a separate server pinned in the shared `medlitbot` profile. Run the following command for each scheduled bot project, replacing `SDM watch` with the project's name.

```bash
npx -y evidence-review@0.6.1 setup bot --edit "SDM watch"
```

Choose **7. done** to keep the schedule and review settings. Opening the editor updates the shared server command and refreshes that project's job instructions. Check the pinned package with `hermes -p medlitbot config get mcp_servers.med-lit.args` and the schedules with `hermes -p medlitbot cron list`.

If an earlier upgrade removed the bot's MCP entry, the editor registers it again. An existing disabled entry stays disabled. Run `hermes -p medlitbot mcp test med-lit` and fix any connection error. Once the test passes, run `hermes -p medlitbot mcp enable med-lit` if you want the server active, then reopen the editor to refresh the job.
