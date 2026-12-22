/**
 * The MCP stdio server, answering as Python med-lit-mcp 0.4.0's FastMCP (mcp 1.30) answered:
 * the same initialize result, tools/list and prompts/list (from src/surface/surface.json), the
 * same result shapes for tools/call and the same error texts.
 *
 * Transport: newline-delimited JSON-RPC on stdin/stdout. stdout carries only protocol messages;
 * diagnostics go to stderr. Requests are handled concurrently, as FastMCP runs each in its own
 * task, and responses are written as they complete.
 */
import readline from "node:readline";
import { dumps, toJson } from "../compat/json.ts";
import { errorText } from "../compat/py.ts";
import { ValidationError, validate } from "../compat/pydantic.ts";
import surface from "../surface/surface.json" with { type: "json" };

export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", LATEST_PROTOCOL_VERSION];

export type ToolSpec = (typeof surface.tools)[number];
export type PromptSpec = (typeof surface.prompts)[number];

/** A text block, as FastMCP's TextContent. */
export interface TextContent { type: "text"; text: string }

export interface CallContext {
  /** The client's "name version" from initialize, as med-lit records it (None when absent). */
  client: string | null;
  requestRemoval?: () => void;
  compact?: { budget: number; abstracts: boolean; rules: boolean; batchSize: number };
}

export type ToolHandler = (args: Record<string, any>, context: CallContext) => Promise<unknown>;
export type PromptHandler = (args: Record<string, string>) => string;

export interface ServerDefinition {
  name: string;
  version: string;
  instructions: string;
  tools: ToolSpec[];
  prompts: PromptSpec[];
  toolHandlers: Record<string, ToolHandler>;
  promptHandlers: Record<string, PromptHandler>;
  /** Argument preprocessing before validation, by tool and argument (pydantic BeforeValidator). */
  before?: Record<string, Record<string, (value: unknown) => unknown>>;
  /** Tools whose result is a list of content blocks (structured_output=False). */
  unstructured?: Set<string>;
}

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

/** A tool error as FastMCP reports it (its message is the whole text). */
export class ToolError extends Error {}

/** FastMCP's pre_parse_json: a JSON string sent for a non-str argument is decoded first. */
function preParse(schema: any, args: Record<string, unknown>): Record<string, unknown> {
  const out = { ...args };
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties?.[key];
    if (!field || typeof value !== "string") continue;
    const plainStr = field.type === "string" && !field.enum && !field.anyOf && !field.format;
    if (plainStr) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { continue; }
    // FastMCP keeps the string when json.loads gives str, int or float, and bool is an int in
    // Python; null (None), lists and objects replace it.
    if (typeof parsed === "string" || typeof parsed === "number" || typeof parsed === "boolean") continue;
    out[key] = parsed;
  }
  return out;
}

