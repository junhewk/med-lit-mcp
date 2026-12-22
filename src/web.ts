/** Optional local viewer: runs, screening decisions, fetched text, and each project's wiki (web.py). */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ArgumentParser } from "./compat/argparse.ts";
import { JSONDecodeError, dumps, loads } from "./compat/json.ts";
import { globChildFiles, isFile, resolvePath } from "./compat/paths.ts";
import { KeyError, TypeError_, ValueError, errorText, isOSError, repr } from "./compat/py.ts";
import { unquote } from "./compat/url.ts";
import { stateDir } from "./config.ts";
import { WORK, getProject, listProjects, locate } from "./projects.ts";
import { summary } from "./runs.ts";
import { review } from "./screening.ts";
import { RUN_FILE, RUN_ID, database, questionText, readJson } from "./store.ts";

const RESPONSES: Record<number, [string, string]> = {
  301: ["Moved Permanently", "Object moved permanently -- see URI list"],
  400: ["Bad Request", "Bad request syntax or unsupported method"],
  403: ["Forbidden", "Request forbidden -- authorization will not help"],
  404: ["Not Found", "Nothing matches the given URI"],
  413: ["Request Entity Too Large", "Entity is too large"],
  415: ["Unsupported Media Type", "Entity body in unsupported format"],
  501: ["Not Implemented", "Server does not support this operation"],
};

const MIME: Record<string, string> = {
  ".html": "text/html", ".htm": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".ico": "image/vnd.microsoft.icon", ".txt": "text/plain", ".md": "text/markdown", ".map": "application/json",
  ".woff": "font/woff", ".woff2": "font/woff2", ".webp": "image/webp",
};

const htmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** str() of a JSON value. */
const pyStr = (v: unknown): string => (typeof v === "string" ? v : repr(v));

/** value[key] of a parsed request: KeyError for a missing key, TypeError for a value that is not an object. */
function item(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") throw new TypeError_(`'${value === null ? "NoneType" : typeof value}' object is not subscriptable`);
  if (Array.isArray(value)) throw new TypeError_("list indices must be integers or slices, not str");
  if (!Object.hasOwn(value, key)) throw new KeyError(key);
  return (value as Record<string, unknown>)[key];
}

/** Path comparison as pathlib sorts: part by part, in code-point order. */
function comparePaths(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

/** root.rglob("*.md"): every file or folder below root whose name ends in .md (hidden ones too). */
function markdownBelow(root: string): string[][] {
  const found: string[][] = [];
  const visit = (folder: string, parts: string[]) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = [...parts, entry.name];
      if (entry.name.endsWith(".md")) found.push(relative);
      if (entry.isDirectory()) visit(path.join(folder, entry.name), relative);
    }
  };
  visit(root, []);
  return found.sort(comparePaths);
}

export class Handler {
  constructor(readonly directory: string) {}

