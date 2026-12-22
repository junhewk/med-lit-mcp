/**
 * Research modes: an interactive review from the researcher's question to a report that answers it
 * (research.py).
 *
 * researchNext is the driver. From the project's settings and the run's stored state it returns the
 * next step, with `do` naming the tools to call, so the agent never has to remember where a review
 * stands. Where the researcher decides, the step is a checkpoint (`ask_researcher: true`): the agent
 * shows what the step lists, asks, and stops until the researcher answers. The checkpoints are:
 *
 *     parameters   the mode (basic, full or deep) and the search settings: years, sources, records per source,
 *                  preprints, languages, publication types, how many articles to screen, fetch limit
 *     question     the drafted PICO/PCC question with the settings validate_question applied
 *     criteria     inclusion and exclusion criteria drafted from the approved question, each with the
 *                  reason it follows from the question
 *     screening    after each session of 20, when no max_screened was set: screen on, or stop here
 *     uncertain    articles the agent could not decide: the researcher decides them, or leaves them out
 *
 * basic screens titles and abstracts and reports from the abstracts. full also fetches full text and
 * builds the evidence wiki, and its report can quote the full text. deep runs full mode in rounds, like a
 * bot's runs in one session: after each round the agent judges whether the evidence answers the
 * question (record_evaluation); if not, its revised search adds the best new articles and the round repeats.
 *
 * The report (next_report, record_report) is written by the agent and checked here: every [uid] it
 * cites must be an included article, and every key finding carries a verbatim quote from that
 * article's stored text. The methods section (search, settings, counts, criteria and their reasons,
 * reasons for exclusion) is rendered from the run's record, never written by the model.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { JSONDecodeError, PyFloat, cpCompare } from "./compat/json.ts";
import { exists } from "./compat/paths.ts";
import { IndexError, KeyError, PY_WS, ValueError, deepcopy, pySlice, pyStrip, repr, same, squash, truthy } from "./compat/py.ts";
import { enabledStages } from "./config.ts";
import { cutToFit, encodedSize, fill } from "./limits.ts";
import { containsVerbatim } from "./matching.ts";
import { casefold, isDict, pyInt, pyStr } from "./medsearch/semantics.ts";
import { type Project, getProject, locate, runDir } from "./projects.ts";
import { fetchOrder, isEligible, limitPlan, listRuns, requireSelectionComplete, screeningStopped, summary } from "./runs.ts";
import * as screening from "./screening.ts";
import * as search from "./search.ts";
import { type ResearchSettings, loadSettings, researchDefaults, settingsPath } from "./settings.ts";
import { type Connection, RUN_FILE, atomicText, database, lockedRun, now, readJson, saveRun } from "./store.ts";
import * as triage from "./triage.ts";
import * as wiki from "./wiki.ts";
import { CITATION, GENERATOR } from "./wiki_export.ts";

export const REPORTS = "reports";
export const MODES = {
  basic: "titles and abstracts are screened, and the report is written from the abstracts",
  full: "the included articles' full text is fetched and the evidence wiki built; the report quotes the full text",
  deep: "full mode in rounds: after each round the evidence is judged, and a revised search adds new articles until it is enough",
};
export const FULL_TEXT = ["full", "deep"]; // modes that fetch full text and build the wiki
export const CONFIRMATIONS = ["stop_screening", "leave_uncertain", "keep_fetch_limit"];
export const SHOWN_UNCERTAIN = 30;
export const REPORT_ABSTRACT = 4000;
export const REPORT_ROLES = 20;
export const REPORT_RELATIONS = 10;
export const REPORT_ENTITIES = 12;
export const REPORT_SUMMARY = 300;

export const REPORT_RULES = `\
Write for the researcher who asked, and for a colleague who did not see the review: plain language,
short paragraphs, every abbreviation spelled out on first use. Never write criterion codes (I1, E2),
tool names, run ids or uids in the text: cite a study only as [uid], and the report numbers it [1], [2]
with a reference list.
- Use only the articles next_report returns: no outside knowledge, no studies that are not listed.
- answer: the direct answer in 3-6 sentences, first sentence first: what the studies show on the question,
  then how much evidence there is (how many studies, which designs and settings). If the included studies
  cannot answer the question, say so plainly and say what they do show.
- body: '## ' sections a reader can follow, for example the uses or findings by theme ("## Tools patients
  use before a consultation"), then "## Where the studies agree and differ" and "## What is still unknown".
  Each statement about a study cites it as [uid]; name what a study did (design, size, setting) the first
  time it appears.
- findings: one to three per included study that bears on the question, each with the study's uid, the
  finding in your words, and a quote copied verbatim from that study's text (title, abstract or, in full
  or deep mode, a full-text page read with get_article_page) that shows it. They go in the appendix; a
  finding whose quote is not in the stored text is rejected.
- limitations: what limits this answer that the evidence itself shows, in plain words (few or small
  studies, simulated settings, one country). The report already lists \`limitations_added\`, the limits of
  the search and screening from the review's record: do not repeat them.
- Do not write how the search was done, the criteria or the list of studies: the report adds them from
  the review's record.
- Cite only included studies; record_report rejects any other citation.`;

// ---------------------------------------------------------------------------------------------
// Small Python semantics


const get = (d: any, key: string, fallback: any = null): any => (isDict(d) && Object.hasOwn(d, key) ? d[key] : fallback);
const or = (v: any, fallback: any): any => (truthy(v) ? v : fallback);
function need(d: any, key: string): any {
  if (!isDict(d) || !Object.hasOwn(d, key)) throw new KeyError(key);
  return d[key];
}
/** str(x or "") */
const text = (v: any): string => (truthy(v) ? pyStr(v) : "");
/** str.rstrip(chars) */
function rstrip(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1])) end--;
  return s.slice(0, end);
}
/** str.rstrip() */
const rstripWs = (s: string): string => s.replace(new RegExp(`[${PY_WS}]+$`, "u"), "");
/** A global copy of wiki_export's CITATION, for finditer and sub. */
const citation = (): RegExp => new RegExp(CITATION.source, CITATION.flags.includes("g") ? CITATION.flags : CITATION.flags + "g");
/** {m.group(1) for m in CITATION.finditer(text)}, in order of appearance. */
const cited = (value: string): string[] => [...new Set(Array.from(value.matchAll(citation()), m => m[1]))];
/** sorted(uids, key=lambda uid: (rank is None, rank or 0)) */
function byRank(uids: string[], articles: Record<string, any>): string[] {
  const keyed = uids.map(uid => {
    const rank = get(articles[uid], "rank");
    return { uid, missing: rank === null, rank: truthy(rank) ? Number(rank) : 0 };
  });
  keyed.sort((a, b) => Number(a.missing) - Number(b.missing) || (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  return keyed.map(k => k.uid);
}
/** dict(Counter(values)) in first-seen order; with mostCommon, Counter(values).most_common(). */
function counter(values: string[], mostCommon = false): Record<string, number> {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let entries = [...counts.entries()];
  if (mostCommon) entries = entries.map((e, i) => ({ e, i })).sort((a, b) => b.e[1] - a.e[1] || a.i - b.i).map(x => x.e);
  return Object.fromEntries(entries);
}

// ---------------------------------------------------------------------------------------------
// The driver

async function projectAndRun(name: string | null, runId: string | null): Promise<[Project, string | null]> {
  let project: Project;
  if (runId) {
    [project] = locate(runId);
  } else {
    project = getProject(name);
    const newest = listRuns(project, 100).filter(row => !row.read_only);
    runId = newest.length ? newest[0].run_id : null;
  }
  if (project.mode === "bot") {
    throw new ValueError(
      `'${project.name}' is a bot project: it runs on its schedule (bot_start, bot_next, bot_finish), `
      + "and its reports are in updates/",
    );
  }
  return [project, runId];
}

function research(project: Project): ResearchSettings {
  return loadSettings(project.root).research ?? researchDefaults();
}

function checkpoint(step: string, doText: string, extra: Record<string, any> = {}): Record<string, any> {
  return { step, ask_researcher: true, ...extra, do: doText };
}

function stepOf(step: string, doText: string, extra: Record<string, any> = {}): Record<string, any> {
  return { step, ask_researcher: false, ...extra, do: doText };
}

function parameters(project: Project): Record<string, any> {
  const settings = loadSettings(project.root);
  const searchSettings: Record<string, any> = deepcopy(settings.search);
  return {
    modes: MODES,
    research: deepcopy(settings.research ?? researchDefaults()),
    search: {
      ...searchSettings,
      sources: or(searchSettings.sources, `default: ${search.defaultSources().join(", ")}`),
      years: or(searchSettings.years, "last three years (default)"),
    },
    fetch: deepcopy(settings.fetch),
    file: settingsPath(project.root),
  };
}

function codesWithReasons(manifest: any): Record<string, { criterion: string; reason: string | null }> {
  const reasons = or(get(manifest, "selection_reasons"), {});
  const out: Record<string, { criterion: string; reason: string | null }> = {};
  for (const [code, value] of Object.entries(screening.criterionCodes(get(manifest, "selection_criteria")))) {
    out[code] = { criterion: value, reason: get(reasons, code) };
  }
  return out;
}

async function confirmStep(dir: string, confirm: string, pending: number, uncertain: number): Promise<void> {
  await lockedRun(dir, manifest => {
    const revision = get(manifest, "selection_revision");
    if (revision === null) throw new ValueError("Nothing to confirm yet: set the screening criteria first");
    if (confirm === "stop_screening") {
      if (!pending) throw new ValueError("Every article is screened; there is nothing to stop");
      manifest.screening_stopped = {
        revision, at: now(), unscreened: pending, by: "researcher",
      };
    } else {
      if (!uncertain) throw new ValueError("No uncertain articles are waiting");
      manifest.uncertain_left = { revision, at: now(), count: uncertain };
    }
    saveRun(dir, manifest);
  });
}

/** The researcher's choice to keep the fetch limit, for the articles beyond it now. */
async function keepFetchLimit(dir: string, limit: number | null): Promise<void> {
  await lockedRun(dir, manifest => {
    const over = limitPlan(manifest.articles, fetchOrder(manifest.articles, included(manifest)), limit).over;
    if (!over.length) throw new ValueError("No included article is beyond the project's fetch limit; there is nothing to keep");
    manifest.fetch_limit_kept = { at: now(), limit, left_out: over };
    saveRun(dir, manifest);
  });
}

/** Whether the researcher kept this limit for every article now beyond it (more included asks again). */
function limitKept(manifest: any, limit: number | null, over: string[]): boolean {
  const kept = or(get(manifest, "fetch_limit_kept"), {});
  const leftOut: string[] = or(get(kept, "left_out"), []);
  return same(get(kept, "limit"), limit) && over.every(uid => leftOut.includes(uid));
}

function included(manifest: any): string[] {
  const revision = get(manifest, "selection_revision");
  return Object.entries<any>(manifest.articles).filter(([, item]) => isEligible(item, revision)).map(([uid]) => uid);
}

function includedDigest(manifest: any): string {
  return createHash("sha256").update(included(manifest).sort(cpCompare).join("\n"), "utf8").digest("hex");
}

function reportCurrent(manifest: any, mode: string): boolean {
  const report = or(get(manifest, "report"), {});
  return Boolean(
    truthy(report)
    && same(get(report, "revision"), get(manifest, "selection_revision"))
    && same(get(report, "mode"), mode)
    && same(get(report, "included_sha256"), includedDigest(manifest))
    // The methods and limitations state the screening counts, so more screening dates the report too.
    && same(get(report, "selection", summary(manifest).selection), summary(manifest).selection),
  );
}

/** The next step of an interactive review, from its settings and stored state. */
export async function researchNext(name: string | null = null, runId: string | null = null, confirm: string | null = null): Promise<Record<string, any>> {
  if (confirm !== null && confirm !== undefined && !CONFIRMATIONS.includes(confirm)) {
    throw new ValueError(`confirm must be one of ${CONFIRMATIONS.join(", ")}`);
  }
  const [project, found] = await projectAndRun(name ?? null, runId ?? null);
  runId = found;
  const settings = research(project);
  let base: Record<string, any> = { ...project.summary(), research_mode: settings.mode };
  if (settings.mode === null) {
    return {
      ...base,
      ...checkpoint(
        "parameters",
        (
          "Show the researcher the two modes and these settings in plain words, and ask which mode they "
          + "want and whether to change any setting (years, sources, records per source, preprints, "
          + "languages, publication types, how many articles to screen, fetch limit). Save their choice with "
          + `project_settings(project=${repr(project.name)}, changes={"research.mode": "basic", "full" or "deep", ...}), `
          + `then call research_next(project=${repr(project.name)}).`
        ),
        { parameters: parameters(project) },
      ),
    };
  }
  if (runId === null) {
    return {
      ...base,
      ...checkpoint(
        "question",
        (
          "Draft the search question from the researcher's words (guide('question')) and call "
          + `validate_question(project=${repr(project.name)}, ...). Show the researcher the normalized question, `
          + "sources, date range, settings and every warning or repair, and ask for approval; redraft and "
          + "validate again for any change. Once approved, call start_search(question_id) and then "
          + "research_next(run_id=<its run_id>)."
        ),
        { parameters: parameters(project) },
      ),
    };
  }
  const dir = runDir(runId);
  await lockedRun(dir, async manifest => {
    await search.poll(dir, manifest);
    if (screening.requeueVague(manifest)) saveRun(dir, manifest);
  });
  let manifest = readJson(path.join(dir, RUN_FILE));
  base = { ...base, run_id: runId };
  const status = summary(manifest);
  if (manifest.search_status === "running") {
    return { ...base, ...stepOf("wait", `The search is still running: call resume_search(run_id='${runId}'), then research_next(run_id='${runId}').`) };
  }
  if (manifest.search_status === "failed") {
    return {
      ...base,
      ...stepOf(
        "search_failed",
        `Tell the researcher the search failed (${pyStr(status.search_error)}). Retry with resume_search(run_id='${runId}'), then research_next(run_id='${runId}').`,
      ),
    };
  }
  const searchFacts = Object.fromEntries(
    ["candidates", "records_by_source", "source_failures", "already_known", "skipped_preprints", "skipped_no_identifier"]
      .map(key => [key, status[key]]),
  );
  const revision = get(manifest, "selection_revision");
  if (revision === null) {
    return {
      ...base,
      ...checkpoint(
        "criteria",
        (
          "Report the search results above (every failed source too). Then draft inclusion and exclusion "
          + "criteria from the approved question, and give each the one-line reason it follows from the "
          + "question (codes I1, I2 … for inclusion, E1, E2 … for exclusion, in order). "
          + (
            settings.mode === "deep"
              ? "In deep mode every later round is screened against these same criteria, so draft them from the "
                + "research question itself, not from this round's search terms: a term the researcher narrowed "
                + "for this search (one model name, say) must not become a criterion. "
              : ""
          )
          + "Show them to the "
          + "researcher and ask them to approve or change them. Then call "
          + `set_screening_criteria(run_id='${runId}', include=[...], exclude=[...], reasons={'I1': ..., 'E1': ...}) `
          + `with what they approved, and research_next(run_id='${runId}').`
        ),
        { question: get(readJson(path.join(dir, "question.json")), "question"), search: searchFacts },
      ),
    };
  }
  if (truthy(get(manifest, "candidates"))) {
    // A deep round's search: its new articles wait as candidates until their titles are triaged, and the
    // best research.round_articles are kept (as a bot run keeps its cap).
    const cap = settings.round_articles;
    if (triage.needed(manifest, cap)) {
      return {
        ...base,
        ...stepOf(
          "triage",
          (
            `This round's search found ${Object.keys(manifest.candidates).length} new articles; the best ${cap} by title are `
            + `kept. Call next_triage_batch(run_id='${runId}'), score every title 0-3 as it says, and call `
            + `record_triage_scores(run_id='${runId}', revision=<its revision>, scores=[...]); repeat until `
            + `remaining is 0, then call research_next(run_id='${runId}').`
          ),
          { candidates: Object.keys(manifest.candidates).length, keep: cap },
        ),
      };
    }
    await lockedRun(dir, fresh => {
      triage.selectCandidates(fresh, cap);
      saveRun(dir, fresh);
    });
    manifest = readJson(path.join(dir, RUN_FILE));
  }
  const articles: Record<string, any> = manifest.articles;
  const currentOf = (item: any) => or(get(item, "screening"), {});
  const pending = Object.entries<any>(articles).filter(([, item]) => !same(get(currentOf(item), "revision"), revision)).map(([uid]) => uid);
  const uncertain = Object.entries<any>(articles)
    .filter(([, item]) => same(get(currentOf(item), "revision"), revision) && item.screening.decision === "uncertain")
    .map(([uid]) => uid);
  const deep = settings.mode === "deep";
  if (confirm === "stop_screening" && deep) {
    throw new ValueError("Deep mode screens each round's articles in full; the rounds and round_articles bound it");
  }
  if (confirm === "keep_fetch_limit") {
    await keepFetchLimit(dir, loadSettings(project.root).fetch.limit);
    manifest = readJson(path.join(dir, RUN_FILE));
  } else if (confirm) {
    await confirmStep(dir, confirm, pending.length, uncertain.length);
    manifest = readJson(path.join(dir, RUN_FILE));
  }
  const screened = Object.keys(articles).length - pending.length;
  const criteria = codesWithReasons(manifest);
  const stopped = screeningStopped(manifest);
  // Deep mode ignores max_screened: each round keeps research.round_articles, and every round is screened.
  const cap = deep ? null : settings.max_screened;
  if (truthy(stopped) && (deep || stopped.by !== "researcher") && !(cap && screened >= cap)) {
    await lockedRun(dir, fresh => { // max_screened was raised or removed: screen on
      delete fresh.screening_stopped;
      saveRun(dir, fresh);
    });
    manifest = readJson(path.join(dir, RUN_FILE));
  }
  if (pending.length && !truthy(screeningStopped(manifest))) {
    if (cap && screened >= cap) {
      await lockedRun(dir, fresh => {
        fresh.screening_stopped = {
          revision, at: now(), unscreened: pending.length,
          by: `research.max_screened (${pyStr(settings.max_screened)})`,
        };
        saveRun(dir, fresh);
      });
    } else {
      return { ...base, ...screeningStep(project, runId, manifest, pending, screened, settings, criteria) };
    }
  }
  manifest = readJson(path.join(dir, RUN_FILE));
  const leftOpen = or(get(manifest, "uncertain_left"), {});
  if (uncertain.length && !(same(get(leftOpen, "revision"), revision) && get(leftOpen, "count", 0) >= uncertain.length)) {
    const shown = uncertain.slice(0, SHOWN_UNCERTAIN).map(uid => ({
      uid,
      title: pySlice(pyStr(or(get(articles[uid].record, "title"), uid)), 0, 200),
      reason: pySlice(get(articles[uid].screening, "reason", ""), 0, 300),
    }));
    return {
      ...base,
      ...checkpoint(
        "uncertain",
        (
          `${uncertain.length} articles could not be decided from their title and abstract. Show them with `
          + "their reasons and ask the researcher to decide each: record their decision and reason with "
          + `review_article(run_id='${runId}', uid, decision, reason, criterion=<code for an exclusion>). `
          + "If they choose to leave the rest undecided (they are then left out of the report), call "
          + `research_next(run_id='${runId}', confirm='leave_uncertain'); otherwise call `
          + `research_next(run_id='${runId}') when they are done.`
        ),
        { uncertain: shown, uncertain_total: uncertain.length, criteria },
      ),
    };
  }
  const chosen = included(manifest);
  const selection = summary(manifest).selection;
  const stages: string[] = enabledStages();
  const fullText = FULL_TEXT.includes(settings.mode!) && stages.includes("fetch");
  if (fullText && chosen.length) {
    const current = manifest.articles;
    const limit = loadSettings(project.root).fetch.limit;
    const { queued, over } = limitPlan(current, fetchOrder(current, chosen), limit);
    if (over.length && !limitKept(manifest, limit, over)) {
      return {
        ...base,
        ...checkpoint(
          "fetch_limit",
          (
            `${chosen.length} articles are included, but this review fetches the full text of at most ${limit} `
            + `(fetch.limit), so ${over.length} would be read from the abstract only and left out of the wiki. `
            + "The researcher's own inclusions come first, then the search ranking. Show the researcher the "
            + "articles left out and ask whether to raise the limit. To fetch them, save "
            + `project_settings(project=${repr(project.name)}, changes={"fetch.limit": <at least ${(limit ?? 0) + over.length}, or null for no limit>}) `
            + `and call research_next(run_id='${runId}'); to keep the limit, call `
            + `research_next(run_id='${runId}', confirm='keep_fetch_limit').`
          ),
          {
            included: chosen.length,
            fetch_limit: limit,
            left_out: over.slice(0, SHOWN_UNCERTAIN).map(uid => ({
              uid, title: pySlice(pyStr(or(get(current[uid].record, "title"), uid)), 0, 200),
            })),
            left_out_total: over.length,
          },
        ),
      };
    }
    // Articles beyond a kept limit are still pending until fetch_articles marks them skipped.
    const waiting = queued.length + over.filter(uid => current[uid].fetch === "pending").length;
    if (waiting) {
      return {
        ...base,
        ...stepOf(
          "fetch",
          `Call fetch_articles(run_id='${runId}') until remaining is 0, then research_next(run_id='${runId}'). Report articles that have only an abstract; an open-access PDF of one found elsewhere goes in with add_full_text (guide('fetch')).`,
          { to_fetch: queued.length },
        ),
      };
    }
    if (stages.includes("wiki")) {
      let plan: any;
      try {
        plan = await hooks.workPlan(runId);
      } catch (error) {
        if (!(error instanceof ValueError || error instanceof JSONDecodeError)) throw error;
        plan = { step: "export" };
      }
      if (need(plan, "step") !== "export") {
        return {
          ...base,
          ...stepOf(
            "wiki",
            (
              `Build the evidence wiki: call wiki_tasks(run_id='${runId}') and follow it (give each task to a `
              + "fresh subagent if you can), calling it again until it says export; then call "
              + `export_wiki(project=${repr(project.name)}) and research_next(run_id='${runId}').`
            ),
            { wiki_step: plan.step },
          ),
        };
      }
    }
  }
  if (settings.mode === "deep") {
    const rounds = roundsOf(manifest);
    const current = rounds[rounds.length - 1];
    if (!Object.hasOwn(current, "evaluation")) {
      const left = settings.deep_rounds - current.round;
      return {
        ...base,
        ...stepOf(
          "evaluate",
          (
            `Round ${current.round} of at most ${settings.deep_rounds} is screened`
            + (fullText ? " and its full texts are in the wiki" : "")
            + ". Judge whether the included studies answer the question (guide('evaluation')): call "
            + `next_report(run_id='${runId}') and, while remaining > 0, again with the offset it gives; then call `
            + `record_evaluation(run_id='${runId}', sufficient=..., assessment=..., gaps=[...], adequate=[uids]`
            + (left > 0 ? ", question=<a revised search for the gaps, when not sufficient>" : "")
            + `). Tell the researcher in a line or two what you judged, then call research_next(run_id='${runId}').`
          ),
          { round: current.round, rounds_left: left, included: chosen.length },
        ),
      };
    }
  }
  if (!reportCurrent(manifest, settings.mode!)) {
    const rewrite = truthy(get(manifest, "report"));
    return {
      ...base,
      ...stepOf(
        "report",
        (
          (rewrite ? "The report is out of date (the screening, the included articles or the mode changed): write it again. " : "")
          + `Call next_report(run_id='${runId}') and, while it reports remaining > 0, again with the offset `
          + "it gives, until you have read every included article. Then write the report by its rules and "
          + `save it with record_report(run_id='${runId}', ...); fix and resubmit anything it rejects. Finally `
          + "reply to the researcher with the `message` record_report returns."
        ),
        {
          selection,
          note: fullText || settings.mode === "basic" ? null : "Fetch is not enabled on this server (MED_LIT_STAGES); the report uses abstracts.",
        },
      ),
    };
  }
  const report = manifest.report;
  return {
    ...base,
    ...stepOf(
      "done",
      (
        "The report is written. If you have not yet replied with it, reply with its message; otherwise tell "
        + "the researcher what they can do next: decide uncertain articles (review_article), screen the rest "
        + `(next_screening_batch(run_id='${runId}', new_round=true), then research_next), change the criteria `
        + "(set_screening_criteria with replace=true), switch to full or deep mode (project_settings research.mode) "
        + "for full text and the wiki, or search again with a new question. The report is then written again."
      ),
      { report: need(report, "path"), message: get(report, "message"), selection },
    ),
  };
}

/** A deep review's rounds; the first is the approved search itself. */
function roundsOf(manifest: any): Record<string, any>[] {
  const rounds = or(get(or(get(manifest, "deep"), {}), "rounds"), []);
  return truthy(rounds) ? rounds : [{ round: 1 }];
}

export const EVALUATION_RULES = `\
Judge the included studies against the question, from next_report only.
- sufficient: true when each main part of the question (its population, concept or intervention, and
  setting) is answered by the included studies, or when a further search is unlikely to add studies that
  change the answer. Few studies is not by itself a reason to search again; a part of the question no
  study addresses is.
- assessment: 2-4 plain sentences for the report: what the studies cover, what they leave open, and why
  that is or is not enough. Cite studies as [uid].
- gaps: the parts of the question still unanswered, each in a few words.
- adequate: the uids of the included studies that directly answer the question.
- question (when not sufficient and rounds are left): a revised search aimed at the gaps, drafted by the
  rules of guide('question'): other words for the missing part, a related concept, a narrower or broader
  population. It must differ from the earlier searches. The criteria stay as they are; the new articles
  are screened against them.`;

/**
 * What a question searches for: per component, its groups of terms (case and spacing ignored), as
 * frozensets in Python; here each set is written as its sorted members, so equal sets compare equal.
 */
function terms(question: any): Map<string, string> {
  const group = (g: any): string => {
    const values = [get(g, "text"), ...get(g, "synonyms", [])].filter(t => truthy(t)).map(t => squash(casefold(pyStr(t))));
    return JSON.stringify([...new Set(values)].sort(cpCompare));
  };
  const out = new Map<string, string>();
  for (const [name, block] of Object.entries<any>(or(get(question, "components"), {}))) {
    if (!truthy(block)) continue;
    const groups = (get(or(block, {}), "groups", []) as any[]).map(group);
    out.set(name, JSON.stringify([...new Set(groups)].sort(cpCompare)));
  }
  return out;
}

function sameTerms(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
}

/** Record a deep round's judgment; when the evidence is not enough and rounds are left, search again. */
export async function recordEvaluation(
  runId: string, sufficient: boolean, assessment: string, gaps: string[], adequate: string[],
  question: Record<string, any> | null = null,
): Promise<Record<string, any>> {
  const [project, dir] = locate(runId);
  const settings = research(project);
  if (settings.mode !== "deep") {
    throw new ValueError("record_evaluation is for deep mode; this review is in " + pyStr(settings.mode) + " mode");
  }
  const manifest = readJson(path.join(dir, RUN_FILE));
  requireSelectionComplete(manifest, "the evaluation");
  const rounds = roundsOf(manifest);
  const current = rounds[rounds.length - 1];
  if (Object.hasOwn(current, "evaluation")) {
    throw new ValueError(`Round ${pyStr(current.round)} is already evaluated; call research_next(run_id='${runId}')`);
  }
  const chosen = new Set(included(manifest));
  const unknown = [...new Set(adequate)].filter(uid => !chosen.has(uid)).sort(cpCompare);
  if (unknown.length) throw new ValueError(`adequate lists articles that are not included: ${unknown.join(", ")}`);
  const strays = cited(assessment).filter(uid => !chosen.has(uid)).sort(cpCompare);
  if (strays.length) throw new ValueError(`the assessment cites articles that are not included: ${strays.join(", ")}`);
  const evaluation: Record<string, any> = {
    sufficient, assessment: squash(assessment), gaps: gaps.filter(g => pyStrip(g)).map(squash),
    adequate: [...new Set(adequate)], included: chosen.size, at: now(),
  };
  const left = settings.deep_rounds - current.round;
  const result: Record<string, any> = { run_id: runId, round: current.round, sufficient };
  let launch: Record<string, any> | null = null;
  if (!sufficient && left > 0) {
    if (question === null || question === undefined) {
      throw new ValueError("The evidence is not sufficient and rounds are left: pass question, a revised search for the gaps");
    }
    const checked = await search.validateQuestion(question, null, project);
    const normalized = checked.normalized_question;
    const earlier = [readJson(path.join(dir, "question.json")), ...rounds.filter(r => truthy(get(r, "normalized_question"))).map(r => r.normalized_question)];
    const wanted = terms(normalized);
    if (earlier.some(q => sameTerms(wanted, terms(q)))) {
      throw new ValueError("This search is the same as an earlier round's; revise it for the gaps");
    }
    launch = normalized;
    result.warnings = checked.warnings;
  } else if (!sufficient) {
    evaluation.budget_reached = true;
  }
  await lockedRun(dir, fresh => {
    if (!Object.hasOwn(fresh, "deep")) fresh.deep = {};
    const state = fresh.deep;
    if (!Object.hasOwn(state, "rounds")) state.rounds = [{ round: 1 }];
    const stored = state.rounds;
    stored[stored.length - 1].evaluation = evaluation;
    if (truthy(get(evaluation, "budget_reached"))) stored[stored.length - 1].budget_reached = true;
    saveRun(dir, fresh);
  });
  if (launch === null) {
    result.next = `Call research_next(run_id='${runId}'): the report comes next.`;
    return result;
  }
  const sources = or(get(manifest, "sources"), null) ?? search.defaultSources();
  const status = await search.startUpdate(dir, launch, sources, {
    fromDate: null, perSource: pyInt(get(manifest, "limit_per_source") || 20),
    cap: settings.round_articles, waitSeconds: 30, kind: "deep",
  });
  const started = launch;
  await lockedRun(dir, fresh => {
    const number = get(or(get(fresh, "update"), {}), "number") || get(fresh, "updates", []).length;
    fresh.deep.rounds.push({
      round: current.round + 1, question: get(started, "question"), normalized_question: started,
      update: number, started_at: now(),
    });
    saveRun(dir, fresh);
  });
  return {
    ...result,
    search: Object.fromEntries(["search_status", "search_error", "source_failures"].filter(k => truthy(get(status, k))).map(k => [k, status[k]])),
    next: `Round ${current.round + 1} has started. Call research_next(run_id='${runId}') and follow it.`,
  };
}

function screeningStep(
  project: Project, runId: string, manifest: any, pending: string[], screened: number,
  settings: ResearchSettings, criteria: Record<string, any>,
): Record<string, any> {
  const revision = need(manifest, "selection_revision");
  const session = or(get(manifest, "screening_round"), {});
  const waiting = new Set(pending);
  const left = same(get(session, "revision"), revision) ? (get(session, "uids", []) as string[]).filter(uid => waiting.has(uid)) : null;
  const screen = (extra: string): string => (
    `Repeat next_screening_batch(run_id='${runId}'${extra}) and record_screening_decisions(run_id='${runId}', `
    + "revision=<its revision>, decisions=[...]) until it reports the session complete. Each exclude names the "
    + `criterion it rests on (criterion code). Then call research_next(run_id='${runId}').`
  );
  if (left === null && triage.needed(manifest)) {
    return stepOf(
      "triage",
      (
        `Call next_triage_batch(run_id='${runId}'), score every title 0-3 as it says, and call `
        + `record_triage_scores(run_id='${runId}', revision=<its revision>, scores=[...]); repeat until `
        + `remaining is 0, then call research_next(run_id='${runId}').`
      ),
      { pending: pending.length },
    );
  }
  if (left === null || left.length) return stepOf("screen", screen(""), { pending: pending.length, criteria });
  const counts = summary(manifest).selection;
  if (settings.max_screened || settings.mode === "deep") {
    return stepOf(
      "screen",
      screen(", new_round=true")
      + (settings.max_screened
        ? ` (The researcher set max_screened ${settings.max_screened}; ${screened} are screened.)`
        : " (Deep mode screens each round's articles without asking.)"),
      { pending: pending.length, criteria },
    );
  }
  return checkpoint(
    "screening",
    (
      `This session is screened: tell the researcher the counts (${screened} screened, ${pending.length} not yet, best `
      + "first by title) and ask whether to screen the next 20 or stop. To go on, "
      + screen(", new_round=true")
      + ` To stop, call research_next(run_id='${runId}', confirm='stop_screening'); the report then states how many were not screened.`
    ),
    { selection: counts },
  );
}

// ---------------------------------------------------------------------------------------------
// The report

/** The stored text a finding may quote, and what it is (abstract, full_text, abstract_only). */
function articleText(conn: Connection, uid: string, record: any): [string, string] {
  const row = conn.execute("SELECT full_text, content_type FROM articles WHERE uid=?", [uid]).fetchone();
  const title = text(get(record, "title")), abstract = text(get(record, "abstract"));
  if (row === null) return [`${title}\n${abstract}`, "abstract"];
  return [`${title}\n${abstract}\n${row.full_text}`, row.content_type];
}

function wikiEvidence(conn: Connection, uid: string): Record<string, any> {
  const roles = conn.execute(
    `SELECT e.canonical_name, e.entity_type, m.role, m.mention_text FROM kg_mentions m
               JOIN kg_entities e ON e.id = m.entity_id WHERE m.article_uid=? AND m.role IS NOT NULL
               ORDER BY m.page_index, m.id LIMIT ?`,
    [uid, REPORT_ROLES],
  ).fetchall().map(r => ({ entity: r.canonical_name, type: r.entity_type, role: r.role, mention: r.mention_text }));
  // The two canonical_name columns are named apart here: rows are read by column name.
  const relations = conn.execute(
    `SELECT s.canonical_name AS source_name, r.relationship_type, t.canonical_name AS target_name, v.evidence
               FROM kg_relationship_evidence v JOIN kg_relationships r ON r.id = v.relationship_id
               JOIN kg_entities s ON s.id = r.source_entity_id JOIN kg_entities t ON t.id = r.target_entity_id
               WHERE v.article_uid=? ORDER BY v.page_index LIMIT ?`,
    [uid, REPORT_RELATIONS],
  ).fetchall().map(r => ({ source: r.source_name, relationship: r.relationship_type, target: r.target_name, evidence: r.evidence }));
  return { roles, relationships: relations };
}

function entitySummaries(conn: Connection, uids: string[]): Record<string, any>[] {
  if (!uids.length) return [];
  const marks = uids.map(() => "?").join(",");
  return conn.execute(
    `SELECT e.canonical_name, e.entity_type, COUNT(DISTINCT m.article_uid) AS n, y.summary
                FROM kg_mentions m JOIN kg_entities e ON e.id = m.entity_id JOIN kg_syntheses y ON y.entity_id = e.id
                WHERE m.article_uid IN (${marks}) GROUP BY e.id ORDER BY n DESC, e.canonical_name LIMIT ?`,
    [...uids, REPORT_ENTITIES],
  ).fetchall().map(r => ({ entity: r.canonical_name, type: r.entity_type, sources: r.n, summary: pySlice(r.summary, 0, REPORT_SUMMARY) }));
}

const componentLines = (components: any): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [name, block] of Object.entries<any>(or(components, {}))) {
    if (!truthy(block)) continue;
    out[name] = (get(block, "groups", []) as any[]).map(g => [need(g, "text"), ...get(g, "synonyms", [])].join(" OR "));
  }
  return out;
};

