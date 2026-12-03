import { truthy } from "../compat/py.ts";
import { pyStr } from "./semantics.ts";

export const PREPRINT_SERVERS = ["medrxiv", "biorxiv", "arxiv", "research square", "ssrn", "preprints.org", "chemrxiv", "psyarxiv", "osf preprints", "jmir preprints", "authorea", "techrxiv", "sciety"];
export const PREPRINT_DOI_PREFIXES = ["10.1101/", "10.64898/", "10.48550/", "10.21203/", "10.2139/", "10.20944/", "10.31219/", "10.36227/"];

export function isPreprint(record: Record<string, any>): boolean {
  const types = (record.publication_types || []).map((value: unknown) => pyStr(value).toLowerCase()).join(" ");
  if (types.includes("preprint") || types.includes("posted-content")) return true;
  const venue = pyStr(truthy(record.journal) ? record.journal : "").toLowerCase();
  if (PREPRINT_SERVERS.some(server => venue.includes(server))) return true;
  const doi = pyStr(truthy(record.doi) ? record.doi : "").toLowerCase().replace(/^https:\/\/doi\.org\//, "");
  if (PREPRINT_DOI_PREFIXES.some(prefix => doi.startsWith(prefix))) return true;
  return pyStr(truthy(record.source_id) ? record.source_id : "").toUpperCase().startsWith("PPR");
}
