import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeExternalId, parsePmcXml, parsePubmedXml, reconstructAbstract } from "../../src/medsearch/parsers.ts";
import { pyCall } from "../oracle.ts";
import { PMC_XML, PUBMED_WITH_REFERENCES, PUBMED_XML } from "./fixtures.ts";
import { useSearchCase } from "./helpers.ts";

useSearchCase();
test("test_parse_pubmed_xml", () => {
  const item = parsePubmedXml(PUBMED_XML)[0];
  assert.equal(item.title, "A formatted title");
  assert.deepEqual(item.authors, ["Ada Lovelace"]);
  assert.equal(item.publication_date, "2025-01");
  assert.equal(item.doi, "10.1/abc");
  assert.equal(item.pmcid, "PMC7");
});
test("test_parse_pmc_xml_and_reconstruct_abstract", () => {
  const item = parsePmcXml(PMC_XML)[0];
  assert.equal(item.pmcid, "PMC42");
  assert.equal(item.pmid, "999");
  assert.equal(item.publication_date, "2026-08-02");
  assert.equal(reconstructAbstract({ world: [1], Hello: [0] }), "Hello world");
});
test("test_reference_identifiers_never_overwrite_the_article_identifiers", () => {
  const [record] = parsePubmedXml(PUBMED_WITH_REFERENCES);
  assert.equal(record.doi, "10.3389/fendo.2026.1884596");
  assert.equal(record.pmcid, "PMC13437500");
  assert.equal(record.pmid, "42558455");
  assert.equal(record.source_id, "42558455");
});

test("test_parsers_python_comparisons", () => {
  const pubmed = [PUBMED_XML, PUBMED_WITH_REFERENCES, "<PubmedArticleSet/>", '<PubmedArticleSet><PubmedArticle><MedlineCitation><Article><ArticleTitle>A &amp; B<sup>2</sup> tail.</ArticleTitle><AuthorList><Author><CollectiveName>Study group</CollectiveName></Author></AuthorList><Journal><JournalIssue><PubDate><MedlineDate>Winter 2021-2022</MedlineDate></PubDate></JournalIssue></Journal></Article><Language>eng</Language></MedlineCitation></PubmedArticle><PubmedArticle><PubmedData><ArticleIdList><ArticleId IdType="doi">HTTPS://DX.DOI.ORG/10.1/UPPER</ArticleId></ArticleIdList></PubmedData></PubmedArticle></PubmedArticleSet>', '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>７</PMID><Article><ArticleDate><Year>2026</Year><Month>２</Month><Day>９</Day></ArticleDate></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>'];
  const pmc = [PMC_XML, '<articles><article><front><article-meta><article-id pub-id-type="doi">10.1/own</article-id><article-categories><subj-group><subject>Research Article</subject></subj-group></article-categories><contrib contrib-type="author"><collab>Group authors</collab></contrib><pub-date><year>2023</year><month>December</month><day>8</day></pub-date><abstract>Before <b>bold</b> tail</abstract></article-meta></front><back><ref><article-id pub-id-type="doi">10.1/citation</article-id></ref></back></article></articles>', '<article xmlns="urn:jats"><front><article-title>Namespaced</article-title></front></article>'];
  for (const xml of pubmed) for (const startRank of [1, 7]) assert.deepEqual({ value: parsePubmedXml(xml, { startRank }) }, pyCall([{ call: "med_lit_mcp.medsearch.parsers.parse_pubmed_xml", args: [xml], kwargs: { start_rank: startRank } }])[0]);
  for (const xml of pmc) assert.deepEqual({ value: parsePmcXml(xml) }, pyCall([{ call: "med_lit_mcp.medsearch.parsers.parse_pmc_xml", args: [xml] }])[0]);
  for (const index of [null, [], {}, { world: [1], Hello: [0] }, { beta: [1, true], alpha: [1, -1], ignored: "no", float: [1.5] }]) assert.deepEqual({ value: reconstructAbstract(index) }, pyCall([{ call: "med_lit_mcp.medsearch.parsers.reconstruct_abstract", args: [index] }])[0]);
  for (const [value, prefix] of [["https://dx.doi.org/10.1/ABC/", "doi"], ["doi:10.2/part:doi:10.3/LAST", "DOI"], ["https://openalex.org/W1/", "openalex"], ["https://pubmed.ncbi.nlm.nih.gov/123/", "pubmed"], ["pmc:42/", "pmc"], [null, "pmc"], [42, "pmc"], ["  Mixed  ", "unknown"]] as [any, string][]) assert.deepEqual({ value: normalizeExternalId(value, prefix) }, pyCall([{ call: "med_lit_mcp.medsearch.parsers.normalize_external_id", args: [value, prefix] }])[0]);
});