function roundFacts(manifest: any): Record<string, any>[] {
  const updates = new Map<unknown, any>();
  // Python's dict lookup takes 1 and 1.0 as one key.
  const key = (v: unknown) => (v instanceof PyFloat ? v.value : v);
  for (const u of get(manifest, "updates", [])) updates.set(key(get(u, "number")), u);
  return roundsOf(manifest).map(r => {
    const q = or(get(r, "normalized_question"), {});
    const update = or(updates.get(key(get(r, "update"))), {});
    return {
      round: need(r, "round"), question: get(r, "question"),
      components: componentLines(get(q, "components")),
      new_articles: get(update, "new_articles", 0),
      dropped: get(update, "dropped_over_cap", []).length,
      evaluation: get(r, "evaluation"), budget_reached: get(r, "budget_reached", false),
    };
  });
}

/** The facts of the search and screening, from the run's record. */
function methods(project: Project, dir: string, manifest: any, mode: string): Record<string, any> {
  const question = readJson(path.join(dir, "question.json"));
  const revision = get(manifest, "selection_revision");
  const articles: Record<string, any> = manifest.articles;
  const current = Object.values<any>(articles)
    .filter(item => same(get(or(get(item, "screening"), {}), "revision"), revision)).map(item => item.screening);
  const excluded = current.filter(s => s.decision === "exclude");
  const status = summary(manifest);
  return {
    mode,
    question: get(question, "question"),
    framework: get(question, "framework"),
    components: componentLines(get(question, "components")),
    filters: or(get(question, "filters"), {}),
    searched_at: get(manifest, "created_at"),
    sources: get(manifest, "sources"),
    per_source: get(manifest, "limit_per_source"),
    preprint_allow: get(manifest, "preprint_allow"),
    records_by_source: status.records_by_source,
    source_failures: status.source_failures,
    candidates: status.candidates,
    already_known: status.already_known,
    skipped_preprints: status.skipped_preprints,
    skipped_no_identifier: status.skipped_no_identifier,
    criteria: codesWithReasons(manifest),
    screened: current.length,
    by_researcher: current.filter(s => get(s, "method") === "manual").length,
    selection: status.selection,
    screening_stopped: screeningStopped(manifest),
    exclusion_reasons: counter(excluded.map(s => or(get(s, "criterion"), "not stated")), true),
    triaged: Object.values(articles).some(item => triage.score(item, revision) !== null),
    rounds: mode === "deep" ? roundFacts(manifest) : null,
    fetch: FULL_TEXT.includes(mode) ? counter(included(manifest).map(uid => articles[uid].fetch)) : null,
  };
}

