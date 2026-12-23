# Evidence Review

[![M8ven Score](https://m8ven.ai/badge/mcp/junhewk/evidence-review)](https://m8ven.ai/mcp/junhewk/evidence-review?s=readme)
[![evidence-review MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/junhewk/evidence-review/badges/score.svg)](https://glama.ai/mcp/servers/junhewk/evidence-review)
[![npm](https://img.shields.io/npm/v/evidence-review)](https://www.npmjs.com/package/evidence-review)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-blue?logo=nodedotjs)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)](https://github.com/junhewk/evidence-review/blob/main/LICENSE)
[![CI](https://github.com/junhewk/evidence-review/actions/workflows/ci.yml/badge.svg)](https://github.com/junhewk/evidence-review/actions/workflows/ci.yml)

Evidence Review (npm package `evidence-review`, formerly `med-lit-mcp`) is an MCP server for medical literature reviews. It takes a review through four deliberate stages, **search → screening → fetch → wiki**, and ends with an evidence-linked wiki you can open in Obsidian.

Your MCP client's model does the reading and writing (screening decisions, entity extraction, syntheses). Evidence Review searches the databases (PubMed, PMC, OpenAlex, Europe PMC, Semantic Scholar, Scopus), stores everything, checks the model's work against the source text, and exports the wiki. Every screening decision, extracted mention and synthesis citation must be a verbatim quote or a reference to the stored text.

- **Clients:** Hermes (terminal and Desktop), Claude Code, Claude Desktop, Codex, pi and ChatGPT desktop.
- **Platforms:** Linux, macOS and Windows.
- **Requirements:** [Node.js](https://nodejs.org/) 22.13 or later and a contact email (`NCBI_EMAIL`). No embedding endpoint, model API key or build step.
- **Bots:** configure a scheduled literature bot from Hermes, Claude Code or Codex chat; Hermes runs the schedule, screens new articles and adds them to the wiki.

## Install

Install [Node.js](https://nodejs.org/) 22.13 or later (the LTS from nodejs.org) if you don't have it, and reopen your agent. Enter your email and database keys in the form or your own terminal, never in chat.

| Client | How |
| --- | --- |
| ChatGPT desktop | Install [Node.js](https://nodejs.org/) 22.13 or later. Install **Evidence Review** from the `junhewk/evidence-review` marketplace. This also installs a background service on this computer. When the notice says Evidence Review is ready, fully quit and reopen the app. In a normal Work chat, say **“@evidence-review help me set up Evidence Review.”** See [setup](https://github.com/junhewk/evidence-review/blob/main/docs/setup.md#codex-and-chatgpt-desktop-the-plugin). |
| Codex | `codex plugin marketplace add junhewk/evidence-review`, then `codex plugin add evidence-review@med-lit`. Start a new session and say **“Set up Evidence Review.”** |
| Claude Code | `/plugin marketplace add junhewk/evidence-review`, then `/plugin install evidence-review@med-lit`. Start a new session and say **“Set up Evidence Review.”** |
| Hermes | Run `npx -y evidence-review@0.6.1 connect hermes` in a terminal. In Hermes, run `/reload mcp` (`/reload-mcp` on older versions) and say **“Set up Evidence Review.”** Enter email and keys in the private local browser form. |
| pi | Run `npx -y evidence-review setup --client pi`, or the [install script](https://github.com/junhewk/evidence-review/blob/main/docs/setup.md). See [Evidence Review in pi](https://github.com/junhewk/evidence-review/blob/main/docs/pi.md). |
| Claude Desktop | Install `evidence-review-<version>.mcpb` from the [latest release](https://github.com/junhewk/evidence-review/releases/latest) under **Settings → Extensions**, then switch it on. Chat and Cowork both use it, and it needs no Node.js. |

Claude Code also supports `npx -y evidence-review connect claude-code`. Credentials are stored in private local files and are not returned to the chat model. On the same computer and user account, these agents share Evidence Review's saved settings unless you choose separate configuration directories. Coming from 0.4.0 (`uvx med-lit-mcp`)? Your settings, reviews and bots carry over; see [Upgrading from 0.4.0](https://github.com/junhewk/evidence-review/blob/main/docs/setup.md#upgrading-from-040-and-earlier). See [Setup](https://github.com/junhewk/evidence-review/blob/main/docs/setup.md) for every client, manual registration and updating.

**ChatGPT Work needs a connected computer.** The plugin alone can appear in the composer even when its tools are missing. Work uses the local HTTP service through the desktop app. Your reviews and database keys stay on this computer. ChatGPT receives the tool results, including evidence you ask it to read. See [connection troubleshooting](https://github.com/junhewk/evidence-review/blob/main/docs/setup.md#restore-the-evidence-review-plugin-connection).

## Use

Ask your agent a research question. Evidence Review leads it through the review one step at a time, and stops for every decision that is yours:

> How are large language models used in shared decision making in healthcare? Do a basic review.
>
> *(the agent shows the mode and search settings, then the drafted search question)* Looks good, run it.
>
> *(it reports the results and proposes inclusion and exclusion criteria, each with its reason)* Approved.
>
> *(it screens, asks about the articles it could not decide, and replies with the answer and the full report)*

There are three modes:

- **basic** screens titles and abstracts, then writes the report from the abstracts.
- **full** also fetches the included articles' full text and builds the evidence-linked wiki, then writes a report that can quote the full text.
- **deep** runs full mode in rounds, like a bot's runs in one session. After each round the agent judges whether the included studies answer the question; if not, a revised search aimed at the gaps adds the best new articles, which are screened, fetched and added to the wiki, until the evidence is enough or the round limit is reached.

The report is written for a reader who did not see the review: a short answer first, then the evidence by theme, how much to trust it, and how the review was done, with numbered references. Each cited study and quoted finding is checked against the stored articles, and the description of the search and screening comes from the review's own record. See [Running a review](https://github.com/junhewk/evidence-review/blob/main/docs/workflow.md#research-modes).

You can also run each stage yourself ("Screen it. Include … exclude …", "Fetch the included articles and build the wiki"). Each review is a self-contained project folder. Open it in Obsidian with *Open folder as vault*.

**Full text from elsewhere.** When Evidence Review finds only an abstract but you know of a free PDF, ask the agent to add it. It stores the PDF from its address, or from a copy you downloaded in your browser when the site blocks automated downloads (`add_full_text`); for an issue or a collection, only the article's pages. To build the wiki only from articles read in full, ask for the project setting `wiki.full_text_only`. The report still covers every included article.

**Long reviews in Claude Desktop and ChatGPT.** Clients that cannot hand work to subagents pause the wiki after a few tasks (`wiki.tasks_per_conversation`, 5 by default). Open a new conversation and say *Continue med-lit run \<run id\>*. For ChatGPT Work, keep the desktop app open and this computer connected. Everything is saved in the project folder. Do the same after reinstalling or updating the plugin, since an old conversation may no longer reach Evidence Review.

## What's new in 0.6.1

- **Bot reports stay where you sent them.** Earlier versions of `setup bot --edit` moved a bot's reports back to its Bot Chat in Hermes Desktop every time they ran, even when you only chose **7. done**. A bot you had pointed at Telegram or another destination lost that setting. `setup bot --edit` now keeps the destination. New bots still report to Bot Chat.
- **If your bot reported to Telegram.** Check where it reports with `hermes -p medlitbot cron list`, under **Deliver**. If it says `bot-chat`, set it again with `hermes -p medlitbot cron edit <job id> --deliver telegram`.
- **Updating.** Use 0.6.1 for `setup bot --edit`: `npx -y evidence-review@0.6.1 setup bot --edit "<project name>"`, then choose **7. done**. Older versions still reset the destination. Nothing else changed from 0.6.0.

## What's new in 0.6.0

- **Renamed to Evidence Review.** The npm package is now `evidence-review`, with the `evidence-review` and `evidence-review-viewer` commands. The old `med-lit-mcp` package stays on npm as a deprecated shim that forwards to `evidence-review`, so existing `npx med-lit-mcp …` commands keep working. The plugin and its display name are now Evidence Review (`@evidence-review`).
- **Existing installs update in place.** The Codex marketplace keeps the name `med-lit` and the Codex/ChatGPT Work server entry stays `[mcp_servers.med-lit]`; the Claude Desktop extension keeps its internal name `med-lit`. The legacy `med-lit` plugin remains listed (hidden from new installs) so 0.5.x installs update. After Hermes, Claude Code or pi saves the new `evidence-review` registration, the old `med-lit` entry is removed.
- **Data and tools unchanged.** Settings, keys and reviews stay where they are (`~/.config/med-lit-mcp`, `~/.local/share/med-lit-mcp`, `~/med-lit`, `.med-lit/`, `med-lit.settings.json`), and the tools keep their names (`med_lit_read`, `med_lit_run`, `med_lit_bot`, `med_lit_settings`). New `EVIDENCE_REVIEW_*` environment names (for example `EVIDENCE_REVIEW_CONFIG_DIR`) are accepted and normalized to the existing `MED_LIT_*` settings at startup.
- **Updating.** Refresh the marketplace and update the Evidence Review plugin in ChatGPT desktop. For Hermes, Claude Code or pi, run `npx -y evidence-review@0.6.1 connect <agent>` again. For each scheduled bot, run `npx -y evidence-review@0.6.1 setup bot --edit "<project name>"` and choose **7. done**. In Claude Desktop, install `evidence-review-0.6.0.mcpb` from this release.
- **Fixed.** `evidence-review-viewer` no longer passes `viewer` to the server twice.

## What's new in 0.5.7

- **ChatGPT Work.** `@med-lit` works again from the first message of an ordinary Work chat, after ChatGPT desktop combined Chat and Work. Work can no longer reach a plugin's own server, so med-lit now runs as a background service on your computer. Keep ChatGPT desktop open and this computer connected.
- **The plugin installs the service by itself.** This also applies when you update an existing med-lit plugin in ChatGPT desktop. It starts when you sign in, or with ChatGPT if Windows does not allow that, and adds med-lit entries to the Codex settings. No question is asked and no administrator access is needed. To stop it, ask **“@med-lit turn off the background service.”** It then stays off until you ask to turn it on.
- **Less context.** Codex and ChatGPT now see three tools instead of 43. In a replayed review, estimated cumulative input fell to about a tenth. We did not measure billed tokens, and short tasks save less. Other clients keep the full set of tools.
- **Private by default.** The service accepts connections only from this computer and only with a private key. Reviews, email and database keys stay here. ChatGPT receives the results it asks for.
- **Updating.** Refresh the marketplace and update the plugin in ChatGPT desktop. Wait for the notice, then fully quit and reopen the app. For Hermes or pi, run `npx -y med-lit-mcp@0.5.7 connect <agent>` again. For each scheduled bot, run `npx -y med-lit-mcp@0.5.7 setup bot --edit "<project name>"` and choose **7. done**. In Claude Desktop, install `med-lit-0.5.7.mcpb` from this release.

**Tested so far.** The service ran in ordinary Work chats on one Windows 11 PC and one Mac, and on Windows it also completed a review and restarted after a reboot. That Windows build still asked before installing. Installing without the question, updating the service automatically and running it on Linux have been tested only with simulated service commands.

## What's new in 0.5.6

- **Security update.** 0.5.6 updates the XML parser bundled in the npm server and the Claude Desktop extension, fast-xml-parser 5.11.2 → 5.12.1. It fixes two denial-of-service advisories, GHSA-7cfw-w2rf-f3jc and GHSA-474x-hrwr-fgx4. A crafted XML response could make the server spend a long time parsing it.
- **Python 0.4.0 lock file.** pypdf 6.19.0 → 6.21.4 (18 advisories) and certifi 2026.7.22 → 2026.11.20 (GHSA-6q48-6c7w-9gw2). This affects only installs of the Python server from this repository.
- **Updating.** Tools, settings, reviews and bots work as in 0.5.5. Update the plugin in ChatGPT desktop, Codex or Claude Code. Registrations pin a version, so run `npx -y med-lit-mcp@0.5.7 connect <agent>` again for Hermes or pi, or rerun the install script. For each scheduled bot, run `npx -y med-lit-mcp@0.5.7 setup bot --edit "<project name>"` and choose **7. done**. In Claude Desktop, install `med-lit-0.5.6.mcpb` from this release.

## What's new in 0.5.5

- **Hermes registration.** Run `npx -y med-lit-mcp@0.5.7 connect hermes`, then `/reload mcp` in Hermes. med-lit now detects whether Hermes accepts `--connect-timeout`. If Hermes saves a disabled server or cannot save the timeout, med-lit reports the problem and stops before scheduling a bot.
- **Connection timeouts.** Hermes v1.0.4 allows 30 seconds for the first connection and tool discovery. This step lists the available tools without running a review. Once Hermes saves the server, med-lit sets a 180-second timeout for later connections. Tool calls have separate time limits. Older Hermes versions that support the flag use 180 seconds from the first connection.
- **Existing bots.** Run `npx -y med-lit-mcp@0.5.7 setup bot --edit "<project name>"` for each scheduled project and choose **7. done**. This updates the server version pinned in the shared `medlitbot` profile and refreshes that project's instructions. Open **Chats → Agents → med-lit bot** in Hermes Desktop, or **Bots** in the older layout. Schedules appear under **Routines**.

If the first package download times out, run `npx -y med-lit-mcp@0.5.7 --version` to cache it, then retry registration. See the [Hermes setup guide](https://github.com/junhewk/med-lit-mcp/blob/main/docs/setup.md#hermes-claude-code-or-codex) for connection checks and recovery.

## What's new in 0.5.4

- **ChatGPT desktop setup.** The setup guide and installer now reflect [OpenAI's combined Chat and Work experience](https://learn.chatgpt.com/docs/whats-new/chat-and-work). See [Install](#install) for the current steps.
- **Custom settings folder.** The med-lit plugin now passes `MED_LIT_CONFIG_DIR` to the server when ChatGPT desktop or Codex starts with that variable set. Leave it unset to keep using the default folder.
- **Viewer and wiki exports.** Review details and source information now use commas and hyphens between fields.

Refresh the med-lit marketplace, update the plugin and start a new chat. If you use a custom settings folder, restart the app with `MED_LIT_CONFIG_DIR` set to that folder.

## What's new in 0.5.3

- **Windows setup** saves email, database keys and the reviews folder when the path to your private settings contains Korean characters. The form now distinguishes a reviews folder it cannot write to from a problem protecting private settings.
- **ChatGPT Work and Codex** start med-lit from the installed plugin folder. This fixes startup in a project where npm would otherwise try to run a local copy of med-lit.

Update the plugin and start a new conversation. If you still see the old Python tools, [restore the plugin connection](https://github.com/junhewk/evidence-review/blob/main/docs/setup.md#restore-the-evidence-review-plugin-connection). Your saved settings and reviews stay in place.

## What's new in 0.5.2

From the ChatGPT review finished on 0.5.1, where the agent worked around two things med-lit could not do:

- **Add a full text med-lit could not find.** `add_full_text` stores an included article's PDF from its URL, or from a copy you downloaded in your browser for sites that refuse automated downloads; for an issue or a collection, only the article's pages. The text must name the article's title or DOI unless you confirm it is the article.
- **A wiki from full text only.** With the project setting `wiki.full_text_only`, the wiki is built only from articles read in full: evidence already taken from abstracts leaves it, and the pages that cited it are updated.
- **The review stays in med-lit.** When you ask for something med-lit cannot do, the agent is told to say so and offer the closest option, not to build a wiki or report on its own.

See the [validation record](https://github.com/junhewk/med-lit-mcp/blob/main/docs/validation/typescript-port-20261203.md#the-chatgpt-review-finished-on-051-and-what-052-changes).

## What's new in 0.5.1

Fixes from full reviews in Claude Desktop and ChatGPT desktop Work:

- **Claude Desktop runs the search.** Desktop refused the background search process; in the extension the search now runs inside the server.
- **The fetch limit is your call.** When more articles are included than `fetch.limit` allows, the review lists the ones it would leave without full text and asks you to raise the limit or keep it. Articles you included yourself are fetched first, and raising the limit later fetches the skipped ones.
- **The report follows the wiki.** The wiki's last step, and its hand-off to a new conversation, now lead back to the review, so the agent goes on to the report.
- **Cleaner wiki pages.** Source pages carry the article's full text, so every quotation can be checked in the wiki; check an article's license before sharing its page. Entity pages nest the synthesis's sections under *Synthesis* and no longer repeat the *Relationships* heading. Existing wikis change on their next export.

See the [validation record](https://github.com/junhewk/med-lit-mcp/blob/main/docs/validation/typescript-port-20261203.md#faults-found-in-both-desktop-reviews-fixed).

## What's new in 0.5.0

- **Install with Node.js instead of uv.** med-lit is now an npm package written in TypeScript. Codex, ChatGPT desktop and Claude Code install it as a plugin from the `junhewk/med-lit-mcp` marketplace. See [Install](#install) for the current Hermes and pi commands. The only prerequisite is Node.js 22.13 or later from nodejs.org. The Claude Desktop extension carries the server itself.
- **Everything else is the same.** The tools, their arguments and results, the prompts, the guides, the review stages and the files on disk are those of 0.4.0. Reviews, settings, keys and bots made with 0.4.0 open as they are. The port was checked against 0.4.0 call by call, on recorded database responses.
- **`connect` and `remove`.** `npx -y med-lit-mcp connect <agent>` registers med-lit with Hermes, Claude Code, Codex or pi, replacing an earlier registration such as 0.4.0's `uvx med-lit-mcp`; `remove <agent>` takes it out. See [Upgrading from 0.4.0](https://github.com/junhewk/med-lit-mcp/blob/main/docs/setup.md#upgrading-from-040-and-earlier).

## What's new in 0.4.0

- **Hermes, Claude Code and Codex connect before configuration.** Ask “Set up med-lit” after installation; a private local browser form collects your email and database keys without adding them to conversation history. On a headless server, use the terminal setup there. The form opens separately from the chat UI and names the connected agent.
- **Configure scheduled literature bots in a normal agent chat.** Copy a tried review, approve the proposed schedule and limits, then change settings, pause, resume or archive it conversationally. Bots still require Hermes to run their schedules. Scheduled runs keep their restricted tools. Defaults for new reviews and bots are conversational too.
- **Saved settings apply to the open connection.** Changing or removing a key takes effect without restarting med-lit. Existing review settings stay unchanged when you change defaults for new reviews. Terminal setup and scripted email/folder arguments remain available.
- **More reliable bot registration.** Bots keep the launch command from the connected server, including development checkouts. Retrying a creation whose job ID was lost recovers the existing routine instead of creating a duplicate.

Live setup and bot-management checks passed with Hermes, Claude Code and Codex, using isolated settings and synthetic credentials. See the [validation record](https://github.com/junhewk/med-lit-mcp/blob/main/docs/validation.md#private-setup-in-claude-code-and-codex--2026-11-09-040).

## What's new in 0.3.0

- **Research modes: from a question to a report.** Ask a research question and `research_next` leads the review step by step, stopping at every decision that is yours: the mode and search settings, the question, the criteria, whether to screen on, and the articles it could not decide.
  - **basic**: titles and abstracts; **full**: also full text and the evidence wiki; **deep**: full mode in rounds. After each round the agent judges whether the evidence answers the question (`record_evaluation`) and, if not, a revised search adds the best new articles, until it is enough or `research.deep_rounds` is reached.
  - **Inclusion and exclusion criteria come with reasons**, each with a code (I1 … E1 …), and every exclusion names the criterion it rests on, so the report counts the reasons for exclusion.
- **A report that answers the question** (`next_report`, `record_report`), written for a reader who did not see the review: a short answer, the evidence by theme, how much to trust it, how the review was done, numbered references and an appendix with the quotations and criteria. Citations and quotations are checked against the stored articles; the description of the search and screening comes from the review's record. Each report gets its own file in `reports/`.
- **Fits Hermes as it works.** Tool schemas are published without `$ref`, so every argument states its type: Hermes passes `$ref` to OpenAI-compatible models unresolved, and the model then sent the search question as a broken string (6 of 20 replayed calls before, 0 of 20 after). The call that ends a screening session returns the next step itself, for an agent that asks the researcher at once.
- **Fixed:** an article stayed in `wiki_tasks` when a worker lowered its page allowance after recording its last page; deep-mode report portions now fit pi's 20 KiB tool results.

Tested on Hermes and pi, interactive and one-shot, in every mode: [research modes test](https://github.com/junhewk/med-lit-mcp/blob/main/docs/validation/research-modes-20261026.md).

## What's new in 0.2.1

- **Install scripts replace the desktop installers.** `scripts/install.sh` (macOS, Linux) and `scripts/install-windows.ps1` (Windows) install and update med-lit for every terminal client, and with `--chatgpt` for ChatGPT desktop. They need [uv](https://docs.astral.sh/uv/getting-started/installation/). The signed macOS `.dmg` and the Windows `Install med-lit.bat` are no longer built. The Claude Desktop `.mcpb` stays.
- `setup --dev` stops with a clear message when uv is not on `PATH`, instead of registering a command that cannot start.

## Documentation

| Topic | |
| --- | --- |
| [Setup](https://github.com/junhewk/evidence-review/blob/main/docs/setup.md) | Installing for each client, manual registration, updating |
| [Configuration](https://github.com/junhewk/evidence-review/blob/main/docs/configuration.md) | Email, keys and environment variables; per-review settings and defaults |
| [Running a review](https://github.com/junhewk/evidence-review/blob/main/docs/workflow.md) | Projects, how search, screening, fetch and wiki work, tools, the viewer |
| [Evidence Review in pi](https://github.com/junhewk/evidence-review/blob/main/docs/pi.md) | Registration, the optional pi package (research policy, scoped workers), recommended settings |
| [Bots](https://github.com/junhewk/evidence-review/blob/main/docs/bots.md) | Keeping a review up to date with Hermes scheduled jobs |
| [The wiki](https://github.com/junhewk/evidence-review/blob/main/docs/wiki.md) | Obsidian, entity types, roles and relationships, Simple Graph Builder |
| [Ontology](https://github.com/junhewk/evidence-review/blob/main/docs/ontology.md) | The full knowledge-graph contract and graph export format |
| [Development](https://github.com/junhewk/evidence-review/blob/main/docs/development.md) | Running from a checkout, tests, compatibility |
| [Installation and release](https://github.com/junhewk/evidence-review/blob/main/docs/installation.md) | The install scripts, the Claude Desktop extension, releasing |
| [Validation](https://github.com/junhewk/evidence-review/blob/main/docs/validation.md) | Platform test records, including the earlier desktop installers |

## License

Evidence Review is licensed under the [PolyForm Noncommercial License 1.0.0](https://github.com/junhewk/evidence-review/blob/main/LICENSE). You may use, modify and share it for any noncommercial purpose, including research, teaching, and use by educational institutions, public research organizations and public health organizations. Commercial use needs a separate license; open an issue to ask. [NOTICE](https://github.com/junhewk/evidence-review/blob/main/NOTICE) records the MIT-licensed origin of the search engine.
