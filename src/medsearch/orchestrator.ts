import { RuntimeError, errorText, fromisoformat, now, pyLen, truthy } from "../compat/py.ts";
import { ARTIFACT_SCHEMA_VERSION, RunStore, confirmationToken, preflightDigest, strategyDigest } from "./artifacts.ts";
import { Credentials } from "./config.ts";
import { HttpSession } from "./http.ts";
import { Strategy, languageCode } from "./models.ts";
import { isPreprint } from "./preprints.ts";
import { type Cursor, type SearchProvider, providerFor } from "./providers.ts";
import { RANKING_VERSION, deduplicate, rankRecords } from "./ranking.ts";
import { casefold, pyInt, pyStr } from "./semantics.ts";

export const hooks = { providerFor: providerFor as (source: string, session: HttpSession, credentials: Credentials) => SearchProvider };

export async function preflight(strategy: Strategy, session: HttpSession, credentials: Credentials): Promise<Record<string, any>> {
  const pairs = await Promise.all(Object.keys(strategy.strategies).map(async source => {
    const provider = hooks.providerFor(source, session, credentials);
    try {
      const count = await provider.count(strategy.strategies[source]);
      return [source, { status: "available", count, error: null }] as const;
    } catch (error) { return [source, { status: "unavailable", count: null, error: credentials.redact(errorText(error)) }] as const; }
  }));
  const sources: Record<string, { status: string; count: number | null; error: string | null }> = Object.fromEntries(pairs);
  const counts = Object.fromEntries(Object.entries(sources).filter(([, detail]) => detail.status === "available").map(([source, detail]) => [source, pyInt(detail.count)]));
  const result: Record<string, any> = { schema_version: ARTIFACT_SCHEMA_VERSION, created_at: now(), mode: strategy.mode, limit_per_source: strategy.limit_per_source, strategy_digest: strategyDigest(strategy), sources, ready: Object.values(sources).every(detail => detail.status === "available") };
  if (strategy.limit_per_source === "all" && result.ready) {
    result.confirmation_token = confirmationToken(strategy, counts);
    result.confirmation_required = true;
    result.expected_total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  }
  result.preflight_digest = preflightDigest(result);
  return result;
}

export async function executeSearch(strategy: Strategy, store: RunStore, session: HttpSession, credentials: Credentials, preflightResult: Record<string, any>): Promise<Record<string, any>> {
  const manifest = store.initialize(strategy.question, strategy, credentials);
  manifest.status = "running";
  store.writeManifest(manifest);
  // Synchronous writes cannot interleave on Node's event loop, so persist is already serialized.
  const persist = async () => { store.writeManifest(manifest); };
  const outcomes = await Promise.all(Object.keys(strategy.strategies).map(async source => {
    const checked = preflightResult.sources[source] || {};
    const state = manifest.sources[source];
    if (checked.status !== "available") {
      Object.assign(state, { status: "omitted", error: checked.error ?? null });
      await persist();
      return [source, pyStr(checked.error || "source unavailable")] as const;
    }
    if (state.status === "complete") return [source, null] as const;
    const provider = hooks.providerFor(source, session, credentials);
    state.reported_total = checked.count ?? null;
    state.status = "running";
    await persist();
    try {
      await retrieveSource(strategy, source, provider, store, state, persist);
      state.status = "complete";
      state.error = null;
      await persist();
      return [source, null] as const;
    } catch (error) {
      const message = credentials.redact(errorText(error));
      state.status = "failed";
      state.error = message;
      await persist();
      return [source, message] as const;
    }
  }));
  const failures = Object.fromEntries(outcomes.filter(([, error]) => truthy(error)));
  const bySource = Object.fromEntries(Object.keys(strategy.strategies).map(source => [source, store.readSource(source)]));
  const records = Object.values(bySource).flat();
  const deduplicated = deduplicate(records);
  const rankedAsOf = rankingDate(strategy);
  const ranked = rankRecords(deduplicated, strategy.question, { today: rankedAsOf });
  store.writeJsonl("results.jsonl", deduplicated);
  store.writeJsonl("ranked-results.jsonl", ranked);
  const summary = {
    schema_version: ARTIFACT_SCHEMA_VERSION,
    completed_at: now(),
    mode: strategy.mode,
    ranking_version: RANKING_VERSION,
    ranked_as_of: rankedAsOf,
    records_by_source: Object.fromEntries(Object.entries(bySource).map(([source, values]) => [source, values.length])),
    records_filtered_by_source: Object.fromEntries(Object.keys(strategy.strategies).map(source => [source, pyInt((manifest.sources[source] || {}).filtered_out || 0)])),
    records_before_deduplication: records.length,
    records_after_deduplication: deduplicated.length,
    source_failures: failures,
    artifacts: { native_results: "sources/<source>.jsonl", deduplicated_results: "results.jsonl", ranked_results: "ranked-results.jsonl" },
    ranking_disclaimer: "Prioritization heuristic only; not GRADE, risk-of-bias, evidence quality, or a systematic-review conclusion.",
  };
  store.writeJson("summary.json", summary);
  manifest.status = Object.keys(failures).length && strategy.mode === "review" ? "failed" : "complete";
  manifest.source_failures = failures;
  store.writeManifest(manifest);
  return summary;
}