/**
 * The question, the methods facts and the included articles' evidence, in portions that fit one result.
 *
 * The first portion includes rules, methods and entity summaries. Compact clients can request the rules again.
 */
export function nextReport(
  runId: string, offset = 0, compact?: { budget: number; abstracts: boolean; rules: boolean },
): Record<string, any> {
  const [project, dir] = locate(runId);
  if (project.mode === "bot") {
    throw new ValueError("A bot project reports each run in updates/; research reports are for interactive projects");
  }
  const mode = research(project).mode || "basic";
  const manifest = readJson(path.join(dir, RUN_FILE));
  requireSelectionComplete(manifest, "the report");
  const chosen = byRank(included(manifest), manifest.articles);
  let taken = 0;
  let response: Record<string, any> = database(project.db, conn => {
    let response: Record<string, any> = { run_id: runId, mode, included_total: chosen.length, offset };
    if (offset === 0) {
      const facts = methods(project, dir, manifest, mode);
      response = {
        ...response,
        question: get(readJson(path.join(dir, "question.json")), "question"),
        rules: REPORT_RULES,
        methods: facts,
        limitations_added: recordLimits(facts),
      };
      if (FULL_TEXT.includes(mode)) response.entities = entitySummaries(conn, chosen);
    } else if (compact) {
      response.rules = compact.rules ? REPORT_RULES : "If report rules are not visible, fetch this portion with rules:true before acting.";
    }
    if (FULL_TEXT.includes(mode)) {
      if (compact) {
        response.columns = {
          roles: ["entity", "type", "role", "mention"],
          relationships: ["source", "relationship", "target", "evidence"],
        };
      }
      response.note = `To quote or check a full-text passage, read it with get_article_page(run_id='${runId}', uid, page).`;
    }
    // Room for the fields added once the portion is known.
    response = { ...response, remaining: chosen.length, next: `Call next_report(run_id='${runId}', offset=${chosen.length}) for the next articles.` };

    const build = (uid: string): Record<string, any> => {
      const item = manifest.articles[uid];
      const record = item.record;
      const [, kind] = articleText(conn, uid, record);
      const authors = or(get(record, "authors"), []);
      let entry: Record<string, any> = {
        uid,
        title: pyStrip(text(get(record, "title"))),
        year: pySlice(text(get(record, "publication_date")), 0, 4) || null,
        journal: get(record, "journal"),
        authors: typeof authors === "string" ? pySlice(authors, 0, 3) : authors.slice(0, 3),
        publication_types: or(get(record, "publication_types"), []),
        text: kind,
        screening: Object.fromEntries(["reason", "evidence", "method"].map(k => [k, get(item.screening, k)])),
        abstract: pySlice(pyStrip(text(get(record, "abstract"))), 0, REPORT_ABSTRACT),
      };
      if (FULL_TEXT.includes(mode) && kind !== "abstract") {
        const pages = conn.execute("SELECT kg_page_count FROM articles WHERE uid=?", [uid]).fetchone();
        const evidence = hooks.wikiEvidence(conn, uid);
        entry = { ...entry, ...evidence, pages: pages ? pages.kg_page_count : null };
        if (compact) {
          for (const [field, columns] of Object.entries<string[]>(response.columns)) {
            entry[field] = evidence[field]?.map((row: Record<string, string>) => columns.map(key => row[key]));
          }
          if (!compact.abstracts && (entry.roles?.length || entry.relationships?.length)) delete entry.abstract;
        }
      }
      return entry;
    };

    const shrink = (item: Record<string, any>, limit: number): Record<string, any> | null => {
      // One article alone is too large: fewer wiki rows first, then a shorter abstract.
      let smaller: Record<string, any> = item;
      for (const keep of [10, 5, 0]) {
        smaller = { ...item, evidence_cut: true };
        for (const key of ["roles", "relationships"]) {
          if (Object.hasOwn(item, key)) smaller[key] = item[key].slice(0, keep);
        }
        if (encodedSize({ ...response, articles: [smaller] }) <= limit) return smaller;
      }
      return cutToFit(response, "articles", { ...smaller, abstract_cut: true }, "abstract", limit);
    };

    [response, taken] = fill(response, "articles", chosen.slice(offset), build, { shrink, compactBudget: compact?.budget });
    return response;
  });
  const remaining = chosen.length - offset - taken;
  response.remaining = remaining;
  response.next = (
    remaining > 0
      ? `Call next_report(run_id='${runId}', offset=${offset + taken}) for the next articles.`
      : `Every included article is listed. Write the report by the rules and call record_report(run_id='${runId}', ...).`
  );
  return response;
}