  /** The request handler for node:http. */
  readonly listener = (request: http.IncomingMessage, response: http.ServerResponse): void => {
    void this.handle(request, response).catch(() => response.destroy());
  };

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const method = request.method ?? "";
    if (method === "GET") return this.doGet(request, response);
    if (method === "HEAD") return this.serveFile(request.url ?? "/", response, true);
    if (method === "POST") {
      if (request.url === "/api/review") return this.reviewArticle(request, response);
      return this.sendError(response, 404);
    }
    if (method === "PUT" || method === "DELETE") return this.sendError(response, 404);
    return this.sendError(response, 501, `Unsupported method (${repr(method)})`);
  }

  private async doGet(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const target = request.url ?? "/";
    const urlPath = target.split("?")[0].split("#")[0];
    const parts = urlPath.replace(/^\/+|\/+$/g, "").split("/").map(part => unquote(part));
    try {
      if (parts[0] === "api" && parts[1] === "runs") {
        await this.runs(parts.slice(2), response);
      } else if (parts[0] === "api" && parts[1] === "projects" && parts.length >= 4) {
        await this.wiki(parts[2], parts[3], parts.slice(4).join("/"), response);
      } else {
        const file = this.translatePath(target);
        const name = path.basename(file);
        await this.serveFile(!fs.existsSync(file) && !name.includes(".") ? "/index.html" : target, response, false);
      }
    } catch (error) {
      if (isOSError(error) || error instanceof ValueError || error instanceof JSONDecodeError || isSqliteError(error)) {
        this.jsonResponse(response, 404, { error: errorText(error) });
        return;
      }
      throw error;
    }
  }

  /** SimpleHTTPRequestHandler.translate_path: the file under the viewer folder a URL names. */
  private translatePath(target: string): string {
    const urlPath = unquote(target.split("?")[0].split("#")[0]);
    const trailing = urlPath.endsWith("/");
    const words = urlPath.split("/").filter(word => word && word !== "." && word !== ".." && !word.includes(path.sep) && !/^[A-Za-z]:/.test(word));
    let file = path.join(this.directory, ...words);
    if (trailing) file += path.sep;
    return file;
  }

  /** SimpleHTTPRequestHandler's GET and HEAD for files of the viewer folder. */
  private async serveFile(target: string, response: http.ServerResponse, head: boolean): Promise<void> {
    let file = this.translatePath(target);
    let stat: fs.Stats | null = null;
    try { stat = fs.statSync(file); } catch { stat = null; }
    if (stat?.isDirectory()) {
      const urlPath = target.split("?")[0].split("#")[0];
      if (!urlPath.endsWith("/")) {
        response.writeHead(301, { Location: urlPath + "/" + target.slice(urlPath.length), "Content-Length": "0" });
        response.end();
        return;
      }
      file = path.join(file, "index.html");
      try { stat = fs.statSync(file); } catch { stat = null; }
    }
    if (!stat || !stat.isFile() || file.endsWith(path.sep)) return this.sendError(response, 404, "File not found");
    const body = fs.readFileSync(file);
    response.writeHead(200, {
      "Content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": String(body.length),
      "Last-Modified": stat.mtime.toUTCString(),
    });
    response.end(head ? undefined : body);
  }

  private async runs(rest: string[], response: http.ServerResponse): Promise<void> {
    if (!rest.length) {
      const values: Record<string, any>[] = [];
      for (const entry of await listProjects()) {
        if (!entry.available) continue;
        const project = getProject(entry.project as string);
        for (const file of globChildFiles(project.runs, RUN_FILE)) {
          try {
            const manifest = readJson(file);
            values.push({
              ...summary(manifest),
              project: project.name,
              created_at: item(manifest, "created_at"),
              question: questionText(path.dirname(file)),
            });
          } catch (error) {
            if (isOSError(error) || error instanceof ValueError || error instanceof KeyError || error instanceof JSONDecodeError) continue;
            throw error;
          }
        }
      }
      // sort(key=created_at, reverse=True): stable, newest first.
      values.sort((a, b) => (a.created_at === b.created_at ? 0 : a.created_at < b.created_at ? 1 : -1));
      this.jsonResponse(response, 200, { runs: values.slice(0, 200) });
      return;
    }
    if (!RUN_ID.test(rest[0])) {
      this.jsonResponse(response, 404, { error: "Not found" });
      return;
    }
    const [project, runPath] = locate(rest[0]);
    if (rest.length === 3 && rest[1] === "articles") {
      const row = database(project.db, conn => conn.execute(
        `SELECT uid, title, full_text, content_type, COALESCE(source_url, url) AS url, doi
                       FROM articles WHERE uid=?`,
        [rest[2]],
      ).fetchone());
      if (row) this.jsonResponse(response, 200, { ...row });
      else this.jsonResponse(response, 404, { error: "Article not fetched" });
      return;
    }
    const manifest = readJson(path.join(runPath, RUN_FILE));
    this.jsonResponse(response, 200, {
      project: project.name,
      summary: summary(manifest),
      articles: Object.entries(manifest.articles as Record<string, any>).map(([uid, entry]) => ({
        uid,
        title: Object.hasOwn(entry.record, "title") ? entry.record.title : null,
        fetch: entry.fetch,
        wiki: entry.wiki,
        screening: Object.hasOwn(entry, "screening") ? entry.screening : null,
        error: Object.hasOwn(entry, "error") ? entry.error : null,
      })),
    });
  }

  private async wiki(name: string, action: string, relative: string, response: http.ServerResponse): Promise<void> {
    const root = resolvePath(getProject(name).root);
    if (action === "index") {
      const pages = markdownBelow(root).slice(0, 500)
        .filter(parts => !parts.includes(WORK))
        .map(parts => ({ title: path.parse(parts[parts.length - 1]).name, path: parts.join(path.sep) }));
      this.jsonResponse(response, 200, { project: name, pages });
      return;
    }
    const target = resolvePath(path.join(root, relative));
    const inside = path.relative(root, target);
    const within = inside === "" || (!inside.startsWith("..") && !path.isAbsolute(inside));
    if (action !== "page" || !within || inside.split(path.sep).includes(WORK) || path.extname(target) !== ".md" || !isFile(target)) {
      this.sendError(response, 404);
      return;
    }
    const body = fs.readFileSync(target);
    response.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Length": String(body.length) });
    response.end(body);
  }

  private async reviewArticle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const type = String(request.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
    if (type !== "application/json") return this.sendError(response, 415, "JSON content type required");
    const origin = request.headers.origin;
    if (origin && netloc(origin) !== request.headers.host) return this.sendError(response, 403, "Cross-origin review is not allowed");
    try {
      const sizeText = String(request.headers["content-length"] ?? "0").trim();
      if (!/^[+-]?\d+$/.test(sizeText)) throw new ValueError(`invalid literal for int() with base 10: ${repr(String(request.headers["content-length"]))}`);
      const size = Number(sizeText);
      if (size < 1 || size > 8192) return this.sendError(response, 413);
      const value = loads((await readBody(request)).subarray(0, size).toString("utf8"));
      const result = await review(
        pyStr(item(value, "run_id")), pyStr(item(value, "uid")),
        pyStr(item(value, "decision")), pyStr(item(value, "reason")), { client: "med-lit-viewer" },
      );
      this.jsonResponse(response, 200, result);
    } catch (error) {
      if (isOSError(error) || error instanceof ValueError || error instanceof KeyError || error instanceof TypeError_
        || error instanceof JSONDecodeError) {
        this.jsonResponse(response, 400, { error: errorText(error) });
        return;
      }
      throw error;
    }
  }

  private jsonResponse(response: http.ServerResponse, code: number, value: unknown): void {
    const body = Buffer.from(dumps(value, { ensureAscii: false }), "utf8");
    response.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(body.length) });
    response.end(body);
  }

  /** BaseHTTPRequestHandler.send_error: Python's HTML error page. */
  private sendError(response: http.ServerResponse, code: number, message?: string): void {
    const [short, explain] = RESPONSES[code] ?? ["", ""];
    const text = htmlEscape(message ?? short);
    const body = Buffer.from(
      "<!DOCTYPE HTML>\n<html lang=\"en\">\n    <head>\n        <meta charset=\"utf-8\">\n        <title>Error response</title>\n"
      + "    </head>\n    <body>\n        <h1>Error response</h1>\n"
      + `        <p>Error code: ${code}</p>\n        <p>Message: ${text}.</p>\n        <p>Error code explanation: ${code} - ${explain}.</p>\n`
      + "    </body>\n</html>\n",
      "utf8",
    );
    response.writeHead(code, message ?? short, { Connection: "close", "Content-Type": "text/html;charset=utf-8", "Content-Length": String(body.length) });
    response.end(body);
  }
}

