import { Element, find, findall, fromstring, itertext } from "../compat/etree-extra.ts";
import { cpCompare } from "../compat/json.ts";
import { pySlice, pyStrip, squash, truthy } from "../compat/py.ts";
import { casefold, isDict, pyInt, pyStr } from "./semantics.ts";
import { NON_DECIMAL_DIGITS } from "./unicode.ts";

export function xmlText(node: Element | null): string | null {
  if (node === null) return null;
  return squash([...itertext(node)].join("")) || null;
}

export function parsePubmedXml(xml: string, { startRank = 1 } = {}): Record<string, any>[] {
  const root = fromstring(xml);
  return findall(root, ".//PubmedArticle").map((article, offset) => {
    const index = startRank + offset;
    const medline = find(article, "MedlineCitation");
    const detail = medline === null ? null : find(medline, "Article");
    const ids: Record<string, string | null> = {};
    for (const node of findall(article, "PubmedData/ArticleIdList/ArticleId")) ids[(node.attrib.IdType ?? "").toLowerCase()] = xmlText(node);
    const pmid = medline === null ? ids.pubmed ?? null : xmlText(find(medline, "PMID"));
    const abstracts = findall(article, ".//Abstract/AbstractText").map(xmlText);
    const publicationTypes = findall(article, ".//PublicationTypeList/PublicationType").map(xmlText).filter(Boolean);
    const meshTerms = findall(article, ".//MeshHeading/DescriptorName").map(xmlText).filter(Boolean);
    const journal = detail === null ? null : xmlText(find(detail, ".//Journal/Title"));
    const publicationDate = detail === null ? null : pubmedDate(detail);
    return {
      source: "pubmed",
      source_id: pmid || ids.doi || `pubmed-rank-${index}`,
      source_rank: index,
      title: detail === null ? "" : xmlText(find(detail, "ArticleTitle")),
      abstract: abstracts.filter(Boolean).join(" ") || null,
      authors: pubmedAuthors(detail),
      journal,
      publication_date: publicationDate,
      year: publicationDate ? pySlice(publicationDate, 0, 4) : null,
      doi: normalizeDoi(ids.doi ?? null),
      pmid,
      pmcid: normalizePmcid(ids.pmc ?? null),
      citation_count: 0,
      url: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : null,
      publication_types: publicationTypes,
      mesh_terms: meshTerms,
      language: medline === null ? null : xmlText(find(medline, ".//Language")),
    };
  });
}

export function parsePmcXml(xml: string, { startRank = 1 } = {}): Record<string, any>[] {
  const root = fromstring(xml);
  const articles = root.tag.split("}").at(-1) === "article" ? [root] : findall(root, ".//article");
  return articles.map((article, offset) => {
    const index = startRank + offset;
    const front = find(article, "front");
    const ids: Record<string, string | null> = {};
    for (const node of findall(front ?? article, ".//article-id")) ids[(node.attrib["pub-id-type"] ?? "").toLowerCase()] = xmlText(node);
    const pmcid = normalizePmcid(ids.pmc || ids.pmcid || null);
    const publicationDate = pmcDate(article);
    const abstracts = findall(article, ".//abstract").map(xmlText);
    const authors: string[] = [];
    for (const contributor of findall(article, ".//contrib[@contrib-type='author']")) {
      const collective = xmlText(find(contributor, "collab"));
      const surname = xmlText(find(contributor, ".//surname"));
      const given = xmlText(find(contributor, ".//given-names"));
      const name = collective || [given, surname].filter(Boolean).join(" ");
      if (name) authors.push(name);
    }
    const types = findall(article, ".//article-categories//subject").map(xmlText).filter(Boolean);
    return {
      source: "pmc",
      source_id: pmcid || ids.pmid || ids.doi || `pmc-rank-${index}`,
      source_rank: index,
      title: xmlText(find(article, ".//article-title")) || "",
      abstract: abstracts.filter(Boolean).join(" ") || null,
      authors,
      journal: xmlText(find(article, ".//journal-title")),
      publication_date: publicationDate,
      year: publicationDate ? pySlice(publicationDate, 0, 4) : null,
      doi: normalizeDoi(ids.doi ?? null),
      pmid: ids.pmid ?? null,
      pmcid,
      citation_count: 0,
      url: pmcid ? `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/` : null,
      publication_types: types,
      mesh_terms: [],
      language: article.attrib["{http://www.w3.org/XML/1998/namespace}lang"] ?? null,
    };
  });
}