/** A new file for each report; an earlier report of the same day keeps its file (as bot updates do). */
export function reportPath(project: Project, runId: string): string {
  const folder = path.join(project.root, REPORTS), stem = `${now().slice(0, 10)} ${pySlice(runId, 0, 8)}`;
  let target = path.join(folder, `${stem}.md`), number = 2;
  while (exists(target)) {
    target = path.join(folder, `${stem}-${number}.md`);
    number += 1;
  }
  return target;
}

const cell = (value: any): string => squash(text(value)).replaceAll("|", "\\|");

const n = (count: number, word: string, plural: string | null = null): string => `${count} ${count === 1 ? word : plural || word + "s"}`;

const was = (count: number): string => (count === 1 ? "was" : "were");

/** The limits the review's record shows, in plain words; the report adds them itself, so the agent need not. */
export function recordLimits(facts: Record<string, any>): string[] {
  const selection = facts.selection, stopped = facts.screening_stopped, notes: string[] = [];
  if (facts.mode === "basic") {
    notes.push("The answer rests on the studies' abstracts; their full texts were not read.");
  } else {
    const fetched = or(get(facts, "fetch"), {});
    const abstractOnly = get(fetched, "abstract_only", 0) + get(fetched, "failed", 0) + get(fetched, "pending", 0);
    if (abstractOnly) {
      notes.push(`${n(abstractOnly, "included study", "included studies")} had no openly available full text and ${was(abstractOnly)} read from the abstract only.`);
    }
    if (truthy(get(fetched, "skipped"))) {
      notes.push(`${n(fetched.skipped, "included study", "included studies")} ${was(fetched.skipped)} beyond the full-text limit set for this review and read from the abstract only.`);
    }
  }
  if (truthy(stopped) && selection.pending) {
    notes.push(`Screening stopped before the end: ${n(selection.pending, "lower-ranked article")} ${was(selection.pending)} not checked, and some may be relevant.`);
  }
  if (selection.uncertain) {
    notes.push(`${n(selection.uncertain, "article")} could not be judged from the abstract and ${selection.uncertain === 1 ? "is" : "are"} not part of this answer.`);
  }
  if (truthy(facts.source_failures)) {
    notes.push("Some sources could not be searched: " + Object.keys(facts.source_failures).map(sourceName).join(", ") + ".");
  }
  const sources = (or(facts.sources, []) as string[]).length;
  notes.push(
    `Only the first ${pyStr(facts.per_source)} records from each of the ${n(sources, "source")} were taken, so the studies `
    + "here are a sample of the literature, not all of it.",
  );
  const rounds = get(facts, "rounds");
  if (truthy(rounds) && truthy(get(rounds[rounds.length - 1], "budget_reached"))) {
    notes.push("The review stopped at its round limit before the evidence was judged sufficient.");
  }
  notes.push("This is not a systematic review: the studies' risk of bias and the certainty of the evidence were not assessed.");
  return notes;
}

