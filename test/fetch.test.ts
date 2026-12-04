/** tests/test_fetch.py */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import * as fetch from "../src/fetch.ts";
import { ValueError } from "../src/compat/py.ts";
import { runDir } from "../src/projects.ts";
import { RUN_FILE, atomicJson, database, readJson } from "../src/store.ts";
import { RECORD, makeRun, patch, record, useCase } from "./helpers.ts";
import { type PyCase, pyCall } from "./oracle.ts";

// useCase clears MED_LIT_* variables before each test, the oracle's too: keep it for pyCall.
const ORACLE_PYTHON = process.env.MED_LIT_ORACLE_PYTHON;
const c = useCase();

function py(cases: PyCase[]) {
  if (ORACLE_PYTHON) process.env.MED_LIT_ORACLE_PYTHON = ORACLE_PYTHON;
  try {
    return pyCall(cases);
  } finally {
    delete process.env.MED_LIT_ORACLE_PYTHON;
  }
}

const PMC_XML = Buffer.from(
  "<pmc-articleset><article><front><p>Not body</p></front><body><sec>"
  + "<p>First <bold>claim</bold>.</p></sec></body></article></pmc-articleset>",
);

/** patch.dict(os.environ, values) for the duration of body. */
async function withEnv<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** patch.object(fetch, "safe_http", ...) that records the URLs it was called with. */
function fakeHttp(answer: (url: string) => Uint8Array | Promise<Uint8Array>): string[] {
  const calls: string[] = [];
  patch(c, fetch.hooks, "safeHttp", async (url: string) => {
    calls.push(url);
    return answer(url);
  });
  return calls;
}

const down = (message: string) => () => { throw new fetch.OSError_(message); };

test("test_abstract_fallback_keeps_provenance_and_wiki_status_on_same_text", async () => {
  const runId = makeRun(c);
  const result = await fetch.fetchBatch(runId);
  assert.deepEqual([result.fetch.abstract_only, result.remaining], [1, 0]);
  const dir = runDir(runId);
  const item = readJson(path.join(dir, RUN_FILE)).articles["pubmed:123"];
  assert.equal(item.fetch_method, "search_record_abstract");
  assert.equal(fs.readFileSync(path.join(dir, item.text_file), "utf8"), RECORD.abstract);
  const snapshot = database(c.project.db, conn => conn.execute("SELECT content_sha256 FROM source_snapshots").scalar());
  assert.equal(snapshot, item.content_sha256);
  // Explicit refetch retries abstract-only articles; unchanged text keeps the wiki state.
  const manifest = readJson(path.join(dir, RUN_FILE));
  manifest.articles["pubmed:123"].wiki = "complete";
  atomicJson(path.join(dir, RUN_FILE), manifest);
  await fetch.fetchBatch(runId, ["pubmed:123"]);
  assert.equal(readJson(path.join(dir, RUN_FILE)).articles["pubmed:123"].wiki, "complete");
});

test("test_full_text_from_pmc_with_api_key_and_never_downgraded", async () => {
  const runId = makeRun(c, [record(123, { pmcid: "PMC99" })]);
  const result = await withEnv({ NCBI_API_KEY: "key" }, async () => {
    const calls = fakeHttp(() => PMC_XML);
    const answer = await fetch.fetchBatch(runId);
    assert.ok(calls[calls.length - 1].includes("api_key=key"));
    return answer;
  });
  assert.equal(result.processed[0].fetch, "full_text");
  fakeHttp(down("down"));
  const again = await fetch.fetchBatch(runId, ["pubmed:123"]);
  assert.deepEqual(again.processed, []); // current full text is not refetched
  const stored = database(c.project.db, conn => fetch.saveArticle(conn, runId, "pubmed:123", RECORD, ["abstract", "abstract_only", "", "x"]));
  assert.deepEqual(stored.slice(0, 2), ["First claim.", "full_text"]);
});

test("test_efetch_failure_falls_back_to_europe_pmc", async () => {
  const calls = fakeHttp(url => {
    if (url.includes("eutils")) throw new fetch.OSError_("NCBI down");
    return PMC_XML;
  });
  const [text, contentType, , method] = await fetch.fetchContent({ pmcid: "PMC123" });
  assert.deepEqual([text, contentType, method], ["First claim.", "full_text", "europepmc_fulltext_xml"]);
  assert.equal(calls.length, 2);
});