export function rankingDate(strategy: Strategy): string {
  try {
    fromisoformat(strategy.created_at);
    // datetime.date() retains the date in the timestamp's own offset, not its UTC date.
    return strategy.created_at.slice(0, 10);
  } catch { return new Date().toISOString().slice(0, 10); }
}

async function retrieveSource(strategy: Strategy, source: string, provider: SearchProvider, store: RunStore, state: Record<string, any>, persist: () => Promise<void>): Promise<void> {
  const target = strategy.limit_per_source === "all" ? null : pyInt(strategy.limit_per_source);
  let retained = pyInt(state.retained || 0);
  let retrieved = pyInt(state.retrieved || 0);
  let filteredOut = pyInt(state.filtered_out || 0);
  let cursor: Cursor = state.cursor ?? null;
  const discarded = store.truncateSource(source, retained);
  if (discarded) state.resume_discarded_records = discarded;
  const seenCursors = new Set(cursor !== null ? [pyStr(cursor)] : []);
  while (target === null || retained < target) {
    const pageSize = target === null ? provider.page_size : Math.min(provider.page_size, Math.max(target - retained, 1));
    const page = await provider.fetchPage(strategy.strategies[source], cursor, pageSize);
    const records = page.records;
    for (const [offset, record] of records.entries()) {
      record.source_rank = retrieved + offset + 1;
      record.retrieved_at = now();
      record.query_variant = strategy.strategies[source].selected_variant;
    }
    let filtered = records.filter(record => passesFilters(record, strategy));
    filteredOut += records.length - filtered.length;
    if (target !== null) filtered = filtered.slice(0, target - retained);
    if (filtered.length) store.appendSource(source, filtered);
    retrieved += records.length;
    retained += filtered.length;
    Object.assign(state, { cursor: page.next_cursor, retrieved, retained, filtered_out: filteredOut, reported_total: page.total !== null ? page.total : state.reported_total ?? null });
    await persist();
    if (!records.length || page.next_cursor === null) break;
    const cursorKey = pyStr(page.next_cursor);
    if (seenCursors.has(cursorKey)) throw new RuntimeError(`${source} returned a repeated pagination cursor`);
    seenCursors.add(cursorKey);
    cursor = page.next_cursor;
  }
  const reported = state.reported_total;
  state.truncated = reported != null && retrieved < pyInt(reported);
}

export function passesFilters(record: Record<string, any>, strategy: Strategy): boolean {
  const filters = strategy.question.filters;
  if (filters.exclude_preprints && isPreprint(record)) return false;
  const source = strategy.strategies[pyStr(record.source)];
  if (source && source.degradations.some(item => item.feature === "date_precision")) {
    const published = pyStr(record.publication_date || "");
    if (pyLen(published) === 10 && (filters.from_date && published < filters.from_date || filters.to_date && published > filters.to_date)) return false;
  }
  const language = languageCode(pyStr(record.language || ""));
  if (filters.languages.length && language && !new Set(filters.languages.map(languageCode)).has(language)) return false;
  const types = new Set<string>((record.publication_types || []).map((value: any) => casefold(pyStr(value))));
  if (filters.publication_types.length && types.size) {
    const requested = new Set(filters.publication_types.map(casefold));
    if (![...requested].some(wanted => [...types].some(actual => actual.includes(wanted)))) return false;
  }
  return true;
}