export const SOURCE_NAMES: Record<string, string> = {
  pubmed: "PubMed", pmc: "PubMed Central", openalex: "OpenAlex", "semantic-scholar": "Semantic Scholar",
  scopus: "Scopus", europepmc: "Europe PMC",
};
const sourceName = (s: string): string => (Object.hasOwn(SOURCE_NAMES, s) ? SOURCE_NAMES[s] : s);
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
  "November", "December"];

/** '2026-10-26…' as '26 October 2026'. */
function day(value: any): string {
  const date = pySlice(text(value), 0, 10);
  const parts = date.split("-");
  let year: number, month: number, dayOfMonth: number;
  try {
    if (parts.length !== 3) throw new ValueError("not enough values to unpack");
    [year, month, dayOfMonth] = parts.map(part => pyInt(part));
  } catch (error) {
    if (error instanceof ValueError) return date;
    throw error;
  }
  const name = MONTHS.at(month - 1);
  if (name === undefined || month - 1 < -MONTHS.length) throw new IndexError("tuple index out of range");
  return `${dayOfMonth} ${name} ${year}`;
}

function and(items: string[]): string {
  return items.length === 1 ? items[0] : items.length ? items.slice(0, -1).join(", ") + " and " + items[items.length - 1] : "";
}

/** Reference numbers by first citation; included studies nobody cited follow in search-rank order. */
function numbering(manifest: any, texts: string[]): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const value of texts) {
    for (const match of value.matchAll(citation())) if (!numbers.has(match[1])) numbers.set(match[1], numbers.size + 1);
  }
  for (const uid of byRank(included(manifest), manifest.articles)) if (!numbers.has(uid)) numbers.set(uid, numbers.size + 1);
  return numbers;
}