test("test_unpaywall_finds_pmc_copy_for_record_without_pmcid", async () => {
  const runId = makeRun(c, [record(123, { doi: "10.2196/68486" })]);
  const locations = [
    { host_type: "publisher", version: "publishedVersion", license: "cc-by", url_for_pdf: "https://pub.example/a.pdf" },
    { host_type: "repository", version: "submittedVersion", license: "cc-by", url: "https://www.ncbi.nlm.nih.gov/pmc/articles/12008702" },
  ];
  const lookups: string[] = [];
  patch(c, fetch.hooks, "unpaywallLocations", async (doi: string) => {
    lookups.push(doi);
    return locations;
  });
  const calls = fakeHttp(() => PMC_XML);
  const result = await fetch.fetchBatch(runId);
  assert.deepEqual(lookups, ["10.2196/68486"]);
  assert.ok(calls[0].includes("id=12008702"));
  assert.deepEqual([result.processed[0].fetch, result.processed[0].fetch_method], ["full_text", "unpaywall_pmc_efetch_xml"]);
  const details = readJson(path.join(runDir(runId), RUN_FILE)).articles["pubmed:123"].fetch_details;
  assert.deepEqual([details.pmcid, details.license, details.host_type], ["PMC12008702", "cc-by", "repository"]);
});

test("test_unpaywall_pdf_is_used_and_non_pdf_responses_are_skipped", async () => {
  const locations = [
    { host_type: "publisher", version: "publishedVersion", license: "cc-by", url_for_pdf: "https://blocked.example/a.pdf" },
    { host_type: "repository", version: "acceptedVersion", license: "cc-by-nc", url_for_pdf: "https://repo.example/b.pdf" },
  ];
  fakeHttp(url => Buffer.from(url.includes("blocked") ? "<html>Please log in</html>" : "%PDF-1.7 fake"));
  const longText = "Results. ".repeat(400);
  patch(c, fetch.hooks, "unpaywallLocations", async () => locations);
  patch(c, fetch.hooks, "pdfText", async (data: Uint8Array) => {
    if (!Buffer.from(data).toString("latin1").startsWith("%PDF-")) throw new ValueError("Not a PDF");
    return longText;
  });
  const [text, contentType, url, method, details] = await fetch.fetchContent({ doi: "10.1/x", abstract: "short" });
  assert.deepEqual([contentType, url, method], ["full_text", "https://repo.example/b.pdf", "unpaywall_pdf"]);
  assert.deepEqual([text, details.version, details.license], [longText, "acceptedVersion", "cc-by-nc"]);
  await assert.rejects(fetch.pdfText(Buffer.from("<html></html>")), error => error instanceof Error && /Not a PDF/.test(error.message) && (error as any).pyType === "ValueError");
});

test("test_abstract_only_retry_pass_finishes_even_when_nothing_improves", async () => {
  const runId = makeRun(c, [1, 2, 3].map(n => record(n)));
  await fetch.fetchBatch(runId, null, { maxItems: 10 });
  const first = await fetch.fetchBatch(runId, null, { maxItems: 2, retryAbstractOnly: true });
  assert.deepEqual([first.processed.length, first.remaining], [2, 1]);
  const second = await fetch.fetchBatch(runId, null, { maxItems: 2, retryAbstractOnly: true });
  assert.deepEqual([second.processed.length, second.remaining], [1, 0]);
  assert.ok(!Object.hasOwn(readJson(path.join(runDir(runId), RUN_FILE)), "fetch_retry_pass"));
  const again = await fetch.fetchBatch(runId, null, { maxItems: 5, retryAbstractOnly: true });
  assert.equal(again.processed.length, 3); // a new request starts a new pass
});

test("test_closed_access_falls_back_to_abstract", async () => {
  patch(c, fetch.hooks, "unpaywallLocations", async () => []);
  const result = await fetch.fetchContent({ doi: "10.1016/closed", abstract: "Only the abstract." });
  assert.deepEqual(result.slice(0, 2), ["Only the abstract.", "abstract_only"]);
});

test("test_batches_are_bounded_and_need_email", async () => {
  const runId = makeRun(c, [1, 2, 3, 4].map(n => record(n)));
  const result = await fetch.fetchBatch(runId, null, { maxItems: 3 });
  assert.deepEqual([result.processed.length, result.remaining, result.stopped_reason], [3, 1, "max_items"]);
  const clock = [0.0, 100.0, 100.0, 100.0];
  patch(c, fetch.hooks, "monotonic", () => clock.shift() ?? 100.0);
  const later = await fetch.fetchBatch(runId);
  assert.equal(later.remaining, 0);
  await withEnv({ NCBI_EMAIL: "" }, () => assert.rejects(fetch.fetchBatch(runId), /Contact email is not configured/));
});

test("test_time_budget_stops_between_articles", async () => {
  const runId = makeRun(c, [1, 2, 3].map(n => record(n)));
  const ticks = [0.0, 50.0];
  patch(c, fetch.hooks, "monotonic", () => ticks.shift() ?? 50.0);
  const result = await fetch.fetchBatch(runId, null, { maxItems: 10 });
  assert.deepEqual([result.processed.length, result.stopped_reason], [1, "time_budget"]);
});

