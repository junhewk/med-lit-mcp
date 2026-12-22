/** Agent-driven, auditable title/abstract screening (screening.py). */
import { cpCompare } from "./compat/json.ts";
import { KeyError, ValueError, pyLen, pySlice, pySplit, pyStrip, repr, same, squash, truthy } from "./compat/py.ts";
import { cutToFit, fill } from "./limits.ts";
import { containsVerbatim } from "./matching.ts";
import { casefold, isDict, pyInt, pyStr } from "./medsearch/semantics.ts";
import { locate, runDir } from "./projects.ts";
import { summary } from "./runs.ts";
import { loadSettings } from "./settings.ts";
import { lockedRun, now, saveRun } from "./store.ts";
import * as triage from "./triage.ts";

export const VALID_DECISIONS = ["include", "exclude", "uncertain"];
export const ABSTRACT_LIMIT = 6000;
// Clients cap one tool result (pi at 20 KiB, Hermes at 50,000 characters), so a batch stops when the
// encoded response would pass limits.responseBytes(), however many items were asked for (limits.ts).
export const ABSTRACT_CUT_NOTE = "This record alone exceeds the size limit for one tool result; the abstract was cut at a word boundary.";
export const MAX_CORRECTIONS = 1;
export const INSTRUCTIONS = (
  "Screen each item using only its title and abstract against the criteria. A clear inclusion "
  + "match is include; a clear exclusion match is exclude; missing or ambiguous information is "
  + "uncertain. Never infer unavailable facts. For include/exclude, evidence must be an exact "
  + "short quote from the title or abstract. For uncertain, the reason must name the criterion "
  + "that cannot be judged and what the title/abstract leaves open (e.g. 'does not say whether the "
  + "virtual patient uses a large language model'), never just 'ambiguous'. For exclude, criterion "
  + "is the code of the criterion the decision rests on: an exclusion criterion it meets (E1) or an "
  + "inclusion criterion it fails (I2). Submit all items with record_screening_decisions using this revision."
);

const get = (d: any, key: string, fallback: any = null): any => (isDict(d) && Object.hasOwn(d, key) ? d[key] : fallback);
const or = (v: any, fallback: any): any => (truthy(v) ? v : fallback);
function need(d: any, key: string): any {
  if (!isDict(d) || !Object.hasOwn(d, key)) throw new KeyError(key);
  return d[key];
}
/** str(x or "") */
const text = (v: any): string => (truthy(v) ? pyStr(v) : "");

/** I1, I2 … for the inclusion criteria and E1, E2 … for the exclusion criteria, in their order. */
export function criterionCodes(criteria: Record<string, string[]> | null | undefined): Record<string, string> {
  const given = or(criteria, {});
  const codes: Record<string, string> = {};
  for (const [key, prefix] of [["include", "I"], ["exclude", "E"]]) {
    (or(get(given, key), []) as string[]).forEach((value, index) => { codes[`${prefix}${index + 1}`] = value; });
  }
  return codes;
}

/** The research mode (basic, full, deep) of the run's project, null when no mode is chosen. */
export function researchMode(runId: string): string | null {
  const research = loadSettings(locate(runId)[0].root).research;
  return research ? research.mode : null;
}

export function normalizeCriteria(include: string[], exclude: string[]): { include: string[]; exclude: string[] } {
  const criteria = {
    include: include.filter(x => pyStrip(x)).map(squash),
    exclude: exclude.filter(x => pyStrip(x)).map(squash),
  };
  if (!criteria.include.length && !criteria.exclude.length) throw new ValueError("Provide at least one inclusion or exclusion criterion");
  return criteria;
}

// Words that say a decision is hard without saying why.
export const GENERIC_REASON_WORDS = new Set(
  ["a", "an", "and", "are", "as", "be", "borderline", "by", "case", "check", "could", "decide", "decision", "for", "further", "human", "in", "insufficient", "is", "it", "manual", "may", "might", "more", "need", "needed", "needs", "not", "of", "or", "possibly", "record", "relevant", "requires", "required", "researcher", "review", "reviewer", "should", "sure", "the", "this", "to", "unclear", "uncertain", "ambiguous", "ambiguity", "whether", "article", "study", "paper", "information", "clear"],
);

/** str.isalnum() of one character: letters, and digits and numerals of any script. */
const ALNUM = /^[\p{L}\p{N}]$/u;