const ADJACENT = new RegExp(`\\]([${PY_WS}]*)\\[(?=\\p{Nd})`, "gu");

/** [uid] → [n]; adjacent citations merge into one bracket ([1, 3]). */
function cite(value: string, numbers: Map<string, number>): string {
  const replaced = value.replace(citation(), (whole: string, uid: string) => (numbers.has(uid) ? `[${numbers.get(uid)}]` : whole));
  return replaced.replace(ADJACENT, ", ");
}

function reference(item: any, uid: string): string {
  const record = need(item, "record");
  const authors = or(get(record, "authors"), []);
  const who = truthy(authors) ? `${pyStr(authors[0])}${authors.length > 1 ? " et al." : ""}` : "Anonymous";
  const year = pySlice(text(get(record, "publication_date")), 0, 4) || "n.d.";
  const title = rstrip(squash(pyStr(or(get(record, "title"), uid))), ".");
  const journal = rstrip(pyStrip(or(get(record, "journal"), "")), ".");
  const doi = get(record, "doi");
  const link = or(get(item, "source_url"), null) || or(get(record, "url"), null) || (truthy(doi) ? `https://doi.org/${pyStr(doi)}` : "");
  return `${who} (${year}). ${title}.` + (journal ? ` *${journal}*.` : "") + (link ? ` ${pyStr(link)}` : "") + ` \`${uid}\``;
}