const isSqliteError = (error: unknown): boolean => error instanceof Error && (error as { code?: string }).code === "ERR_SQLITE_ERROR";

/** urlsplit(origin).netloc */
function netloc(url: string): string {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url);
  return match ? match[1] : "";
}

function readBody(request: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

const USAGE = "usage: evidence-review-viewer [-h] [--directory DIRECTORY] [--host HOST] [--port PORT]";
const HELP = `${USAGE}

options:
  -h, --help            show this help message and exit
  --directory DIRECTORY
  --host HOST
  --port PORT
`;

/** `evidence-review-viewer` (`evidence-review viewer`): serve until stopped. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { loadIntoEnviron } = await import("./keys.ts");
  loadIntoEnviron();
  const parser = new ArgumentParser("evidence-review-viewer", USAGE, HELP, [
    { dest: "help", flags: ["-h", "--help"], action: "help" },
    { dest: "directory", flags: ["--directory"], default: fileURLToPath(new URL("./viewer", import.meta.url)) },
    { dest: "host", flags: ["--host"], default: "127.0.0.1" },
    { dest: "port", flags: ["--port"], int: true, default: 3000 },
  ]);
  const args = parser.parseArgs(argv);
  const handler = new Handler(path.resolve(args.directory));
  const server = http.createServer(handler.listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(args.port, args.host, () => resolve());
  });
  process.stdout.write(`Evidence Review viewer on http://${args.host}:${args.port} (projects: ${path.join(stateDir(), "projects.json")})\n`);
  return new Promise<number>(resolve => server.on("close", () => resolve(0)));
}