test("test_only_included_articles_are_fetched", async () => {
  const runId = makeRun(c, null, { include: false });
  await assert.rejects(fetch.fetchBatch(runId), /Set screening criteria/);
});

// ---------------------------------------------------------------------------------------------
// Checks of the TypeScript port (not in test_fetch.py).

test("port_pmc_body_matches_python", () => {
  const cases = [
    "<pmc-articleset><article><front><p>Not body</p></front><body><sec><p>First <bold>claim</bold>.</p></sec></body></article></pmc-articleset>",
    "<article><body><p>  Spaced\n  text\t here </p><p></p><p>Second <italic>one</italic> tail <sup>2</sup> end</p></body></article>",
    "<article xmlns:xlink=\"http://www.w3.org/1999/xlink\"><body><p>Link <ext-link xlink:href=\"x\">here</ext-link>.</p>"
      + "<p>Outer <p>nested</p> after</p></body></article>",
    "<?xml version=\"1.0\"?><!DOCTYPE pmc-articleset PUBLIC \"-//NLM//DTD ARTICLE SET 2.0//EN\" \"https://dtd.nlm.nih.gov/ncbi/pmc/articleset/nlm-articleset-2.0.dtd\">"
      + "<pmc-articleset><article><body><p>A &amp; B &#x2013; C &lt;5</p><p><![CDATA[raw <text>]]></p><!-- note --><p>a<!-- c -->b</p></body></article></pmc-articleset>",
    "<article><front/></article>",
    "<records><record/></records>",
    "<article><body><sec><title>Heading</title></sec></body></article>",
    "<article><body><p>not closed</body></article>",
  ];
  const answers = py(cases.map(xml => ({ call: "med_lit_mcp.fetch.pmc_body", args: [xml] })));
  cases.forEach((xml, i) => {
    const answer = answers[i];
    if ("value" in answer) assert.equal(fetch.pmcBody(xml), answer.value, xml);
    else if (answer.error === "ValueError") assert.throws(() => fetch.pmcBody(xml), (e: any) => e.pyType === "ValueError" && e.message === answer.message);
    else assert.throws(() => fetch.pmcBody(xml), xml); // ParseError: XmlError here
  });
});

