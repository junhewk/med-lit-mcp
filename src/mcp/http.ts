/** Streamable HTTP with JSON responses. med-lit never sends unsolicited events. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { ValueError } from "../compat/py.ts";
import { atomicText } from "../store.ts";
import { selfCommand } from "../entry.ts";
import { watchTask } from "../windows_task.ts";
import { definition } from "../server.ts";
import { compactProfile } from "./compact.ts";
import { LATEST_PROTOCOL_VERSION, makeServer, SUPPORTED_PROTOCOL_VERSIONS, type ServerDefinition } from "./protocol.ts";
import { readState } from "../local_service.ts";
import { PORT, readToken, instancePath, SHUTDOWN_GRACE_MS } from "../local_token.ts";

const BODY_LIMIT = 8 * 1024 * 1024;
const IDLE_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 256;

interface Session {
  server: ReturnType<typeof makeServer>;
  version: string;
  lastUsed: number;
  active: number;
}

export async function listen(
  token: string, port = PORT, def: ServerDefinition = definition(),
  { idleMs = IDLE_MS, maxSessions = MAX_SESSIONS, publishInstance = false, now = Date.now } = {},
) {
  const instance = randomBytes(16).toString("hex");
  const expected = Buffer.from("Bearer " + token);
  const sessions = new Map<string, Session>();
  function expire() {
    const cutoff = now() - idleMs;
    for (const [id, session] of sessions) {
      if (!session.active && session.lastUsed < cutoff) sessions.delete(id);
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    function finish(status: number, body?: object) {
      res.statusCode = status;
      if (body) res.setHeader("Content-Type", "application/json");
      res.end(body ? JSON.stringify(body) : undefined);
    }
    res.setHeader("Cache-Control", "no-store");
    const headers = req.headersDistinct;
    const host = req.headers.host;
    const local = req.socket.localPort;
    if (headers.origin || headers.host?.length !== 1 || (host !== "127.0.0.1:" + local && host !== "localhost:" + local)) {
      return finish(403);
    }
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (headers.authorization?.length !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.setHeader("X-Med-Lit-Instance", instance);
      res.setHeader("WWW-Authenticate", "Bearer");
      return finish(401);
    }
    if (req.url !== "/mcp") return finish(404);
    if (req.method !== "POST" && req.method !== "DELETE") {
      res.setHeader("Allow", "POST, DELETE");
      return finish(405);
    }
    const version = headers["mcp-protocol-version"]?.[0];
    const id = headers["mcp-session-id"]?.[0];
    if ((headers["mcp-protocol-version"]?.length ?? 0) > 1 || (headers["mcp-session-id"]?.length ?? 0) > 1
      || (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version))) return finish(400);
    expire();
    if (req.method === "DELETE") {
      if (!id) return finish(400);
      return finish(sessions.delete(id) ? 200 : 404);
    }
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") return finish(415);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        res.setHeader("Connection", "close");
        req.resume();
        return finish(413);
      }
      chunks.push(chunk);
    }
    let message;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return finish(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string"
      || (message.id !== undefined && typeof message.id !== "number" && typeof message.id !== "string")) {
      return finish(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }
    let session: Session;
    if (message.method === "initialize") {
      if (id !== undefined || message.id === undefined) return finish(400);
      if (sessions.size >= maxSessions) return finish(503);
      const requested = message.params?.protocolVersion;
      session = {
        server: makeServer(def, compactProfile(def, "turn_off")),
        version: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
        lastUsed: now(), active: 0,
      };
      const sessionId = randomBytes(32).toString("hex");
      sessions.set(sessionId, session);
      res.setHeader("Mcp-Session-Id", sessionId);
    } else {
      if (!id) return finish(400);
      const found = sessions.get(id);
      if (!found) return finish(404);
      if (version && version !== found.version) return finish(400);
      session = found;
    }
    session.active++;
    try {
      const result = await session.server.handle(message, () => {
        // The helper can stop this process. Send the complete tool reply first.
        res.once("finish", () => {
          void import("../work_dialog.ts").then(({ dialogHooks }) => {
            dialogHooks.launch("turn_off", () => server.close());
          }).catch(() => {});
        });
      });
      if (!result) return finish(202);
      finish(200, result);
    } finally {
      session.active--;
      session.lastUsed = now();
    }
  }

  const server = http.createServer({ requestTimeout: 30_000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.listen(port, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new ValueError("Another program is using med-lit's port 127.0.0.1:" + port + ".");
    }
    throw error;
  }
  try {
    if (publishInstance) atomicText(instancePath(), instance, { private: true });
  } catch (error) {
    server.close();
    throw error;
  }
  const timer = setInterval(expire, 60_000).unref();
  server.once("close", () => {
    clearInterval(timer);
    sessions.clear();
  });
  return server;
}

export async function main(args: string[]) {
  let marker: string | undefined;
  if (process.platform === "win32" && args.length === 2 && args[0] === "--windows-task" && /^[a-f0-9]{32}$/.test(args[1])) {
    process.env.MED_LIT_CONFIG_DIR = process.cwd();
    marker = path.join(process.cwd(), "work-task-" + args[1]);
    if (!fs.existsSync(marker)) return 0;
  } else if (args.length === 2 && args[0] === "--config-dir") process.env.MED_LIT_CONFIG_DIR = args[1];
  else if (args.length) throw new ValueError("usage: evidence-review serve");
  process.env.MED_LIT_CLIENT = "chatgpt";
  process.env.MED_LIT_LAUNCH_COMMAND = JSON.stringify(selfCommand("mcp"));
  const token = readToken();
  if (!token) throw new ValueError("No local access token. Run evidence-review connect codex first.");
  // The real service publishes its instance on whichever port its state file records.
  const server = await listen(token, readState()?.port ?? PORT, definition(), { publishInstance: true });
  if (marker) {
    // Record the running process without ever recreating a removed enable file.
    try {
      const fd = fs.openSync(marker, "r+");
      try {
        fs.ftruncateSync(fd);
        fs.writeFileSync(fd, String(process.pid));
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      server.close();
      if (!fs.existsSync(marker)) return 0;
      throw error;
    }
    const detach = watchTask(process.stdin, () => process.exit(0));
    // In-chat removal must release the listener even while the success notice
    // is still open or if the helper crashes after unregistering the task.
    const check = setInterval(() => {
      if (!fs.existsSync(marker)) {
        server.close();
        server.closeAllConnections();
      }
    }, 500).unref();
    server.once("close", () => {
      clearInterval(check);
      detach();
      process.stdin.destroy();
    });
  }
  const stop = () => {
    server.close();
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await once(server, "close");
  return 0;
}
