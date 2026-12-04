/**
 * Deliberate changes since Python med-lit-mcp 0.4.0, found in the Claude Desktop and ChatGPT Work
 * reviews of 2026-12-04. The oracle tests apply them to Python's answers before comparing, so any
 * other difference still fails.
 *
 * - research_next asks before a fetch limit leaves included articles without full text, and takes
 *   confirm="keep_fetch_limit"; the researcher's own inclusions are fetched first.
 * - wiki_tasks says how a new conversation resumes, and in a review that the report follows the wiki.
 * - An entity page nests its synthesis's sections under '## Synthesis' ('### Overview', ...).
 * - A source page carries the article's full text.
 * - add_full_text stores a PDF found outside the fetch's sources (a tool Python does not have), and
 *   the fetch guide and step point to it.
 * - wiki.full_text_only builds the wiki from articles read in full only (a setting Python does not
 *   have; with it off, as in every comparison, nothing else changes).
 */

/** Tools Python 0.4.0 does not have: compared with Python only in the tool count. */
export const NEW_TOOLS = ["add_full_text"];

/** research_next's confirm values, in pydantic's refusal of any other. */
export function sinceArguments(text: string): string {
  return text.replaceAll(
    "Input should be 'stop_screening' or 'leave_uncertain'",
    "Input should be 'stop_screening', 'leave_uncertain' or 'keep_fetch_limit'",
  );
}

const GUIDE_CHANGES: Record<string, [string, string][]> = {
  research: [[
    `   (confirm="leave_uncertain"); undecided articles are not part of the answer.
Then (full, deep)`,
    `   (confirm="leave_uncertain"); undecided articles are not part of the answer.
6. fetch_limit (full, deep): more articles are included than fetch.limit allows. The researcher raises
   the limit (project_settings) or keeps it (confirm="keep_fetch_limit"); the articles beyond it are
   read from the abstract only and left out of the wiki.
Then (full, deep)`,
  ]],
  fetch: [[
    `Articles are fetched in the search's relevance ranking. With a project fetch.limit, articles beyond it
are marked skipped and listed in skipped_over_limit; report them. fetch.mode abstract_only skips full text.`,
    `Articles the researcher included with review_article are fetched first, then the search's relevance
ranking. With a project fetch.limit, articles beyond it are marked skipped and listed in
skipped_over_limit; report them. Raising or removing the limit fetches them on the next call.
fetch.mode abstract_only skips full text.
When you or the researcher find an open-access PDF of an abstract_only or failed article elsewhere,
store it with add_full_text(run_id, uid, url=...); for a site that refuses automated downloads, the
researcher downloads it and you pass path= (with url= where it is published). Give first_page and
last_page when the PDF holds more than the article. Never read such a copy yourself in place of
med-lit: the wiki and the report use only text med-lit stores.`,
  ]],
  wiki: [[
    `the next step. The rules are also in guide "extraction", "duplicates" and "synthesis".`,
    `the next step. When it says export, call export_wiki; in a review, then call research_next(run_id):
the report comes next. The rules are also in guide "extraction", "duplicates" and "synthesis".`,
  ], [
    `a per-call max_pages cannot exceed it.`,
    `a per-call max_pages cannot exceed it.
With the project's wiki.full_text_only, the wiki is built only from articles read in full: what was
extracted from abstracts leaves the graph, and pages that cited it come back for an update.`,
  ]],
};

function replaceOnce(text: string, from: string, to: string, where: string): string {
  if (!text.includes(from)) throw new Error(`since-python: ${where} no longer has the text this change replaces`);
  return text.replace(from, () => to);
}

/** Python's guide texts with the changes made since. */
export function sinceGuides(guides: Record<string, string>): Record<string, string> {
  const out = { ...guides };
  for (const [topic, changes] of Object.entries(GUIDE_CHANGES)) {
    for (const [from, to] of changes) out[topic] = replaceOnce(out[topic], from, to, `GUIDES[${topic}]`);
  }
  return out;
}

/** A wiki_tasks answer (as JSON text) with the hand-off that says how to resume, outside a review. */
export function sinceWorkPlan(step: string, runId: string): string {
  const from = "continue in a new conversation (the work is saved). Call wiki_tasks again";
  if (!step.includes(from)) return step;
  return step.replace(
    from,
    () => `continue in a new conversation (the work is saved) by asking it to continue med-lit run ${runId}; `
      + `there, wiki_tasks(run_id='${runId}') picks up where this stopped. Call wiki_tasks again`,
  );
}

/** A page with every heading below the title at one level, so nested synthesis sections compare equal. */
export function levelled(page: string): string {
  return page.replace(/^#{3,6} /gm, "## ");
}

/** A source page without its full text (compared on its own). */
export function withoutFullText(page: string): string {
  const at = page.indexOf("\n## Full Text\n");
  return at < 0 ? page : page.slice(0, at).replace(/\n+$/, "") + "\n";
}