/** The methods as a few plain sentences, from the run's record. */
function howDone(facts: Record<string, any>, manifest: any): string[] {
  const filters = facts.filters, selection = facts.selection, stopped = facts.screening_stopped;
  const sources = and((or(facts.sources, []) as string[]).map(sourceName));
  const since = truthy(get(filters, "from_date")) ? `published from ${day(filters.from_date)}` : "published in the last three years";
  const until = truthy(get(filters, "to_date")) ? ` to ${day(filters.to_date)}` : "";
  const extra: string[] = [];
  if (truthy(get(filters, "languages"))) extra.push("in " + and(filters.languages));
  if (truthy(get(filters, "publication_types"))) extra.push("of type " + and(filters.publication_types));
  const searchText = (
    `We searched ${sources} on ${day(facts.searched_at)} for articles ${since}${until}`
    + (extra.length ? ", " + extra.join(", ") : "")
    + `, taking up to ${pyStr(facts.per_source)} records from each source`
    + (truthy(facts.preprint_allow) ? "" : " and leaving out preprints") + "."
  );
  const rounds: Record<string, any>[] = or(get(facts, "rounds"), []);
  const later = rounds.slice(1).reduce((sum, r) => sum + r.new_articles, 0);
  let found = ` This found ${facts.candidates - later} distinct articles`;
  found += facts.already_known ? ` (another ${facts.already_known} were already known from an earlier search).` : ".";
  const paragraphs = [searchText + found];
  if (rounds.length > 1) {
    const added = rounds.slice(1).map(r => (
      `round ${pyStr(r.round)} added ${r.new_articles} with a revised search`
      + (truthy(get(r, "dropped")) ? ` (the best ${r.new_articles} of ${r.new_articles + r.dropped} new articles by title)` : "")
    )).join("; ");
    paragraphs.push(
      `The review ran in ${rounds.length} rounds. After each round we judged whether the included studies answered `
      + `the question, and searched again where they did not: ${added}.`,
    );
  }
  let screeningText = facts.triaged
    ? "Two-step screening followed. The titles were first ranked by how likely each study meets the eligibility "
      + `criteria; then the titles and abstracts of ${selection.pending ? "the " + facts.screened + " best-ranked" : "all " + facts.screened} `
      + `articles were checked against the criteria (listed in the appendix). ${selection.include} met them and `
      + `${selection.exclude} did not`
    : `The titles and abstracts of ${facts.screened} articles were checked against the eligibility criteria `
      + `(listed in the appendix). ${selection.include} met them and ${selection.exclude} did not`;
  if (selection.uncertain) screeningText += `; ${selection.uncertain} could not be decided from the abstract and are left out`;
  screeningText += ".";
  if (truthy(stopped) && selection.pending) {
    screeningText += ` Screening stopped there, so ${selection.pending} lower-ranked articles were not checked.`;
  }
  if (facts.by_researcher) {
    screeningText += ` The researcher decided ${n(facts.by_researcher, "article")} that the abstract alone did not settle.`;
  }
  paragraphs.push(screeningText);
  const fetched = or(get(facts, "fetch"), {});
  if (truthy(fetched)) {
    const full = get(fetched, "full_text", 0);
    paragraphs.push(
      `We then read the full text of the included studies where it was openly available (${full} of `
      + `${selection.include}); the others were read from their abstracts. Statements were extracted from `
      + "the text into the project's evidence wiki.",
    );
  }
  paragraphs.push("Every quotation in this report was checked word for word against the stored text of its study.");
  return paragraphs;
}

/** str.capitalize() */
const capitalize = (s: string): string => {
  const chars = Array.from(s);
  return chars.length ? chars[0].toUpperCase() + chars.slice(1).join("").toLowerCase() : s;
};

function appendix(facts: Record<string, any>, numbers: Map<string, number>, findings: Record<string, string>[]): string[] {
  const lines = ["## Appendix", ""];
  const numberOf = (uid: string): number => {
    if (!numbers.has(uid)) throw new KeyError(uid);
    return numbers.get(uid)!;
  };
  if (findings.length) {
    lines.push("### Key findings and their quotations", "");
    lines.push(...findings.map(f => `- **[${numberOf(f.uid)}]** ${squash(f.finding)}  \n  > ${f.quote}`));
    lines.push("");
  }
  const criteria = facts.criteria;
  lines.push("### Eligibility criteria", "", "| | Criterion | Why |", "|---|---|---|");
  lines.push(...Object.entries<any>(criteria).map(([code, c]) => `| ${code.startsWith("I") ? "Include" : "Exclude"} | ${cell(c.criterion)} | ${cell(c.reason || "—")} |`));
  lines.push("");
  if (truthy(facts.exclusion_reasons)) {
    lines.push("### Why articles were excluded", "");
    for (const [code, count] of Object.entries<number>(facts.exclusion_reasons)) {
      const value = rstrip(text(get(get(criteria, code, {}), "criterion")), ". ");
      const label = value ? (code.startsWith("I") ? `Did not meet: ${value}` : value) : "Reason not recorded";
      lines.push(`- ${label}: ${count}`);
    }
    lines.push("");
  }
  lines.push("### Search", "", `- Question (${pyStr(facts.framework)}): ${pyStr(facts.question)}`);
  lines.push(...Object.entries<string[]>(facts.components).map(([name, groups]) => `- ${capitalize(name)}: ` + groups.map(g => `(${g})`).join(" AND ")));
  for (const r of (or(get(facts, "rounds"), []) as Record<string, any>[]).slice(1)) {
    lines.push(`- Round ${pyStr(r.round)} search: ${pyStr(r.question)}`);
    lines.push(...Object.entries<string[]>(or(get(r, "components"), {})).map(([name, groups]) => `  - ${capitalize(name)}: ` + groups.map(g => `(${g})`).join(" AND ")));
  }
  lines.push("- Records by source: " + (Object.entries<any>(facts.records_by_source).map(([s, count]) => `${sourceName(s)} ${pyStr(count)}`).join(", ") || "none"));
  if (truthy(facts.source_failures)) {
    lines.push("- Sources that failed: " + Object.entries<any>(facts.source_failures).map(([s, e]) => `${sourceName(s)} (${pyStr(e)})`).join(", "));
  }
  if (facts.skipped_preprints || facts.skipped_no_identifier) {
    lines.push(`- Left out: ${facts.skipped_preprints} preprints, ${facts.skipped_no_identifier} without a DOI or PMID`);
  }
  return lines;
}