/** FastMCP's handling of a call's arguments: pre_parse_json, BeforeValidators, then the argument model. */
export function checkArguments(
  name: string, spec: ToolSpec, rawArgs: unknown, before: Record<string, (value: unknown) => unknown> = {},
): Record<string, any> {
  const args = preParse(spec.inputSchema, (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>);
  for (const [key, fn] of Object.entries(before)) if (Object.hasOwn(args, key)) args[key] = fn(args[key]);
  const { value, errors } = validate(spec.inputSchema, args);
  if (errors.length) throw new ValidationError(`${name}Arguments`, errors);
  return value as Record<string, any>;
}

export interface ToolProfile {
  instructions: string;
  tools: object[];
  callTool(name: string, args: unknown, context: CallContext): Promise<object>;
}

export function makeServer(def: ServerDefinition, profile?: ToolProfile) {
  const tools = new Map(def.tools.map(t => [t.name, t]));
  const prompts = new Map(def.prompts.map(p => [p.name, p]));
  const context: CallContext = { client: null };

  async function callTool(name: string, rawArgs: unknown, requestRemoval?: () => void): Promise<object> {
    if (profile) return profile.callTool(name, rawArgs, { ...context, requestRemoval });
    const spec = tools.get(name);
    const handler = def.toolHandlers[name];
    if (!spec || !handler) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    try {
      const value = checkArguments(name, spec, rawArgs, def.before?.[name]);
      const result = await handler(value, { ...context });
      return toolResult(name, spec, result, def.unstructured?.has(name) ?? false);
    } catch (error) {
      if (process.env.MED_LIT_DEBUG) process.stderr.write(`${name}: ${error instanceof Error ? error.stack : String(error)}\n`);
      return { content: [{ type: "text", text: `Error executing tool ${name}: ${errorText(error)}` }], isError: true };
    }
  }

  async function handle(request: Message, requestRemoval?: () => void): Promise<object | null> {
    const { id, method, params } = request;
    if (id === undefined || id === null) return null; // a notification
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const err = (code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        const info = params?.clientInfo;
        context.client = info ? `${info.name ?? ""} ${info.version ?? ""}`.trim() : null;
        return ok({
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION,
          capabilities: {
            experimental: {},
            prompts: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            tools: { listChanged: false },
          },
          serverInfo: { name: def.name, version: def.version },
          instructions: profile?.instructions ?? def.instructions,
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: profile?.tools ?? [...tools.values()] });
      case "tools/call": return ok(await callTool(params?.name, params?.arguments, requestRemoval));
      case "prompts/list": return ok({ prompts: [...prompts.values()] });
      case "prompts/get": {
        const spec = prompts.get(params?.name);
        const handler = def.promptHandlers[params?.name];
        if (!spec || !handler) return err(0, `Unknown prompt: ${params?.name}`);
        const args: Record<string, string> = params?.arguments ?? {};
        const missing = (spec.arguments ?? []).filter(a => a.required && !(a.name in args)).map(a => `'${a.name}'`);
        if (missing.length) return err(0, `Missing required arguments: {${missing.join(", ")}}`);
        const text = handler(args);
        return ok({ description: spec.description, messages: [{ role: "user", content: { type: "text", text } }] });
      }
      case "resources/list": return ok({ resources: [] });
      case "resources/templates/list": return ok({ resourceTemplates: [] });
      default:
        if (KNOWN_METHODS.has(method ?? "")) return err(-32601, "Method not found");
        return err(-32602, "Invalid request parameters", "");
    }
  }

  return { handle, callTool, context };
}

/** Methods mcp's server knows but med-lit does not serve: "Method not found". */
const KNOWN_METHODS = new Set([
  "logging/setLevel", "completion/complete", "resources/read", "resources/subscribe", "resources/unsubscribe",
  "tasks/get", "tasks/result", "tasks/list", "tasks/cancel",
]);

/** FastMCP's CallToolResult for a returned value (convert_result + _convert_to_content). */
export function toolResult(name: string, spec: ToolSpec, result: unknown, unstructured: boolean): object {
  if (unstructured) return { content: result as TextContent[], isError: false };
  const content = convertToContent(result);
  const outputSchema = spec.outputSchema as any;
  const wrap = outputSchema?.title === `${name}Output` && outputSchema?.required?.[0] === "result" && Object.keys(outputSchema.properties ?? {}).length === 1;
  return { content, structuredContent: wrap ? { result } : result, isError: false };
}

/** _convert_to_content: a list gives one block per item; a str is the text itself. */
export function convertToContent(result: unknown): TextContent[] {
  if (result === null || result === undefined) return [];
  if (Array.isArray(result)) return result.flatMap(item => convertToContent(item));
  return [{ type: "text", text: typeof result === "string" ? result : toJson(result) }];
}

/** Serve on stdin/stdout until stdin closes, then finish what is running. */
export function serve(def: ServerDefinition, profile?: ToolProfile, hooks?: {
  onInitialize?: (client: string | null) => void;
  beforeToolsList?: (client: string | null, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  let onInitialize = hooks?.onInitialize;
  let discovery: Promise<void> | undefined;
  const connection = new AbortController();
  const server = makeServer(def, profile);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  // mcp writes model_dump_json(by_alias=True, exclude_none=True): compact, UTF-8, floats as 1.0.
  const write = (message: object) => { process.stdout.write(dumps(message, { ensureAscii: false, separators: [",", ":"] }) + "\n"); };
  lines.on("line", line => {
    if (!line.trim()) return;
    let request: Message;
    try { request = JSON.parse(line); }
    catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const job = server.handle(request)
      .then(async response => {
        if (!response) return;
        const beforeList = hooks?.beforeToolsList;
        if (request.method === "tools/list" && beforeList && server.context.client) {
          // A pipelined listing must wait too. Initialize, ping and other requests
          // stay responsive. Setup errors never replace a valid tools response.
          discovery ??= Promise.resolve().then(() => beforeList(server.context.client, connection.signal)).catch(() => {});
          await discovery;
        }
        write(response);
        if (request.method === "initialize" && onInitialize) {
          const notify = onInitialize;
          onInitialize = undefined;
          setImmediate(notify, server.context.client);
        }
      })
      .catch(error => {
        process.stderr.write(`${def.name}: ${error instanceof Error ? error.stack : String(error)}\n`);
        if (request.id !== undefined && request.id !== null) write({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: String(error) } });
      })
      .finally(() => { pending.delete(job); });
    pending.add(job);
  });
  return new Promise(resolve => lines.on("close", () => {
    connection.abort();
    Promise.allSettled([...pending]).then(() => resolve());
  }));
}