function specific(reason: string): boolean {
  const spaced = Array.from(casefold(reason), c => (ALNUM.test(c) ? c : " ")).join("");
  const words = pySplit(spaced).filter(w => pyLen(w) > 2);
  return words.filter(w => !GENERIC_REASON_WORDS.has(w)).length >= 3;
}

/** Send unspecific uncertain reasons back to screening (recorded before the check existed). */
export function requeueVague(manifest: any): number {
  const revision = get(manifest, "selection_revision");
  let requeued = 0;
  for (const item of Object.values<any>(manifest.articles)) {
    const screening = or(get(item, "screening"), {});
    if (
      same(get(screening, "revision"), revision)
      && get(screening, "method") === "agent"
      && get(screening, "decision") === "uncertain"
      && !Object.hasOwn(screening, "validation_error")
      && !specific(or(get(screening, "reason"), ""))
    ) {
      const popped = item.screening;
      delete item.screening;
      if (!Object.hasOwn(item, "screening_history")) item.screening_history = [];
      item.screening_history.push({ ...popped, requeued: "reason not specific" });
      requeued += 1;
    }
  }
  return requeued;
}

/** Return why a decision cannot be accepted as stated, or null. */
export function validateDecision(
  decision: string, reason: string, evidence: string, title: string, abstract: string,
  { criterion = "", codes = null, needsCriterion = false }: { criterion?: string; codes?: Record<string, string> | null; needsCriterion?: boolean } = {},
): string | null {
  if (!VALID_DECISIONS.includes(decision)) return "decision must be include, exclude, or uncertain";
  if (!pyStrip(reason)) return "reason is empty";
  if (criterion && !Object.hasOwn(codes ?? {}, criterion)) {
    return `criterion ${repr(criterion)} is not one of the criteria (${Object.keys(codes ?? {}).join(", ") || "none"})`;
  }
  if (decision === "exclude" && needsCriterion && !criterion) {
    return "exclude needs the criterion it rests on: an exclusion code (E1) or a failed inclusion code (I1)";
  }
  if (decision === "uncertain" && !specific(reason)) {
    return (
      "the reason must name the criterion that cannot be judged and what the title/abstract "
      + "leaves open, not just that the case is ambiguous"
    );
  }
  if (decision !== "uncertain") {
    if (!pyStrip(evidence)) return "include/exclude needs an evidence quote";
    if (!containsVerbatim(`${title}\n${abstract}`, evidence)) return "evidence is not a verbatim quote from the title or abstract";
  }
  return null;
}

function checkReasons(criteria: Record<string, string[]>, reasons: Record<string, string> | null | undefined, required: boolean): Record<string, string> {
  const codes = criterionCodes(criteria);
  const cleaned: Record<string, string> = {};
  for (const [code, value] of Object.entries(or(reasons, {}) as Record<string, string>)) {
    if (pyStrip(value)) cleaned[pyStrip(code).toUpperCase()] = squash(value);
  }
  const unknown = Object.keys(cleaned).filter(code => !Object.hasOwn(codes, code)).sort(cpCompare);
  if (unknown.length) {
    throw new ValueError(`reasons name unknown criteria ${unknown.join(", ")}; the codes are ${Object.keys(codes).join(", ")}`);
  }
  const missing = Object.keys(codes).filter(code => !Object.hasOwn(cleaned, code));
  if (required && missing.length) {
    throw new ValueError(
      "Give each criterion the reason it follows from the question (reasons={code: reason}); missing: "
      + missing.map(code => `${code} (${codes[code]})`).join(", "),
    );
  }
  return cleaned;
}