/** A PDF with one Helvetica text line per string, one page per list (no fonts embedded). */
function tinyPdf(pages: string[][]): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  pages.forEach((lines, i) => {
    const stream = "BT /F1 12 Tf 72 720 Td " + lines.map((line, j) => `${j ? "0 -14 Td " : ""}(${line}) Tj`).join(" ") + " ET";
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + 2 * i} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(out + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

test("port_pdf_text_reads_pages_with_pdfjs", async () => {
  const data = tinyPdf([["Shared decision-making with large lan-", "guage models in clinics."], ["Second page text."], []]);
  // What pypdf and Python's pdf_text give for this file.
  assert.equal(await fetch.pdfText(data), "Shared decision-making with large language models in clinics.\n\nSecond page text.");
  await assert.rejects(fetch.pdfText(Buffer.from("%PDF-1.4 truncated")));
});

test("port_unpaywall_request_and_answers", async () => {
  const lookup = (fetch.hooks.unpaywallLocations as any) === fetch.unpaywallLocations ? fetch.unpaywallLocations : fetch.unpaywallLocations;
  const calls = fakeHttp(url => Buffer.from(url.includes("missing")
    ? "{}"
    : JSON.stringify({ oa_locations: [{ url: "https://a.example" }, "x", null, { url_for_pdf: "https://b.example" }] })));
  assert.deepEqual(await lookup(" 10.1/x(y) "), [{ url: "https://a.example" }, { url_for_pdf: "https://b.example" }]);
  assert.equal(calls[0], "https://api.unpaywall.org/v2/10.1/x%28y%29?email=tester%40example.org");
  assert.deepEqual(await lookup("missing"), []);
  fakeHttp(() => { throw new fetch.HTTPError(404, "Not Found"); });
  assert.deepEqual(await lookup("10.1/gone"), []);
  fakeHttp(() => { throw new fetch.HTTPError(500, "Internal Server Error"); });
  await assert.rejects(lookup("10.1/error"), /HTTP Error 500: Internal Server Error/);
});

describe("add_full_text", () => {
  const TITLE = "Communication training with language models";
  /** A PDF with about 2,500 characters of article text, its title on the given page (1-based; 0 for none). */
  const articlePdf = (titlePage = 1, pages = 2): Buffer => tinyPdf(Array.from({ length: pages }, (_, p) => [
    ...(p + 1 === titlePage ? [TITLE] : []),
    ...Array.from({ length: 30 }, (_, n) => `Page ${p + 1} line ${n}: students practised consultations with a simulated patient chatbot.`),
  ]));
  const stored = (runId: string) => readJson(path.join(runDir(runId), RUN_FILE)).articles["pubmed:123"];
  const refused = (pattern: RegExp) => (error: unknown) => error instanceof ValueError && pattern.test(error.message);

  test("stores_a_pdf_from_a_url_as_full_text", async () => {
    const runId = makeRun(c);
    await fetch.fetchBatch(runId); // the abstract first, as in a review
    assert.equal(stored(runId).fetch, "abstract_only");
    const calls = fakeHttp(() => articlePdf());
    const result = await fetch.addFullText(runId, "pubmed:123", { url: "https://journal.example/a.pdf" });
    assert.deepEqual(calls, ["https://journal.example/a.pdf"]);
    assert.deepEqual([result.fetch, result.fetch_method, result.pages, result.wiki], ["full_text", "added_pdf_url", [1, 2], "pending"]);
    const item = stored(runId);
    assert.deepEqual([item.fetch, item.source_url, item.fetch_details.via, item.fetch_details.confirmed_by_researcher], ["full_text", "https://journal.example/a.pdf", "add_full_text", false]);
    const text = fs.readFileSync(path.join(runDir(runId), item.text_file), "utf8");
    assert.ok(text.startsWith(TITLE) && text.includes("Page 2 line 29"));
    const row = database(c.project.db, conn => conn.execute("SELECT content_type, fetch_method, content_sha256 FROM articles WHERE uid='pubmed:123'").fetchone()!);
    assert.deepEqual([row.content_type, row.fetch_method, row.content_sha256], ["full_text", "added_pdf_url", item.content_sha256]);
  });

  test("reads_a_downloaded_pdf_and_only_the_articles_pages", async () => {
    const runId = makeRun(c);
    const file = path.join(c.root, "issue.pdf");
    fs.writeFileSync(file, articlePdf(2, 3));
    const result = await fetch.addFullText(runId, "pubmed:123", { path: file, url: "https://journal.example/issue", firstPage: 2, lastPage: 3 });
    assert.deepEqual([result.fetch_method, result.pages, result.source_url], ["added_pdf_file", [2, 3], "https://journal.example/issue"]);
    const item = stored(runId);
    assert.equal(item.fetch_details.file, "issue.pdf");
    const text = fs.readFileSync(path.join(runDir(runId), item.text_file), "utf8");
    assert.ok(!text.includes("Page 1 line") && text.includes("Page 3 line 0"));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { path: file, firstPage: 3, lastPage: 4 }), refused(/has 3 page\(s\)/));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { path: "issue.pdf" }), refused(/absolute path/));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { path: path.join(c.root, "missing.pdf") }), refused(/No file at/));
  });

  test("needs_the_title_or_doi_unless_the_researcher_confirms", async () => {
    const runId = makeRun(c);
    fakeHttp(() => articlePdf(0));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { url: "https://x.example/other.pdf" }), refused(/names neither this article's title nor its DOI/));
    assert.equal(stored(runId).fetch, "pending");
    const result = await fetch.addFullText(runId, "pubmed:123", { url: "https://x.example/other.pdf", confirmed: true });
    assert.equal(result.fetch, "full_text");
    assert.equal(stored(runId).fetch_details.confirmed_by_researcher, true);
    // The DOI alone also names it.
    assert.ok(fetch.namesArticle("doi: 10.1/ EXAMPLE", { title: "Something else entirely", doi: "10.1/example" }));
    assert.ok(fetch.namesArticle("COMMUNICATION TRAINING\nwith language-models", { title: TITLE, doi: null }));
  });

  test("refuses_what_is_not_an_included_articles_pdf", async () => {
    const runId = makeRun(c);
    fakeHttp(url => (url.includes("page") ? Buffer.from("<html>Just a moment...</html>") : url.includes("short") ? tinyPdf([[TITLE]]) : articlePdf()));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { url: "https://x.example/page" }), refused(/Not a PDF/));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { url: "https://x.example/short.pdf" }), refused(/Only \d+ characters/));
    await assert.rejects(fetch.addFullText(runId, "pubmed:9", { url: "https://x.example/a.pdf" }), refused(/Unknown article IDs: pubmed:9/));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { url: "ftp://x.example/a.pdf" }), refused(/http\(s\)/));
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", {}), refused(/Give url/));
    patch(c, fetch.hooks, "safeHttp", async () => { throw new fetch.HTTPError(403, "Forbidden"); });
    await assert.rejects(fetch.addFullText(runId, "pubmed:123", { url: "https://x.example/a.pdf" }), refused(/Could not download .*download the PDF in a browser/));
    const excluded = makeRun(c, null, { include: false, runId: "b".repeat(32) });
    await assert.rejects(fetch.addFullText(excluded, "pubmed:123", { url: "https://x.example/a.pdf" }), refused(/not included in the current selection: pubmed:123/));
  });
});
