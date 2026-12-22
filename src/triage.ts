/**
 * Rank articles by the agent's reading of their titles, so each session screens the most promising 20
 * (triage.py).
 *
 * Search ranking matches words, so it cannot see what a concept does in a study (continuous glucose
 * monitoring as the intervention, or only as a measurement), and that is what decides inclusion. Before
 * screening, the agent scores every title 0-3 against the question and criteria; screening then takes
 * the best-scored articles, 20 per session, ties broken by the search's relevance rank.
 *
 * A bot triages its new articles while they are still candidates, then keeps the best-scored ones up to
 * its cap; an interactive run triages its unscreened articles.
 */
import fs from "node:fs";
import path from "node:path";
import { KeyError, ValueError, same, squash, truthy } from "./compat/py.ts";
import { fill } from "./limits.ts";
import { isDict, pyInt, pyStr } from "./medsearch/semantics.ts";
import { runDir } from "./projects.ts";
import { MAX_SESSION } from "./settings.ts";
import { lockedRun, now, readJson, saveRun } from "./store.ts";

export const SESSION_SIZE = MAX_SESSION; // articles screened per session (a bot run, or one interactive round)
/** {3: …, 2: …, 1: …, 0: …}: a Map keeps Python's key order (a JS object would list 0 first). */
export const SCALE = new Map<number, string>([
  [3, "clearly meets the criteria"],
  [2, "probably meets them"],
  [1, "related topic, but probably does not meet them"],
  [0, "unrelated"],
]);
export const INSTRUCTIONS = (
  "Score each title alone, without an abstract, for how likely its article meets the criteria, on "
  + "the scale given. Judge what the study is about, not shared words: a study that only uses the "
  + "intervention as a measuring tool is unrelated to a question about the intervention. Score every "
  + "item, then submit the scores with record_triage_scores."
);

const get = (d: any, key: string, fallback: any = null): any => (isDict(d) && Object.hasOwn(d, key) ? d[key] : fallback);
const or = (v: any, fallback: any): any => (truthy(v) ? v : fallback);

/** A bot update's candidates while they wait for its cap, otherwise the unscreened articles. */
function pool(manifest: any): Record<string, any> {
  if (truthy(get(manifest, "candidates"))) return manifest.candidates;
  const revision = get(manifest, "selection_revision");
  return Object.fromEntries(
    Object.entries<any>(manifest.articles).filter(([, item]) => !same(get(or(get(item, "screening"), {}), "revision"), revision)),
  );
}

export function score(item: any, revision: number | null): number | null {
  const triage = or(get(item, "triage"), {});
  return same(get(triage, "revision"), revision) ? get(triage, "score") : null;
}

/** Best triage score first (untriaged last), then the search's relevance rank. */
export function orderKey(item: any, revision: number | null): [number, number] {
  const value = score(item, revision);
  const rank = get(item, "rank");
  return [-(value !== null ? value : -1), rank !== null ? rank : Infinity];
}

/** Compare two order keys as Python compares tuples. */
export function compareKeys(a: readonly any[], b: readonly any[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return a.length - b.length;
}

/** sorted(uids, key=lambda uid: order_key(items[uid], revision)) */
export function byOrder(uids: string[], items: Record<string, any>, revision: number | null): string[] {
  const keyed = uids.map(uid => ({ uid, key: orderKey(items[uid], revision) }));
  keyed.sort((x, y) => compareKeys(x.key, y.key));
  return keyed.map(k => k.uid);
}

export function untriaged(manifest: any): string[] {
  const revision = get(manifest, "selection_revision");
  return Object.entries(pool(manifest)).filter(([, item]) => score(item, revision) === null).map(([uid]) => uid);
}

/** Triage decides the order only when more articles wait than one session takes. */
export function needed(manifest: any, size: number = SESSION_SIZE): boolean {
  return Object.keys(pool(manifest)).length > size && untriaged(manifest).length > 0;
}

export async function nextBatch(runId: string, compactBudget?: number): Promise<Record<string, any>> {
  const dir = runDir(runId);
  return lockedRun(dir, manifest => {
    const revision = get(manifest, "selection_revision");
    if (revision === null) throw new ValueError("Set screening criteria first with set_screening_criteria");
    const items = pool(manifest);
    const waiting = byOrder(untriaged(manifest), items, revision);
    const questionFile = path.join(dir, "question.json");
    const question = fs.existsSync(questionFile) ? get(readJson(questionFile), "question") : null;
    if (!Object.hasOwn(manifest, "selection_criteria")) throw new KeyError("selection_criteria");
    const response: Record<string, any> = {
      run_id: runId,
      revision,
      question,
      criteria: manifest.selection_criteria,
      scale: SCALE,
      instructions: INSTRUCTIONS,
      items: [],
      remaining: waiting.length,
    };
    const build = (uid: string) => {
      const title = get(items[uid].record, "title");
      return { uid, title: squash(truthy(title) ? pyStr(title) : "") || "(no title)" };
    };
    return fill(response, "items", waiting, build, { compactBudget })[0];
  }, { write: false });
}

export async function recordScores(runId: string, revision: number, scores: Record<string, any>[]): Promise<Record<string, any>> {
  const dir = runDir(runId);
  return lockedRun(dir, manifest => {
    if (!same(revision, get(manifest, "selection_revision"))) {
      throw new ValueError(`Criteria are at revision ${pyStr(get(manifest, "selection_revision"))}; call next_triage_batch again`);
    }
    const items = pool(manifest);
    let recorded = 0;
    const rejected: Record<string, any>[] = [];
    for (const entry of scores) {
      if (!Object.hasOwn(entry, "uid")) throw new KeyError("uid");
      const item = Object.hasOwn(items, entry.uid) ? items[entry.uid] : null;
      if (item === null || item === undefined) {
        rejected.push({ uid: entry.uid, error: "not waiting for triage" });
        continue;
      }
      if (!Object.hasOwn(entry, "score")) throw new KeyError("score");
      item.triage = { score: pyInt(entry.score), revision, at: now() };
      recorded += 1;
    }
    saveRun(dir, manifest);
    return { run_id: runId, recorded, rejected, remaining: untriaged(manifest).length };
  });
}

/** Keep a bot update's best-triaged candidates up to its cap; the rest are reported and may be found again. */
export function selectCandidates(manifest: any, cap: number): number {
  const candidates: Record<string, any> = Object.hasOwn(manifest, "candidates") ? manifest.candidates : {};
  delete manifest.candidates;
  const revision = get(manifest, "selection_revision");
  const ordered = byOrder(Object.keys(candidates), candidates, revision);
  const kept = ordered.slice(0, cap), dropped = ordered.slice(cap);
  for (const uid of kept) {
    const entry = candidates[uid];
    manifest.articles[uid] = {
      record: entry.record, fetch: "pending", wiki: "pending", rank: get(entry, "rank"),
      added_in_update: entry.update, ...(Object.hasOwn(entry, "triage") ? { triage: entry.triage } : {}),
    };
  }
  const numbers = Object.keys(candidates).map(uid => candidates[uid].update);
  for (const update of get(manifest, "updates", [])) {
    if (numbers.some(number => same(number, get(update, "number")))) {
      update.new_articles = kept.filter(uid => same(candidates[uid].update, update.number)).length;
      update.dropped_over_cap = dropped.filter(uid => same(candidates[uid].update, update.number));
    }
  }
  return kept.length;
}