interface ReportContent { answer: string; body: string; findings: Record<string, string>[]; limitations: string[] }

function render(project: Project, manifest: any, facts: Record<string, any>, content: ReportContent): string {
  const { answer, body, findings, limitations } = content;
  const articles = manifest.articles;
  const selection = facts.selection;
  const numbers = numbering(manifest, [answer, body, ...findings.map(f => `[${f.uid}]`)]);
  const how: Record<string, string> = { basic: "titles and abstracts", full: "full texts where available", deep: "full texts where available, in rounds" };
  if (!Object.hasOwn(how, facts.mode)) throw new KeyError(facts.mode);
  const lines = [
    "---", GENERATOR, "type: research-report", `run_id: ${pyStr(need(manifest, "run_id"))}`, `mode: ${facts.mode}`,
    `date: ${now().slice(0, 10)}`, `included: ${selection.include}`, "---", "",
    `# ${pyStr(facts.question)}`, "",
    (
      `*A literature review (${facts.mode} mode: ${how[facts.mode]}), ${day(now())}. `
      + `${selection.include} of ${facts.screened} screened articles met the criteria.*`
    ),
    "",
    "## In short", "", cite(pyStrip(answer), numbers), "",
  ];
  if (pyStrip(body)) lines.push(cite(pyStrip(body), numbers), "");
  const rounds = or(get(facts, "rounds"), [{}]);
  const evaluation = get(rounds[rounds.length - 1], "evaluation");
  if (truthy(evaluation)) {
    lines.push("## Is the evidence enough?", "", cite(evaluation.assessment, numbers), "");
    if (truthy(get(evaluation, "gaps"))) lines.push(...evaluation.gaps.map((g: string) => `- Still open: ${cite(g, numbers)}`), "");
  }
  lines.push("## How much to trust this", "", ...[...limitations, ...recordLimits(facts)].map(note => `- ${cite(note, numbers)}`), "");
  lines.push("## How this review was done", "", ...howDone(facts, manifest).flatMap(paragraph => [paragraph, ""]));
  lines.push("## References", "");
  lines.push(...[...numbers.entries()].sort((a, b) => a[1] - b[1]).filter(([uid]) => Object.hasOwn(articles, uid))
    .map(([uid, number]) => `${number}. ${reference(articles[uid], uid)}`));
  lines.push("");
  lines.push(...appendix(facts, numbers, findings));
  return rstripWs(lines.join("\n")) + "\n";
}

function message(facts: Record<string, any>, answer: string, numbers: Map<string, number>, target: string): string {
  const selection = facts.selection;
  const counts = (
    `${selection.include} of ${facts.screened} screened articles met the criteria`
    + (selection.pending ? ` (${selection.pending} were not screened)` : "")
    + `; ${facts.candidates} were found in ${and((or(facts.sources, []) as string[]).map(sourceName))}.`
  );
  return `${cite(pyStrip(answer), numbers)}\n\n${counts}\n\nThe full report, with references: ${target}`;
}

/** Write the run's current report again from its stored content, in the current format. */
export function renderReport(runId: string): string {
  const [project, dir] = locate(runId);
  const manifest = readJson(path.join(dir, RUN_FILE));
  const report = or(get(manifest, "report"), {});
  const content = get(report, "content");
  if (!truthy(content)) throw new ValueError("This report was saved before its content was stored; write it again with record_report");
  const facts = methods(project, dir, manifest, need(report, "mode"));
  const stored = pyStr(need(report, "path"));
  const target = path.isAbsolute(stored) ? stored : path.join(project.root, stored);
  atomicText(target, render(project, manifest, facts, content));
  return target;
}

/** Check the report's citations and quotes, render it with the methods, and save it under reports/. */
export async function recordReport(
  runId: string, answer: string, body: string, findings: Record<string, string>[], limitations: string[],
): Promise<Record<string, any>> {
  const [project, dir] = locate(runId);
  if (project.mode === "bot") throw new ValueError("A bot project reports each run in updates/");
  const mode = research(project).mode || "basic";
  const manifest = readJson(path.join(dir, RUN_FILE));
  requireSelectionComplete(manifest, "the report");
  const chosen = new Set(included(manifest));
  const problems: string[] = [];
  const citedUids = cited(`${answer}\n${body}`);
  problems.push(...citedUids.filter(uid => !chosen.has(uid)).sort(cpCompare).map(uid => `[${uid}] is not an included article of this run`));
  if (chosen.size && !citedUids.length) problems.push("the answer and body cite no included article; cite each study as [uid]");
  const checked: Record<string, string>[] = [];
  database(project.db, conn => {
    findings.forEach((finding, index) => {
      const number = index + 1;
      const uid = need(finding, "uid");
      if (!chosen.has(uid)) {
        problems.push(`finding ${number}: ${uid} is not an included article`);
        return;
      }
      const [stored] = articleText(conn, uid, manifest.articles[uid].record);
      if (!containsVerbatim(stored, need(finding, "quote"))) {
        problems.push(`finding ${number} (${uid}): the quote is not in the article's stored text; copy it verbatim`);
        return;
      }
      checked.push({ ...finding, quote: squash(finding.quote) });
    });
  });
  if (problems.length) return { saved: false, problems, note: "Nothing was saved. Fix these and call record_report again." };
  const facts = methods(project, dir, manifest, mode);
  const target = reportPath(project, runId);
  const content: ReportContent = { answer, body, findings: checked, limitations };
  atomicText(target, render(project, manifest, facts, content));
  const numbers = numbering(manifest, [answer, body, ...checked.map(f => `[${f.uid}]`)]);
  const reply = message(facts, answer, numbers, target);
  const relative = path.relative(project.root, target);
  await lockedRun(dir, fresh => {
    if (truthy(get(fresh, "report"))) {
      if (!Object.hasOwn(fresh, "report_history")) fresh.report_history = [];
      fresh.report_history.push(fresh.report);
    }
    fresh.report = {
      path: relative, written_at: now(), mode, revision: get(fresh, "selection_revision"),
      included_sha256: includedDigest(fresh), selection: summary(fresh).selection,
      findings: checked.length, message: reply, content,
    };
    saveRun(dir, fresh);
  });
  return {
    saved: true, path: target, findings: checked.length, message: reply,
    next: "Reply to the researcher with `message`.",
  };
}

export function reportBrief(manifest: any): Record<string, any> | null {
  const report = get(manifest, "report");
  return truthy(report) ? Object.fromEntries(["path", "written_at", "mode"].map(k => [k, get(report, k)])) : null;
}

/** Functions tests replace (Python's unittest.mock.patch targets). */
export const hooks = {
  /** research._wiki_evidence */
  wikiEvidence,
  /** wiki.work_plan, as research calls it */
  workPlan: (runId: string): any => wiki.workPlan(runId),
};