/** Save criteria; a research project needs a reason for each one (reasons keyed I1 … E1 …). */
export async function setCriteria(
  runId: string, include: string[], exclude: string[],
  { replace = false, reasons = null }: { replace?: boolean; reasons?: Record<string, string> | null } = {},
): Promise<Record<string, any>> {
  const criteria = normalizeCriteria(include, exclude);
  const checked = checkReasons(criteria, reasons, researchMode(runId) !== null);
  const dir = runDir(runId);
  return lockedRun(dir, manifest => {
    if (need(manifest, "search_status") !== "complete") throw new ValueError("Search must complete before screening");
    const current = get(manifest, "selection_criteria");
    const changed = !same(current, criteria);
    if (current !== null && changed && !replace) {
      throw new ValueError(
        "Criteria differ from the current revision; pass replace=true to start a new "
        + "revision (every article is screened again)",
      );
    }
    if (changed) {
      const revision = pyInt(get(manifest, "selection_revision") || 0) + 1;
      manifest.selection_revision = revision;
      manifest.selection_criteria = criteria;
      if (!Object.hasOwn(manifest, "selection_history")) manifest.selection_history = [];
      manifest.selection_history.push({ revision, criteria, created_at: now() });
      for (const item of Object.values<any>(manifest.articles)) {
        if (Object.hasOwn(item, "screening")) {
          if (!Object.hasOwn(item, "screening_history")) item.screening_history = [];
          item.screening_history.push(item.screening);
          delete item.screening;
        }
      }
    }
    // Reasons belong to their revision: new criteria drop the old ones; the same criteria may gain them.
    const reasonsChanged = (changed || truthy(checked)) && !same(get(manifest, "selection_reasons", {}), checked);
    if (reasonsChanged) {
      manifest.selection_reasons = checked;
      if (truthy(get(manifest, "selection_history"))) manifest.selection_history[manifest.selection_history.length - 1].reasons = checked;
    }
    if (changed || reasonsChanged) saveRun(dir, manifest);
    const result = summary(manifest);
    return {
      run_id: runId,
      revision: need(manifest, "selection_revision"),
      criteria,
      codes: criterionCodes(criteria),
      reasons: or(get(manifest, "selection_reasons"), {}),
      changed,
      rescreen_required: changed && current !== null,
      pending: result.selection.pending,
    };
  });
}

/** Unscreened articles; one with no title or abstract is marked uncertain for the researcher instead. */
function pendingArticles(manifest: any, revision: number): [string[], boolean] {
  const pending: string[] = [];
  let changed = false;
  for (const [uid, item] of Object.entries<any>(manifest.articles)) {
    if (same(get(or(get(item, "screening"), {}), "revision"), revision)) continue;
    const record = need(item, "record");
    if (!pyStrip(text(get(record, "title"))) && !pyStrip(text(get(record, "abstract")))) {
      item.screening = {
        decision: "uncertain",
        reason: "Search result has no title or abstract; review required",
        evidence: "",
        revision,
        method: "system",
        reviewed_at: now(),
      };
      changed = true;
      continue;
    }
    pending.push(uid);
  }
  return [pending, changed];
}

/** Unscreened articles of the current session, or null when no session is open at this revision. */
function sessionLeft(manifest: any, revision: number, pending: string[]): string[] | null {
  const session = get(manifest, "screening_round");
  if (!truthy(session) || !same(get(session, "revision"), revision)) return null;
  const waiting = new Set(pending);
  return (need(session, "uids") as string[]).filter(uid => waiting.has(uid));
}

/** Start a session with the best-triaged SESSION_SIZE unscreened articles; false when triage must come first. */
export function openSession(manifest: any, revision: number, pending: string[], key: string | null = null): boolean {
  if (triage.needed(manifest)) return false;
  const ordered = triage.byOrder(pending, manifest.articles, revision);
  manifest.screening_round = {
    revision, uids: ordered.slice(0, triage.SESSION_SIZE), started_at: now(), key,
  };
  return true;
}

/** Open the session of one bot run (key) if it has none; reports whether triage must come first. */
export async function prepareSession(dir: string, key: string): Promise<Record<string, any>> {
  return lockedRun(dir, manifest => {
    const revision = get(manifest, "selection_revision");
    let [pending, changed] = pendingArticles(manifest, revision);
    let left = sessionLeft(manifest, revision, pending);
    let needsTriage = false;
    if (pending.length && (left === null || get(or(get(manifest, "screening_round"), {}), "key") !== key)) {
      if (openSession(manifest, revision, pending, key)) {
        changed = true;
        left = sessionLeft(manifest, revision, pending);
      } else {
        needsTriage = true;
      }
    }
    if (changed) saveRun(dir, manifest);
    return { triage: needsTriage, pending: pending.length, left: (left ?? []).length };
  });
}

/**
 * In a research review, a screened session ends with the review's next step itself, as research_next
 * would return it (counts, the checkpoint question, what to call for each answer). An agent that asks
 * the researcher straight away, as Hermes does, then asks from the server's facts.
 */
async function withNextStep(runId: string, result: Record<string, any>): Promise<Record<string, any>> {
  const { researchNext } = await import("./research.ts");
  result.next_step = await researchNext(null, runId);
  result.next = (
    "The session is screened. next_step is the review's next step (the same as research_next): follow it; "
    + "if it has ask_researcher=true, ask the researcher what it lists and stop."
  );
  return result;
}

