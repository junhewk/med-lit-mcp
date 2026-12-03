import { cpCompare } from "../compat/json.ts";
import { ValueError, now } from "../compat/py.ts";
import { VERSION } from "../version.ts";
import { CORE_SOURCES, ConceptBlock, ConceptGroup, QueryDegradation, Question, SearchFilters, SourceStrategy, Strategy, ValidationError, languageCode, languageName } from "./models.ts";
import { pyInt } from "./semantics.ts";

type GroupFormatter = (group: ConceptGroup) => string;

function quoted(value: string): string { return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`; }
function orGroup(parts: string[], { operator = " OR " } = {}): string {
  const unique = [...new Set(parts.filter(Boolean))];
  if (!unique.length) return "";
  return unique.length === 1 ? unique[0] : `(${unique.join(operator)})`;
}
function pubmedGroup(group: ConceptGroup): string {
  return orGroup([...group.resolved_mesh.map(term => `${quoted(term)}[Mesh]`), ...group.freeTerms().map(term => `${quoted(term)}[tiab]`)]);
}
function freeTextGroup(group: ConceptGroup): string { return orGroup(group.allTerms().map(quoted)); }
function s2Group(group: ConceptGroup): string { return orGroup(group.allTerms().map(quoted), { operator: " | " }); }

function component(question: Question, name: string, formatter: GroupFormatter, { joiner }: { joiner: string }): string {
  return question.components[name].groups.map(formatter).join(joiner);
}

function blocks(question: Question): [string[], string[]] {
  if (question.framework === "PICO") return [["population", "intervention"], ["comparison", "outcome"].filter(key => Object.hasOwn(question.components, key))];
  return [["population", "concept"], ["context"].filter(key => Object.hasOwn(question.components, key))];
}

function dateClause(question: Question): string | null {
  const start = question.filters.from_date;
  const end = question.filters.to_date;
  if (!start && !end) return null;
  return `"${start || "1000-01-01"}"[Date - Publication] : "${end || "3000-12-31"}"[Date - Publication]`;
}

function appendPubmedFilters(query: string, question: Question, { database = "pubmed" } = {}): string {
  const filters: string[] = [];
  const date = dateClause(question);
  if (date) filters.push(`(${date})`);
  if (question.filters.languages.length) filters.push(orGroup(question.filters.languages.map(language => `${quoted(languageName(language))}[Language]`)));
  if (question.filters.publication_types.length) filters.push(orGroup(question.filters.publication_types.map(type => `${quoted(type)}[Publication Type]`)));
  let combined = [query, ...filters.filter(Boolean)].join(" AND ");
  if (question.filters.exclude_preprints) combined += database === "pubmed" ? " NOT preprint[pt]" : " NOT preprint[filter]";
  return combined;
}

function booleanQueries(question: Question, formatter: GroupFormatter, { joiner = " AND " } = {}): [string, string | null] {
  const [required, optional] = blocks(question);
  const sensitivity = required.map(name => component(question, name, formatter, { joiner })).join(joiner);
  const precision = optional.length ? [sensitivity, ...optional.map(name => component(question, name, formatter, { joiner }))].join(joiner) : null;
  return [sensitivity, precision];
}

function plainQueries(question: Question): [string, string | null] {
  const [required, optional] = blocks(question);
  const texts = (names: string[]) => names.flatMap(name => question.components[name].groups.map(group => group.text));
  const sensitivity = texts(required).join(" ");
  return [sensitivity, optional.length ? [sensitivity, ...texts(optional)].join(" ") : null];
}

function selected(source: string, query: string, precisionQuery: string | null, variants: Record<string, string>): [string, string] {
  const variant = variants[source] ?? "sensitivity";
  if (variant === "precision") {
    if (!precisionQuery) throw new ValidationError(`precision variant is unavailable for ${source}`);
    return [variant, precisionQuery];
  }
  return [variant, query];
}

function degradation(feature: string, reason: string, fallback: string): QueryDegradation { return new QueryDegradation(feature, reason, fallback); }
function preprintDegradation(name: string): QueryDegradation {
  return degradation("preprint_filter", `${name} search does not expose a preprint filter.`, "Preprints are recognised by venue, DOI prefix and publication type and filtered out.");
}

export function compileStrategy(question: Question, { mode, limitPerSource, sources, variants = null }: { mode: string; limitPerSource: number | string; sources: string[]; variants?: Record<string, string> | null }): Strategy {
  if (!["quick", "review"].includes(mode)) throw new ValueError("mode must be quick or review");
  const selectedVariants = { ...variants };
  const unknown = Object.keys(selectedVariants).filter(source => !sources.includes(source)).sort(cpCompare);
  if (unknown.length) throw new ValidationError("variants were provided for unselected sources: " + unknown.join(", "));
  const invalid = Object.entries(selectedVariants).filter(([, variant]) => !["sensitivity", "precision"].includes(variant)).map(([source, variant]) => `${source}=${variant}`).sort(cpCompare);
  if (invalid.length) throw new ValidationError("invalid source variants: " + invalid.join(", "));

  const [ncbi, ncbiPrecision] = booleanQueries(question, pubmedGroup);
  const pubmed = appendPubmedFilters(ncbi, question);
  const pubmedPrecision = ncbiPrecision ? appendPubmedFilters(ncbiPrecision, question) : null;
  const pmc = appendPubmedFilters(ncbi, question, { database: "pmc" });
  const pmcPrecision = ncbiPrecision ? appendPubmedFilters(ncbiPrecision, question, { database: "pmc" }) : null;
  const [freeText, freeTextPrecision] = booleanQueries(question, freeTextGroup);
  const [s2Bulk, s2BulkPrecision] = booleanQueries(question, s2Group, { joiner: " + " });
  const [s2Plain, s2PlainPrecision] = plainQueries(question);
  const strategies: Record<string, SourceStrategy> = {};

  if (sources.includes("pubmed")) {
    const [variant, active] = selected("pubmed", pubmed, pubmedPrecision, selectedVariants);
    strategies.pubmed = new SourceStrategy({ source: "pubmed", query: pubmed, precision_query: pubmedPrecision, selected_variant: variant, request_parameters: { db: "pubmed", term: active, retmode: "json" } });
  }
  if (sources.includes("pmc")) {
    const [variant, active] = selected("pmc", pmc, pmcPrecision, selectedVariants);
    strategies.pmc = new SourceStrategy({ source: "pmc", query: pmc, precision_query: pmcPrecision, selected_variant: variant, request_parameters: { db: "pmc", term: active, retmode: "json" }, warnings: ["PMC is queried directly; this is not Europe PMC."] });
  }
  if (sources.includes("openalex")) {
    const [variant, active] = selected("openalex", freeText, freeTextPrecision, selectedVariants);
    const parameters: Record<string, any> = { search: active, cursor: "*" };
    const dateFilters: string[] = [];
    if (question.filters.from_date) dateFilters.push(`from_publication_date:${question.filters.from_date}`);
    if (question.filters.to_date) dateFilters.push(`to_publication_date:${question.filters.to_date}`);
    if (question.filters.languages.length) dateFilters.push("language:" + question.filters.languages.map(languageCode).join("|"));
    if (question.filters.exclude_preprints) dateFilters.push("type:!preprint");
    if (dateFilters.length) parameters.filter = dateFilters.join(",");
    strategies.openalex = new SourceStrategy({
      source: "openalex", query: freeText, precision_query: freeTextPrecision, selected_variant: variant, request_parameters: parameters,
      degradations: [
        degradation("controlled_vocabulary", "OpenAlex has no MeSH field.", "Resolved MeSH headings are submitted as free-text alternatives."),
        degradation("field_tags", "OpenAlex has no PubMed title/abstract field tags.", "Terms are searched across title, abstract, and indexed full text."),
      ],
    });
  }
  if (sources.includes("semantic-scholar")) {
    const useBulk = mode === "review" || limitPerSource === "all" || pyInt(limitPerSource) > 1000;
    const s2Query = useBulk ? s2Bulk : s2Plain;
    const s2Precision = useBulk ? s2BulkPrecision : s2PlainPrecision;
    const [variant, active] = selected("semantic-scholar", s2Query, s2Precision, selectedVariants);
    const parameters: Record<string, any> = { query: active, endpoint: useBulk ? "bulk" : "relevance" };
    if (question.filters.from_date || question.filters.to_date) parameters.publicationDateOrYear = `${question.filters.from_date || ""}:${question.filters.to_date || ""}`;
    const degradations = [
      degradation("controlled_vocabulary", "Semantic Scholar has no MeSH field.", useBulk ? "Resolved MeSH headings are submitted as free-text alternatives." : "Quick relevance search retains canonical group text and omits controlled-vocabulary alternatives that cannot be ORed safely."),
      degradation("field_tags", "Semantic Scholar has no PubMed field tags.", "Terms are searched in title and abstract."),
    ];
    if (!useBulk) degradations.push(degradation("boolean_groups", "Semantic Scholar relevance search accepts plain text only.", "Canonical text from every selected group is submitted without Boolean syntax."));
    if (question.filters.exclude_preprints) degradations.push(preprintDegradation("Semantic Scholar"));
    if (question.filters.languages.length) degradations.push(degradation("language_filter", "Semantic Scholar search does not expose a language filter.", "Returned language metadata is filtered when available."));
    if (question.filters.publication_types.length) degradations.push(degradation("publication_type_filter", "Semantic Scholar search does not expose a publication-type filter.", "Returned publication types are filtered when available."));
    strategies["semantic-scholar"] = new SourceStrategy({ source: "semantic-scholar", query: s2Query, precision_query: s2Precision, selected_variant: variant, request_parameters: parameters, degradations });
  }
  if (sources.includes("scopus")) {
    let query = `TITLE-ABS-KEY(${freeText})`;
    let precision = freeTextPrecision ? `TITLE-ABS-KEY(${freeTextPrecision})` : null;
    const yearParts: string[] = [];
    if (question.filters.from_date) yearParts.push(`PUBYEAR AFT ${pyInt(question.filters.from_date.slice(0, 4)) - 1}`);
    if (question.filters.to_date) yearParts.push(`PUBYEAR BEF ${pyInt(question.filters.to_date.slice(0, 4)) + 1}`);
    if (question.filters.languages.length) yearParts.push(orGroup(question.filters.languages.map(value => `LANGUAGE(${languageName(value).toLowerCase()})`)));
    if (yearParts.length) {
      const suffix = " AND " + yearParts.join(" AND ");
      query += suffix;
      if (precision) precision += suffix;
    }
    const [variant, active] = selected("scopus", query, precision, selectedVariants);
    const degradations = [degradation("controlled_vocabulary", "Scopus has no MeSH field.", "Resolved MeSH headings are submitted as free-text alternatives.")];
    if (question.filters.from_date || question.filters.to_date) degradations.push(degradation("date_precision", "Scopus filters publication dates at year precision.", "Whole years are searched and records are then filtered by cover date."));
    if (question.filters.exclude_preprints) degradations.push(preprintDegradation("Scopus"));
    if (question.filters.publication_types.length) degradations.push(degradation("publication_type_filter", "This CLI does not compile Scopus document-type clauses.", "Returned publication types are filtered when available."));
    strategies.scopus = new SourceStrategy({ source: "scopus", query, precision_query: precision, selected_variant: variant, request_parameters: { query: active, view: "COMPLETE" }, degradations });
  }

  // Copy the dataclasses without revalidating: callers can resolve or repair a question in place.
  const copied = new Question({
    ...question,
    components: Object.fromEntries(Object.entries(question.components).map(([name, block]) => [name, new ConceptBlock(block.groups.map(group => new ConceptGroup({
      label: group.label,
      text: group.text,
      synonyms: [...group.synonyms],
      candidate_mesh: [...group.candidate_mesh],
      resolved_mesh: [...group.resolved_mesh],
    })))])),
    filters: new SearchFilters({ ...question.filters, languages: [...question.filters.languages], publication_types: [...question.filters.publication_types] }),
    sources: [...question.sources],
    exclude_sources: [...question.exclude_sources],
  });
  return new Strategy({
    schema_version: "2", tool_version: VERSION, mode, created_at: now(), question: copied, limit_per_source: limitPerSource, strategies,
    warnings: ["Comparison/outcome/context components are retained as optional precision additions and are not required by the default high-recall query."],
  });
}

export function defaultSources({ scopusConfigured }: { scopusConfigured: boolean }): string[] { return [...CORE_SOURCES, ...(scopusConfigured ? ["scopus"] : [])]; }