export function reconstructAbstract(index: any): string | null {
  if (!isDict(index)) return null;
  const positions: [number, string][] = [];
  for (const [word, offsets] of Object.entries(index)) {
    if (!Array.isArray(offsets)) continue;
    for (const offset of offsets) {
      if (typeof offset === "boolean" || typeof offset === "number" && Number.isInteger(offset)) positions.push([Number(offset), pyStr(word)]);
    }
  }
  if (!positions.length) return null;
  positions.sort(([left, a], [right, b]) => left - right || cpCompare(a, b));
  return positions.map(([, word]) => word).join(" ");
}

export function normalizeExternalId(value: any, prefix: string): string | null {
  if (!truthy(value)) return null;
  let text = pyStrip(pyStr(value));
  const kind = casefold(prefix);
  if (kind === "doi") text = text.replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "");
  else if (kind === "openalex") text = text.replace(/^https?:\/\/openalex\.org\//iu, "");
  else if (kind === "pubmed") text = text.replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\//iu, "");
  else if (kind === "pmc") text = text.replace(/^https?:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\//iu, "");
  const lowered = text.toLowerCase();
  const marker = `${prefix.toLowerCase()}:`;
  if (lowered.includes(marker)) text = text.slice(lowered.lastIndexOf(marker) + marker.length);
  text = pyStrip(text).replace(/\/+$/, "");
  if (kind === "pmc" && text && !text.toUpperCase().startsWith("PMC")) text = `PMC${text}`;
  if (kind === "doi") text = text.toLowerCase();
  return text || null;
}

function pubmedAuthors(detail: Element | null): string[] {
  if (detail === null) return [];
  const authors: string[] = [];
  for (const author of findall(detail, ".//AuthorList/Author")) {
    const collective = xmlText(find(author, "CollectiveName"));
    const surname = xmlText(find(author, "LastName"));
    const given = xmlText(find(author, "ForeName")) || xmlText(find(author, "Initials"));
    const name = collective || [given, surname].filter(Boolean).join(" ");
    if (name) authors.push(name);
  }
  return authors;
}

function pubmedDate(detail: Element): string | null {
  const node = find(detail, ".//ArticleDate") ?? find(detail, ".//JournalIssue/PubDate");
  if (node === null) return null;
  const year = xmlText(find(node, "Year"));
  const month = parseMonth(xmlText(find(node, "Month")));
  const day = parseDay(xmlText(find(node, "Day")));
  const medline = xmlText(find(node, "MedlineDate"));
  if (year) return [year, month, day].filter(Boolean).join("-");
  return /(?<![\p{L}\p{N}_])(?:19|20)\p{Nd}{2}(?![\p{L}\p{N}_])/u.exec(medline || "")?.[0] ?? null;
}

function pmcDate(article: Element): string | null {
  const node = find(article, ".//pub-date[@pub-type='epub']") ?? find(article, ".//pub-date");
  if (node === null) return null;
  const year = xmlText(find(node, "year"));
  const month = parseMonth(xmlText(find(node, "month")));
  const day = parseDay(xmlText(find(node, "day")));
  return year ? [year, month, day].filter(Boolean).join("-") : null;
}

function parseDay(value: string | null): string | null {
  if (!value || !Array.from(pyStrip(value)).every(char => /\p{Nd}/u.test(char) || NON_DECIMAL_DIGITS.includes(char))) return null;
  const number = pyInt(pyStrip(value));
  return number >= 1 && number <= 31 ? String(number).padStart(2, "0") : null;
}
function parseMonth(value: string | null): string | null {
  if (!value) return null;
  const months: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  let number: number;
  try { number = pyInt(value); } catch { number = months[pySlice(value, 0, 3).toLowerCase()] ?? 0; }
  return number >= 1 && number <= 12 ? String(number).padStart(2, "0") : null;
}
function normalizeDoi(value: string | null): string | null { return value ? pyStrip(value).replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "").toLowerCase() : null; }
function normalizePmcid(value: string | null): string | null {
  if (!value) return null;
  const cleaned = pyStrip(value).toUpperCase();
  return cleaned.startsWith("PMC") ? cleaned : `PMC${cleaned}`;
}
