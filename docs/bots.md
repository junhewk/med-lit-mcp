# Bots: keep a review up to date (Hermes)

A **bot project** re-runs a search you have already tried, on a schedule, and adds what is new: it screens new articles, fetches the included ones, extracts them into the wiki and updates the entity pages their evidence changes. Bots run as Hermes scheduled jobs. You can configure them from Hermes, Claude Code or Codex chat; Hermes must be installed on the machine running Evidence Review to schedule and run them.

## Creating a bot

**Before you start,** run a normal review in your agent at least up to screening criteria (search, then "Screen it. Include … Exclude …"). A bot copies that search's question and criteria, so you begin from something you have seen work. In a normal Hermes, Claude Code or Codex chat, ask:

> Keep this review updated every Monday at 9 AM. Name it SDM watch and screen at most five new articles per run.

Your agent lists eligible reviews with `bot_sources` and previews the question, criteria, local schedule
and limits with `create_bot`. After you approve the proposal, it creates the bot project and real
Hermes routine. Creating a routine does not run a review immediately. You can also use the terminal:

```bash
npx -y evidence-review@0.6.1 setup bot
```

Setup lists the searches that have screening criteria and asks which one to keep running, a name, daily or weekly and at what time, and the per-run limits. It then:
- creates the bot project, which starts empty and holds only what the bot finds from now on;
- creates the Hermes profile `medlitbot` once, shared by all bots. It starts as a copy of your current Hermes profile (model included), but its scheduled runs and its chats get only the Evidence Review tools and subagents, and its Evidence Review server sees only bot projects;
- adds one scheduled job per bot. Several bots are fine; setup suggests start times 30 minutes apart so they do not share your model at once.

To run a bot now instead of waiting for its time, answer yes to setup's last question, or run `hermes -p medlitbot cron run <job id>` (the job id is printed by setup and listed by `hermes -p medlitbot cron list`). Either way the run happens in that terminal and takes as long as a scheduled run, so keep the terminal open until it prints its result.

## Bots in Hermes Desktop

In Hermes Desktop v1.0.4, open **Chats → Agents → med-lit bot** to read reports or ask about a review. In the older layout, open **Bots → med-lit bot**. If you renamed or restyled the profile, setup keeps your changes.

Open **Routines** to see the schedules. Each project has a routine named `[bot:medlitbot] <project name>` with its own question, criteria and schedule. The CLI calls the shared profile `medlitbot` and the report destination `bot-chat`. To get reports somewhere else, such as Telegram, run `hermes -p medlitbot cron edit <job id> --deliver telegram`; `setup bot --edit` keeps the destination you set. Each posted report costs one model turn. A silent run posts nothing.

Try asking “How did SDM watch's last run go?” The bot's chat has the same restricted tools as a scheduled run. Use a normal researcher chat to change a project or decide uncertain articles. The bot cannot ask another agent to do that for you. Scheduled jobs run while Hermes Desktop is open or a Hermes gateway is running.

## Each run

- searches articles published in the look-back window (90 days by default, open-ended because journals date issues ahead) and takes in only articles new to the project. The agent scores their titles 0–3, and the run keeps the best-scored `max_new_articles` (5 by default, at most 20: one screening session), search rank breaking ties. Articles over the cap are not marked as seen, so later runs pick them up while they are still in the window;
- screens them against the frozen criteria, fetches and extracts the included ones, and writes every entity page these articles make due (entities with at least `wiki.min_sources` source articles): new pages first, then updates with the new evidence. A run's size is therefore set by `max_new_articles`;
- finishes all the work its articles bring, however long it takes. Two runs of the same bot never overlap. If a run stops before finishing (the agent ends early, or the machine sleeps), the next run continues its unfinished work and its report includes the stopped run's articles, decisions and pages;
- excludes articles with no DOI, PMID or PMCID and lists them in the report; ask for one in a normal chat to add it;
- writes a report to `updates/<date>.md` in the project folder and replies with the same text, which Hermes posts to the med-lit bot's chat and saves under `~/.hermes/profiles/medlitbot/cron/output/<job id>/`. A run that found nothing stays silent and writes no report.

