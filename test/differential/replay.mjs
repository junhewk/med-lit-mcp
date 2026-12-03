/**
 * HTTP record and replay for the differential test, for Node: loaded with
 * NODE_OPTIONS="--import <this file>" so the background search process has it too. The same
 * cassette format and keys as py/sitecustomize.py (method and URL, redirects followed).
 */
import fs from "node:fs";
import path from "node:path";

const folder = process.env.MED_LIT_CASSETTE;
const mode = process.env.MED_LIT_CASSETTE_MODE;
const KEPT = ["content-type", "retry-after", "location"];

if (folder && (mode === "record" || mode === "replay")) {
  const realFetch = globalThis.fetch;
  const answers = new Map();
  const served = new Map();
  if (mode === "replay") {
    for (const name of fs.readdirSync(folder).sort()) {
      if (!name.endsWith(".jsonl") || name.startsWith("misses")) continue;
      for (const line of fs.readFileSync(path.join(folder, name), "utf8").split("\n")) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        const key = `${entry.method} ${entry.url}`;
        if (!answers.has(key)) answers.set(key, []);
        answers.get(key).push(entry);
      }
    }
  }
  const write = (name, entry) => fs.appendFileSync(path.join(folder, name), JSON.stringify(entry) + "\n");
  const body = entry => ("body_b64" in entry ? Buffer.from(entry.body_b64, "base64") : Buffer.from(entry.body ?? "", "utf8"));

  globalThis.fetch = async function fetch(input, init = {}) {
    const request = input instanceof Request ? input : null;
    const url = request ? request.url : String(input);
    const method = (init.method ?? request?.method ?? "GET").toUpperCase();
    const key = `${method} ${url}`;
    if (mode === "replay") {
      const options = answers.get(key);
      if (!options) {
        write("misses-node.jsonl", { method, url });
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("not in the cassette"), { code: "ENOTFOUND" }) });
      }
      const index = served.get(key) ?? 0;
      served.set(key, index + 1);
      const entry = options[Math.min(index, options.length - 1)];
      if (entry.error) throw new TypeError("fetch failed", { cause: new Error(entry.error) });
      if (init.signal?.aborted) throw init.signal.reason;
      const status = entry.status;
      const nullBody = [101, 204, 205, 304].includes(status);
      return new Response(nullBody ? null : body(entry), { status, headers: entry.headers });
    }
    let response;
    try {
      response = await realFetch(input, init);
    } catch (error) {
      write(`node-${process.pid}.jsonl`, { method, url, status: 0, headers: {}, error: String(error?.cause?.message ?? error) });
      throw error;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const headers = Object.fromEntries([...response.headers].filter(([k]) => KEPT.includes(k)));
    const entry = { method, url, status: response.status, headers };
    const text = bytes.toString("utf8");
    if (Buffer.from(text, "utf8").equals(bytes)) entry.body = text;
    else entry.body_b64 = bytes.toString("base64");
    write(`node-${process.pid}.jsonl`, entry);
    return new Response([101, 204, 205, 304].includes(response.status) ? null : bytes, { status: response.status, headers: response.headers });
  };
}