export async function nextBatch(
  runId: string, batchSize = 10, options: { newRound?: boolean; compactBudget?: number } = {},
): Promise<Record<string, any>> {
  let result = await nextBatchInner(runId, batchSize, options);
  if (truthy(get(result, "session_complete")) && researchMode(runId)) result = await withNextStep(runId, result);
  return result;
}

async function nextBatchInner(
  runId: string, batchSize: number, { newRound = false, compactBudget }: { newRound?: boolean; compactBudget?: number },
): Promise<Record<string, any>> {
  const dir = runDir(runId);
  return lockedRun(dir, manifest => {
    const revision = get(manifest, "selection_revision");
    if (revision === null) throw new ValueError("Set screening criteria first with set_screening_criteria");
    let changed = requeueVague(manifest) > 0;
    if (newRound && same(get(or(get(manifest, "screening_stopped"), {}), "revision"), revision)) {
      delete manifest.screening_stopped; // the researcher asked to screen on after stopping
      changed = true;
    }
    const [pending, marked] = pendingArticles(manifest, revision);
    changed = changed || marked;
    let left = sessionLeft(manifest, revision, pending);
    const base = {
      run_id: runId, revision, criteria: need(manifest, "selection_criteria"),
      criterion_codes: criterionCodes(manifest.selection_criteria),
    };
    if (pending.length && !truthy(left)) {
      if (left !== null && !newRound) {
        if (changed) saveRun(dir, manifest);
        const done = `This session's ${manifest.screening_round.uids.length} articles are screened. `;
        return {
          ...base,
          items: [],
          remaining: pending.length,
          session_complete: true,
          message: researchMode(runId)
            ? done + "Follow next_step."
            : done + `Report them to the researcher and stop; ${pending.length} articles wait for later `
              + "sessions, which start with next_screening_batch(new_round=true) when the researcher asks.",
        };
      }
      if (!openSession(manifest, revision, pending)) {
        if (changed) saveRun(dir, manifest);
        return {
          ...base,
          items: [],
          remaining: pending.length,
          triage_needed: true,
          message: (
            `${pending.length} articles wait and a session screens ${triage.SESSION_SIZE}: rank them first. `
            + "Repeat next_triage_batch and record_triage_scores until remaining is 0, then call "
            + "next_screening_batch again."
          ),
        };
      }
      changed = true;
      left = sessionLeft(manifest, revision, pending) ?? [];
    }
    let response: Record<string, any> = {
      ...base,
      instructions: INSTRUCTIONS,
      items: [],
      session_left: (left ?? []).length,
      remaining: pending.length,
    };

    const build = (uid: string): Record<string, any> => {
      const record = manifest.articles[uid].record;
      const abstract = pyStrip(text(get(record, "abstract")));
      return {
        uid,
        title: pyStrip(text(get(record, "title"))),
        abstract: pySlice(abstract, 0, ABSTRACT_LIMIT),
        abstract_truncated: pyLen(abstract) > ABSTRACT_LIMIT,
        journal: get(record, "journal"),
        year: pySlice(text(get(record, "publication_date")), 0, 4) || null,
        publication_types: or(get(record, "publication_types"), []),
      };
    };

    const shrink = (item: Record<string, any>, limit: number): Record<string, any> | null => {
      // One record alone is over the size limit: send the start of its abstract and say so.
      // A quote from the delivered part is still verbatim.
      const flagged = { ...item, abstract_truncated: true, abstract_cut: ABSTRACT_CUT_NOTE };
      return cutToFit(response, "items", flagged, "abstract", limit);
    };

    [response] = fill(response, "items", (left ?? []).slice(0, batchSize), build, { shrink, compactBudget });
    if (changed) saveRun(dir, manifest);
    return response;
  });
}

export async function recordDecisions(
  runId: string, revision: number, decisions: Record<string, any>[], { client = null }: { client?: string | null } = {},
): Promise<Record<string, any>> {
  let result = await recordDecisionsInner(runId, revision, decisions, { client });
  const done = result.session_done;
  delete result.session_done;
  if (done) result = await withNextStep(runId, result);
  return result;
}

