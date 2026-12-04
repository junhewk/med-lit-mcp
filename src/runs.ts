/** Run summaries, listings, and shared stage preconditions (runs.py). */
import path from "node:path";
import { cpCompare } from "./compat/json.ts";
import { globChildFiles } from "./compat/paths.ts";
import { KeyError, ValueError, pySlice, truthy } from "./compat/py.ts";
import { enabledStages } from "./config.ts";
import { type Project, runDir } from "./projects.ts";
import { RUN_FILE, questionText, readJson } from "./store.ts";

export const FETCH_STATES = ["pending", "full_text", "abstract_only", "failed", "skipped"];
export const WIKI_STATES = ["pending", "kg_complete", "complete", "no_entities", "failed"];

/** (item.get("screening") or {}) */
const screeningOf = (item: any): any => (truthy(item.screening) ? item.screening : {});
/** manifest.get(key) with Python's None for a missing key. */
const get = (d: any, key: string, fallback: any = null): any => (Object.hasOwn(d, key) ? d[key] : fallback);

export function isEligible(item: any, revision: number | null): boolean {
  const screening = screeningOf(item);
  return revision !== null && revision !== undefined && get(screening, "revision") === revision && get(screening, "decision") === "include";
}

/**
 * Included articles in fetch order: the researcher's own inclusions (review_article) first, then the
 * search's relevance ranking, so a fetch limit keeps what the researcher chose.
 */
export function fetchOrder(articles: Record<string, any>, uids: string[]): string[] {
  const key = (uid: string): [number, number, number] => {
    const item = articles[uid];
    const rank = get(item, "rank");
    return [get(screeningOf(item), "method") === "manual" ? 0 : 1, rank === null ? 1 : 0, truthy(rank) ? Number(rank) : 0];
  };
  return uids
    .map(uid => ({ uid, key: key(uid) }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2])
    .map(entry => entry.uid);
}

/**
 * What a fetch limit allows, for included articles in fetch order. `queued` may be fetched now: those
 * waiting, and those a lower limit skipped that a raised one lets in. `over` lie beyond the limit.
 */
export function limitPlan(
  articles: Record<string, any>, ordered: string[], limit: number | null | undefined,
): { queued: string[]; over: string[] } {
  const waiting = ordered.filter(uid => ["pending", "skipped"].includes(articles[uid].fetch));
  if (limit === null || limit === undefined) return { queued: waiting, over: [] };
  const room = Math.max(0, limit - (ordered.length - waiting.length));
  return { queued: waiting.slice(0, room), over: waiting.slice(room) };
}

export function summary(manifest: any): Record<string, any> {
  const articles = manifest.articles;
  if (articles === undefined) throw new KeyError("articles");
  const revision = get(manifest, "selection_revision");
  const items: any[] = Object.values(articles);
  const screened = items.map(screeningOf).filter(s => get(s, "revision") === revision && revision !== null);
  const selection: Record<string, number> = {};
  for (const status of ["include", "exclude", "uncertain"]) selection[status] = screened.filter(e => get(e, "decision") === status).length;
  selection.pending = items.length - screened.length;
  const count = (key: string, state: string) => items.filter(item => item[key] === state).length;
  const wiki: Record<string, number> = Object.fromEntries(WIKI_STATES.map(state => [state, count("wiki", state)]));
  // wiki.full_text_only: abstract-only articles the wiki leaves out (shown only when there are any).
  if (count("wiki", "skipped")) wiki.skipped = count("wiki", "skipped");
  return {
    run_id: need(manifest, "run_id"),
    search_status: need(manifest, "search_status"),
    search_error: get(manifest, "search_error"),
    candidates: items.length,
    selection_revision: revision,
    selection_criteria: get(manifest, "selection_criteria"),
    selection,
    screening_stopped: screeningStopped(manifest),
    source_failures: get(manifest, "source_failures", {}),
    records_by_source: get(manifest, "records_by_source", {}),
    records_filtered_by_source: get(manifest, "records_filtered_by_source", {}),
    already_known: Object.keys(get(manifest, "already_known", {})).length,
    skipped_preprints: get(manifest, "skipped_preprints", []).length,
    skipped_no_identifier: get(manifest, "skipped_no_identifier", []).length,
    fetch: Object.fromEntries(FETCH_STATES.map(state => [state, count("fetch", state)])),
    wiki,
  };
}

/** manifest[key]: a missing key is a KeyError, which list_runs skips. */
function need(d: any, key: string): any {
  if (!Object.hasOwn(d, key)) throw new KeyError(key);
  return d[key];
}

/** The researcher's stop of screening at the current revision (the rest stay unscreened), if any. */
export function screeningStopped(manifest: any): any {
  const stopped = truthy(get(manifest, "screening_stopped")) ? manifest.screening_stopped : {};
  const revision = get(manifest, "selection_revision");
  return revision !== null && get(stopped, "revision") === revision ? stopped : null;
}