**Choosing `max_new_articles`.** A run's length follows from its cap, not from the window: the articles it takes in decide how many pages are extracted and how many entity pages fall due. With a local model, a test bot's run of 5 new articles (3 included) took 33 minutes, and a run of 20 (11 included, starting from an empty wiki) took about 2 hours: roughly 3 minutes per extracted article page and 1–2 minutes per entity page written. A new bot's first window usually holds a backlog: 125–129 matching articles in the tests' 90 days. The cap works through it a run at a time, best-triaged first, and the report lists how many are waiting. A small cap keeps each run short; change it with `setup bot --edit`. The few lowest-scored articles may leave the 90-day window before a run reaches them.

**Uncertain articles wait for you.** The bot never decides them; the report lists them with the bot's reasons. Open the bot project in a normal chat ("show the uncertain articles in SDM watch") and decide them with `review_article`; the next run fetches and adds the ones you include.

## Changing a bot

In a normal Hermes, Claude Code or Codex chat, ask “Change SDM watch to daily at 8:30, ten articles per run”, “Pause SDM
watch”, “Resume it” or “Archive it”. `manage_bot` previews the change and applies it after approval,
updating both the saved review state and the Hermes routine. It also versions question and criteria
changes. A bot that is currently running must finish before its review configuration can change.
Archiving keeps the review folder, wiki and history.

In a terminal, run `npx -y evidence-review@0.6.1 setup bot --edit "SDM watch"`. For a scheduled bot, this updates the shared profile's pinned server version and the project's job instructions before opening the menu. Choose **7. done** to leave the schedule and review settings unchanged.

| Change | What happens |
|---|---|
| Schedule; caps, look-back, records per source | Applies from the next run. |
| Screening criteria (opens your editor) | A new criteria revision. The next runs re-screen everything collected, 20 per run; articles that become excludes are withdrawn from the wiki, and the entity pages that cited them are updated to drop them. |
| Search question (copied from another search, or edited) | A new question version. The next run searches again from the bot's start date with it; known articles are skipped. |
| Pause or resume | Pauses or resumes the Hermes job. |
| Archive | Removes the schedule. The folder, wiki, reports and history stay; delete the folder yourself if you no longer want it. |

Every question and criteria version is kept in `.med-lit/bot.json`. Bot changes use `manage_bot` in
a normal researcher chat. The restricted `medlitbot` profile and its scheduled runs have no settings
or bot-management tools; those operations also reject calls made with `MED_LIT_SCOPE=bot`.

## Bot settings

| Bot setting | Default | Meaning |
|---|---|---|
| `bot.lookback_days` | 90 | Publication-date window of each run. |
| `bot.max_new_articles` | 5 | Articles screened per run, 1–20 (one screening session); the best-triaged are kept and the rest wait for later runs. |
| `bot.max_syntheses` | 100 | Safety limit on entity pages written or updated in one run, for exceptional events such as a criteria change. Normally every due page is written; pages over the limit wait for the next run. |
| `search.per_source` | 100 | Records requested per source. A bot sees new articles only among these, so the report warns when a source had more matches. |

Set your own defaults for new bots under `"bot"` in `defaults.json` (see [Defaults for new projects](configuration.md#defaults-for-new-projects)).

## Notes

- The agent is handed one step at a time: a triage batch, a screening batch, a fetch, or a single wiki task to give to a subagent. A wiki task that comes back three times without progress ends the run instead of looping. The job's instructions tell the agent to mark a run as failed in Hermes when it cannot go on.
- Scheduled jobs need a Hermes build from 28 September 2026 or later. On older builds every scheduled job fails at start (`No module named 'ruamel'`, visible in `hermes -p medlitbot cron runs`); run `hermes update` and `hermes gateway restart`.
- Report names and the look-back window use the machine's local date.
- To change the shared model, open the settings for **med-lit bot** under **Chats → Agents**, or run `hermes -p medlitbot model`. In the older **Bots** view, right-click **med-lit bot** and select **Edit Profile**.
- Check **Routines** or run `hermes -p medlitbot cron list` to see schedules. When only Desktop is running, the CLI may warn that the gateway scheduler is unavailable even though Desktop runs the jobs. Use `hermes -p medlitbot cron runs <job id>` for past runs.
- An [OpenAlex key](https://openalex.org/settings/api) is worth adding for bots: without one, OpenAlex may refuse searches when it is busy.
- Europe PMC cannot be searched by a bot.
- After updating Evidence Review, open each bot once with `setup bot --edit` (see [Updating](setup.md#updating)).