async function recordDecisionsInner(
  runId: string, revision: number, decisions: Record<string, any>[], { client = null }: { client?: string | null } = {},
): Promise<Record<string, any>> {
  const dir = runDir(runId);
  const needsCriterion = researchMode(runId) !== null;
  return lockedRun(dir, manifest => {
    const currentRevision = get(manifest, "selection_revision");
    const codes = criterionCodes(get(manifest, "selection_criteria"));
    if (!same(revision, currentRevision)) {
      throw new ValueError(`Criteria are at revision ${pyStr(currentRevision)}; call next_screening_batch again`);
    }
    const recorded: string[] = [], downgraded: Record<string, any>[] = [], rejected: Record<string, any>[] = [];
    for (const entry of decisions) {
      const uid = need(entry, "uid");
      const item = get(manifest.articles, uid);
      if (item === null) {
        rejected.push({ uid, error: "unknown article ID" });
        continue;
      }
      const previous = or(get(item, "screening"), {});
      let corrections = 0;
      if (same(get(previous, "revision"), revision)) {
        if (!truthy(get(previous, "validation_error")) || get(previous, "corrections", 0) >= MAX_CORRECTIONS) {
          rejected.push({ uid, error: "already recorded; use review_article for the researcher's decision" });
          continue;
        }
        corrections = get(previous, "corrections", 0) + 1;
      }
      const record = need(item, "record");
      const decision = need(entry, "decision");
      const reason = squash(text(get(entry, "reason")));
      const evidence = squash(text(get(entry, "evidence")));
      const criterion = pyStrip(text(get(entry, "criterion"))).toUpperCase();
      const error = validateDecision(
        decision, reason, evidence, text(get(record, "title")), text(get(record, "abstract")),
        { criterion, codes, needsCriterion },
      );
      const screening: Record<string, any> = {
        decision: error === null ? decision : "uncertain",
        reason: pySlice(reason, 0, 1000) || "No reason given",
        evidence: error === null ? pySlice(evidence, 0, 500) : "",
        revision,
        method: "agent",
        client,
        reviewed_at: now(),
      };
      if (criterion && error === null) screening.criterion = criterion;
      if (corrections) screening.corrections = corrections;
      if (error !== null) {
        Object.assign(screening, { validation_error: error, original_decision: decision, original_evidence: pySlice(evidence, 0, 500) });
        downgraded.push({ uid, original_decision: decision, error });
      }
      if (truthy(previous)) {
        if (!Object.hasOwn(item, "screening_history")) item.screening_history = [];
        item.screening_history.push(previous);
      }
      item.screening = screening;
      recorded.push(uid);
    }
    saveRun(dir, manifest);
    const result = summary(manifest);
    const left = sessionLeft(manifest, revision, Object.entries<any>(manifest.articles)
      .filter(([, i]) => !same(get(or(get(i, "screening"), {}), "revision"), revision)).map(([u]) => u));
    return {
      run_id: runId,
      revision,
      // Downgraded decisions may be resubmitted first; the next step follows once they are settled.
      session_done: needsCriterion && left !== null && !left.length && !downgraded.length,
      next: null,
      session_left: left !== null ? left.length : null,
      recorded: recorded.length,
      downgraded,
      rejected,
      remaining: result.selection.pending,
      selection: result.selection,
      note: downgraded.length
        ? "Downgraded items are stored as uncertain; resubmit each once, fixing its error (a "
          + "verbatim quote, a specific reason, or a criterion code), or leave them for the researcher."
        : null,
    };
  });
}

export async function review(
  runId: string, uid: string, decision: string, reason: string,
  { criterion = null, client = null }: { criterion?: string | null; client?: string | null } = {},
): Promise<Record<string, any>> {
  if (!["include", "exclude"].includes(decision) || !pyStrip(reason)) {
    throw new ValueError("Review needs include or exclude and the researcher's reason");
  }
  const dir = runDir(runId);
  return lockedRun(dir, manifest => {
    const revision = get(manifest, "selection_revision");
    if (revision === null) throw new ValueError("Set screening criteria before review");
    const item = get(manifest.articles, uid);
    if (item === null) throw new ValueError(`Unknown article ID: ${uid}`);
    const codes = criterionCodes(get(manifest, "selection_criteria"));
    const code = pyStrip(criterion || "").toUpperCase() || null;
    if (code && !Object.hasOwn(codes, code)) {
      throw new ValueError(`criterion ${repr(code)} is not one of the criteria (${Object.keys(codes).join(", ")})`);
    }
    if (Object.hasOwn(item, "screening")) {
      if (!Object.hasOwn(item, "screening_history")) item.screening_history = [];
      item.screening_history.push(item.screening);
    }
    item.screening = {
      decision,
      reason: pySlice(pyStrip(reason), 0, 1000),
      evidence: "",
      revision,
      method: "manual",
      client,
      reviewed_at: now(),
      ...(code ? { criterion: code } : {}),
    };
    saveRun(dir, manifest);
    return summary(manifest);
  });
}