export function requireSelectionComplete(manifest: any, stage: string): number {
  if (manifest.search_status !== "complete") throw new ValueError(`Search must complete before ${stage}`);
  const revision = get(manifest, "selection_revision");
  if (revision === null) throw new ValueError(`Set screening criteria and screen articles before ${stage}`);
  const pending = Object.values<any>(manifest.articles).filter(item => get(screeningOf(item), "revision") !== revision).length;
  if (pending && !screeningStopped(manifest)) {
    throw new ValueError(
      `Screening is not finished (${pending} pending): continue with next_screening_batch(new_round=true), `
      + `or, in a research review where the researcher chose to stop here, call research_next(run_id='${manifest.run_id}', `
      + "confirm='stop_screening') first",
    );
  }
  return revision;
}

export function selectedUids(manifest: any, uids: string[] | null | undefined): string[] {
  const revision = get(manifest, "selection_revision");
  const articles = manifest.articles;
  if (!uids || !uids.length) {
    const chosen = Object.entries<any>(articles).filter(([, item]) => isEligible(item, revision)).map(([uid]) => uid);
    if (!chosen.length) throw new ValueError("No included articles; review uncertain decisions with review_article");
    return chosen;
  }
  const unknown = [...new Set(uids)].filter(uid => !Object.hasOwn(articles, uid)).sort(cpCompare);
  if (unknown.length) throw new ValueError(`Unknown article IDs: ${unknown.join(", ")}`);
  const rejected = uids.filter(uid => !isEligible(articles[uid], revision));
  if (rejected.length) throw new ValueError(`Articles are not included in the current selection: ${rejected.join(", ")}`);
  return [...new Set(uids)];
}

export function listRuns(project: Project, limit = 20): Record<string, any>[] {
  const values: Record<string, any>[] = [];
  for (const file of globChildFiles(project.runs, RUN_FILE)) {
    let manifest: any, item: Record<string, any>;
    try {
      manifest = readJson(file);
      item = summary(manifest);
    } catch {
      continue; // OSError, KeyError, ValueError, JSONDecodeError
    }
    values.push({
      run_id: item.run_id,
      created_at: get(manifest, "created_at"),
      question: questionText(path.dirname(file)),
      search_status: item.search_status,
      candidates: item.candidates,
      selection: item.selection,
      read_only: get(manifest, "schema_version") !== 1,
    });
  }
  // sort(key=created_at or "", reverse=True) is stable: equal keys keep their order.
  const keyed = values.map((value, index) => ({ value, index, key: (value.created_at || "") as string }));
  keyed.sort((a, b) => cpCompare(b.key, a.key) || a.index - b.index);
  return keyed.map(k => k.value).slice(0, limit);
}

export function loadManifest(runId: string): any {
  return readJson(path.join(runDir(runId), RUN_FILE));
}

export function listArticles(runId: string, options: {
  decision?: string | null; fetch?: string | null; wiki?: string | null; uids?: string[] | null; offset?: number; limit?: number;
} = {}): Record<string, any> {
  const { decision = null, fetch = null, wiki = null, uids = null, offset = 0, limit = 50 } = options;
  const manifest = loadManifest(runId);
  const revision = get(manifest, "selection_revision");
  const wanted = new Set(uids ?? []);
  const rows: Record<string, any>[] = [];
  for (const [uid, item] of Object.entries<any>(manifest.articles)) {
    const screening = screeningOf(item);
    const current = get(screening, "revision") === revision ? screening : {};
    if (wanted.size && !wanted.has(uid)) continue;
    if (decision && (get(current, "decision") || "pending") !== decision) continue;
    if (fetch && item.fetch !== fetch) continue;
    if (wiki && item.wiki !== wiki) continue;
    const record = item.record;
    const date = get(record, "publication_date");
    rows.push({
      uid,
      title: get(record, "title"),
      year: pySlice(String(truthy(date) ? date : ""), 0, 4) || null,
      screening: truthy(current) ? current : null,
      fetch: item.fetch,
      fetch_method: get(item, "fetch_method"),
      source_url: get(item, "source_url") || get(record, "url"),
      wiki: item.wiki,
      error: get(item, "error"),
    });
  }
  return { run_id: runId, total: rows.length, offset, items: rows.slice(offset, offset + limit) };
}

export function nextSteps(manifest: any): string[] {
  const item = summary(manifest);
  const selection = item.selection;
  if (item.search_status === "running") return ["resume_search to check on the running search"];
  if (item.search_status === "failed") return ["resume_search to retry the failed search"];
  if (item.selection_revision === null) return ["set_screening_criteria once the researcher states inclusion/exclusion criteria"];
  if (selection.pending && !item.screening_stopped) return ["next_screening_batch / record_screening_decisions until pending is 0"];
  const steps: string[] = [];
  if (selection.uncertain) steps.push("review_article for uncertain articles, with the researcher's decision");
  if (item.fetch.pending && selection.include && enabledStages().includes("fetch")) steps.push("fetch_articles for included articles");
  const fetched = item.fetch.full_text + item.fetch.abstract_only;
  if (!truthy(get(manifest, "report"))) steps.push("next_report / record_report to write the report answering the question");
  if (!enabledStages().includes("wiki")) return steps.length ? steps : ["nothing further is required"];
  if (fetched && item.wiki.pending) steps.push("wiki_tasks to build the wiki");
  if (item.wiki.kg_complete) steps.push("wiki_tasks to write entity pages");
  return steps.length ? steps : ["export_wiki, or nothing further is required"];
}
