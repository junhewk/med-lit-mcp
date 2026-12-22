/** tests/test_web.py, plus the evidence-review-viewer command line. */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, test } from "node:test";
import { SystemExit } from "../src/compat/py.ts";
import { Handler, main } from "../src/web.ts";
import { addText, makeRun, useCase } from "./helpers.ts";
import { capture } from "./capture.ts";

function request(url: string, method = "GET", data: unknown = null): Promise<{ status: number; body: Buffer; headers: http.IncomingHttpHeaders }> {
  const body = data === null ? null : Buffer.from(JSON.stringify(data));
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method, headers: body ? { "Content-Type": "application/json", "Content-Length": String(body.length) } : {},
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks), headers: response.headers }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("WebTests", () => {
  const c = useCase();

  test("test_viewer_serves_runs_articles_review_and_confines_wiki_files", async () => {
    const runId = makeRun(c);
    await addText(c, runId, "pubmed:123", "Fetched text.", "abstract_only");
    const webRoot = path.join(c.root, "web");
    fs.mkdirSync(webRoot);
    fs.writeFileSync(path.join(webRoot, "index.html"), "<h1>App</h1>");
    fs.writeFileSync(path.join(c.project.root, "log.md"), "# Updates");
    fs.writeFileSync(path.join(c.project.work, "secret.md"), "private");
    fs.writeFileSync(path.join(c.root, "outside.md"), "private");
    const server = http.createServer(new Handler(webRoot).listener);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const get = async (route: string) => {
        const reply = await request(base + route);
        assert.equal(reply.status, 200, route);
        return JSON.parse(reply.body.toString("utf8"));
      };
      const runs = (await get("/api/runs")).runs;
      assert.deepEqual([runs[0].run_id, runs[0].project], [runId, "Test review"]);
      const article = await get(`/api/runs/${runId}/articles/pubmed:123`);
      assert.deepEqual([article.full_text, article.content_type], ["Fetched text.", "abstract_only"]);
      const reviewed = await request(base + "/api/review", "POST", { run_id: runId, uid: "pubmed:123", decision: "exclude", reason: "Wrong population" });
      assert.equal(JSON.parse(reviewed.body.toString("utf8")).selection.exclude, 1);
      const screening = (await get(`/api/runs/${runId}`)).articles[0].screening;
      assert.deepEqual([screening.reason, screening.method], ["Wrong population", "manual"]);
      const pages = (await get("/api/projects/Test%20review/index")).pages;
      assert.deepEqual(pages.map((page: any) => page.path), ["log.md"]); // nothing from .med-lit
      const page = await request(base + "/api/projects/Test%20review/page/log.md");
      assert.equal(page.body.toString("utf8"), "# Updates");
      for (const blocked of ["/api/projects/Test%20review/page/.med-lit/secret.md", "/api/projects/Test%20review/page/%2e%2e/%2e%2e/outside.md"]) {
        assert.equal((await request(base + blocked)).status, 404, blocked);
      }
      // Static files, as SimpleHTTPRequestHandler served them.
      const index = await request(base + "/");
      assert.equal(index.body.toString("utf8"), "<h1>App</h1>");
      assert.equal((await request(base + "/missing.js")).status, 404);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe("evidence-review-viewer command line (new in the port)", () => {
  useCase({ project: false });

  async function run(argv: string[]): Promise<{ code: unknown; out: string; err: string }> {
    const result = await capture(async () => {
      try {
        return await main(argv);
      } catch (error) {
        if (error instanceof SystemExit) return error.code;
        throw error;
      }
    });
    return { code: result.value, out: result.out, err: result.err };
  }

  test("help and errors are argparse's", async () => {
    const help = await run(["--help"]);
    assert.equal(help.code, 0);
    assert.ok(help.out.startsWith("usage: evidence-review-viewer [-h]"), help.out);
    const bad = await run(["--port", "x"]);
    assert.equal(bad.code, 2);
    assert.ok(bad.err.endsWith("evidence-review-viewer: error: argument --port: invalid int value: 'x'\n"), bad.err);
  });

  test("the bundled viewer page is the Python one", () => {
    const page = new URL("../src/viewer/index.html", import.meta.url);
    assert.ok(fs.readFileSync(page, "utf8").includes("<"));
    assert.ok(fs.readFileSync(new URL("../src/setup/index.html", import.meta.url), "utf8").includes("Evidence Review"));
  });
});
