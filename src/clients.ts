/** Native MCP registration for Codex / ChatGPT desktop and pi (their own configuration files) (clients.py). */
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { JSONDecodeError, dumps, loads } from "./compat/json.ts";
import { exists, resolvePath } from "./compat/paths.ts";
import { ValueError, same } from "./compat/py.ts";
import { type TomlValue, TomlUnsupported, addTable, removeTable, replaceTable, updateTable } from "./compat/tomlkit.ts";
import { expanduser, home } from "./config.ts";
import { atomicText, withFileLock } from "./store.ts";
import { VERSION } from "./version.ts";

export const SERVER_NAME = "med-lit";
export const CLIENT_NAMES: Record<string, string> = {
  hermes: "Hermes", "claude-code": "Claude Code", codex: "Codex", pi: "pi", chatgpt: "ChatGPT", agent: "your agent",
};

/**
 * Forward launch metadata and local routing, never contact details or database keys.
 *
 * Port: PATH is added, with the folder of the registered executable (Node's) first. GUI clients
 * (ChatGPT/Codex desktop, Hermes Desktop) may start the server with a PATH that lacks Node's
 * folder, and npm's launchers (npx itself and the med-lit-mcp bin it runs) start with
 * `#!/usr/bin/env node`. Python's uvx launcher needed nothing on PATH.
 */
export function serverEnvironment(command: string[], client: string): Record<string, string> {
  const env: Record<string, string> = { MED_LIT_CLIENT: client, MED_LIT_LAUNCH_COMMAND: dumps(command) };
  for (const name of ["HERMES_HOME", "MED_LIT_CONFIG_DIR", "MED_LIT_STATE_DIR", "MED_LIT_PROJECTS_DIR",
    "BROWSER", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[name]) env[name] = process.env[name]!;
  }
  const searchPath = launchPath(command);
  if (searchPath) env.PATH = searchPath;
  return env;
}

/**
 * Put the executable's folder first in the existing registration's PATH or this setup's PATH.
 * Keep the other folders for tools such as a browser opener or Hermes. A relative command
 * uses the client's own PATH.
 */
export function launchPath(command: string[], searchPath = process.env.PATH ?? ""): string | null {
  if (!command.length || !path.isAbsolute(command[0])) return null;
  const folder = path.dirname(command[0]);
  const current = searchPath.split(path.delimiter).filter(part => part && part !== folder);
  return [folder, ...current].join(path.delimiter);
}

export class RegistrationConflict extends ValueError { override readonly pyType: string = "RegistrationConflict"; }
export class ClientConfigurationError extends ValueError { override readonly pyType: string = "ClientConfigurationError"; }

export function codexConfig(): string {
  return path.join(resolvePath(expanduser(process.env.CODEX_HOME || path.join(home(), ".codex"))), "config.toml");
}

export function readCodexText(file: string): string {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) {
    throw new ClientConfigurationError("Codex config.toml is a symbolic link. Use a regular file before registering or removing med-lit.");
  }
  return info ? fs.readFileSync(file, "utf8") : "";
}

export interface CodexRegistration {
  command: string; args: string[]; startup_timeout_sec: number; tool_timeout_sec: number; env: Record<string, string>;
}

export function registration(command: string[], options: { client?: string } = {}): CodexRegistration {
  const client = options.client ?? "codex";
  return { command: command[0], args: command.slice(1), startup_timeout_sec: 180, tool_timeout_sec: 600, env: serverEnvironment(command, client) };
}

/** Path.with_suffix(".med-lit.lock"): the config file's lock beside it. */
export const lockFor = (file: string): string => file.slice(0, file.length - path.extname(file).length) + ".med-lit.lock";

const readText = (file: string): string => (exists(file) ? fs.readFileSync(file, "utf8") : "");

const isMapping = (v: unknown): v is Record<string, any> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

/** list(existing.get("args", [])) */
function asList(v: unknown): unknown[] {
  if (v === undefined) return [];
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [...v];
  if (isMapping(v)) return Object.keys(v);
  return [v];
}

export function parseCodex(original: string): Record<string, any> {
  try {
    return parseToml(original) as Record<string, any>;
  } catch {
    throw new ClientConfigurationError("Codex configuration is invalid. Fix it before retrying; the file was not changed.");
  }
}

/** tomlkit's edit for a configuration shape the port's editor does not handle (see compat/tomlkit.ts). */
function edited<T>(edit: () => T): T {
  try {
    return edit();
  } catch (error) {
    if (error instanceof TomlUnsupported) {
      throw new ClientConfigurationError("Cannot edit this TOML layout. Use separate [mcp_servers.NAME] sections instead of an inline table or dotted keys. The file was not changed.");
    }
    throw error;
  }
}

/**
 * register_codex's change to config.toml's text: the new text, or null when the registration is
 * already there. Raises RegistrationConflict or ClientConfigurationError as Python did.
 */
export function codexEdit(original: string, command: string[], desired: CodexRegistration, replace: boolean): string | null {
  const document = parseCodex(original);
  const servers = Object.hasOwn(document, "mcp_servers") ? document.mcp_servers : {};
  if (!isMapping(servers)) {
    throw new ClientConfigurationError("The client MCP configuration is invalid; the file was not changed.");
  }
  const value = desired as unknown as Record<string, TomlValue>;
  const existing = Object.hasOwn(servers, SERVER_NAME) ? servers[SERVER_NAME] : undefined;
  if (existing === undefined) return edited(() => addTable(original, "mcp_servers", SERVER_NAME, value));
  if (!isMapping(existing)) {
    throw new ClientConfigurationError("The existing med-lit configuration is invalid; the file was not changed.");
  }
  const sameCommand = same(existing.command, command[0]) && same(asList(existing.args), command.slice(1));
  const conflicting = !sameCommand || existing.enabled === false
    || ["url", "env_vars", "cwd"].some(k => Object.hasOwn(existing, k))
    || (Object.hasOwn(existing, "env") && !same(existing.env, desired.env));
  if (conflicting && !replace) throw new RegistrationConflict("med-lit already has a different registration. Replace it?");
  if (conflicting) return edited(() => replaceTable(original, "mcp_servers", SERVER_NAME, value));
  if (Object.entries(value).every(([k, v]) => same(Object.hasOwn(existing, k) ? existing[k] : null, v))) return null;
  return edited(() => updateTable(original, "mcp_servers", SERVER_NAME, value));
}

/** Write one table, retaining unrelated TOML and existing per-tool policy. */
export async function registerCodex(command: string[], options: { replace?: boolean; client?: string } = {}): Promise<string> {
  const { replace = false, client = "codex" } = options;
  const file = codexConfig();
  const written = await withFileLock(lockFor(file), () => {
    const original = readCodexText(file);
    if (original.includes("# Managed by med-lit-mcp connect codex")) {
      throw new ClientConfigurationError("Use connect codex to update the med-lit background service.");
    }
    const text = codexEdit(original, command, registration(command, { client }), replace);
    if (text === null) return false;
    if (readCodexText(file) !== original) {
      throw new ClientConfigurationError("Client settings changed during setup. Retry registration.");
    }
    atomicText(file, text);
    return true;
  });
  return written
    ? "registered; restart the client or start a new conversation"
    : "already registered; restart the client or start a new conversation";
}

/**
 * Remove med-lit's table from Codex's config.toml, keeping everything else (new in the port, for
 * `med-lit-mcp remove codex`). True when a registration was removed.
 */
export async function unregisterCodex(): Promise<boolean> {
  const file = codexConfig();
  return withFileLock(lockFor(file), () => {
    const original = readCodexText(file);
    const document = parseCodex(original);
    const servers = Object.hasOwn(document, "mcp_servers") ? document.mcp_servers : {};
    if (!isMapping(servers) || !Object.hasOwn(servers, SERVER_NAME)) return false;
    const text = edited(() => removeTable(original, "mcp_servers", SERVER_NAME));
    if (text === null) throw new ClientConfigurationError("The existing med-lit configuration is invalid; the file was not changed.");
    if (readCodexText(file) !== original) {
      throw new ClientConfigurationError("Client settings changed during setup. Retry registration.");
    }
    atomicText(file, text);
    return true;
  });
}

/** pi's user-level MCP file: mcp.json in its agent directory ($PI_CODING_AGENT_DIR or ~/.pi/agent). */
export function piConfig(): string {
  return path.join(resolvePath(expanduser(process.env.PI_CODING_AGENT_DIR || path.join(home(), ".pi", "agent"))), "mcp.json");
}

export function piRegistration(command: string[]): Record<string, unknown> {
  // Only med-lit's own entry: its tools are declared directly (a fixed, small set the workflow uses
  // every turn), the scheduled-bot tools stay hidden. pi's model, login and settings are not touched.
  return {
    command: command[0],
    args: command.slice(1),
    timeout: 600,
    exposure: "direct",
    toolExposure: { "bot_*": "hidden" },
    description: "Staged medical literature review: search, screening, fetch and an evidence-linked wiki",
  };
}

const isDict = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

function parsePi(original: string): Record<string, any> {
  let document: unknown;
  try {
    document = original.trim() ? loads(original) : {};
  } catch (error) {
    if (error instanceof JSONDecodeError) {
      throw new ClientConfigurationError("pi's mcp.json is invalid. Fix it before retrying; the file was not changed.");
    }
    throw error;
  }
  if (!isDict(document)) throw new ClientConfigurationError("pi's mcp.json has no valid mcpServers object; the file was not changed.");
  if (!Object.hasOwn(document, "mcpServers")) document.mcpServers = {};
  if (!isDict(document.mcpServers)) {
    throw new ClientConfigurationError("pi's mcp.json has no valid mcpServers object; the file was not changed.");
  }
  return document;
}

/** Write the med-lit entry of pi's mcp.json, keeping every other server and setting in the file. */
export async function registerPi(command: string[], options: { replace?: boolean } = {}): Promise<string> {
  const replace = options.replace ?? false;
  const file = piConfig();
  const early = await withFileLock(lockFor(file), () => {
    const original = readText(file);
    const document = parsePi(original);
    const servers = document.mcpServers;
    const desired = piRegistration(command);
    const existing = Object.hasOwn(servers, SERVER_NAME) ? servers[SERVER_NAME] : undefined;
    const sameCommand = isDict(existing) && same(Object.hasOwn(existing, "command") ? existing.command : null, command[0])
      && same(Object.hasOwn(existing, "args") ? existing.args : null, command.slice(1));
    if (sameCommand && !replace) {
      // Keep the researcher's own changes to the entry (for example exposure set in /mcp).
      return "already registered; start a new pi session (or /reload)";
    }
    if (existing !== undefined && !replace) throw new RegistrationConflict("med-lit already has a different registration in pi. Replace it?");
    servers[SERVER_NAME] = desired;
    if (exists(file) && fs.readFileSync(file, "utf8") !== original) {
      throw new ClientConfigurationError("pi's mcp.json changed during setup. Retry registration.");
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicText(file, dumps(document, { indent: 2 }) + "\n");
    return null;
  });
  if (early !== null) return early;
  return (
    "registered in pi's mcp.json; start a new pi session (or /reload). For subagent workers and the "
    + `research policy, install the med-lit pi package: ${PI_PACKAGE_HINT}`
  );
}

/** Remove med-lit's entry from pi's mcp.json (new in the port, for `med-lit-mcp remove pi`). */
export async function unregisterPi(): Promise<boolean> {
  const file = piConfig();
  return withFileLock(lockFor(file), () => {
    const original = readText(file);
    if (!original.trim()) return false;
    const document = parsePi(original);
    if (!Object.hasOwn(document.mcpServers, SERVER_NAME)) return false;
    delete document.mcpServers[SERVER_NAME];
    if (exists(file) && fs.readFileSync(file, "utf8") !== original) {
      throw new ClientConfigurationError("pi's mcp.json changed during setup. Retry registration.");
    }
    atomicText(file, dumps(document, { indent: 2 }) + "\n");
    return true;
  });
}

export const PI_PACKAGE_HINT = `pi install git:github.com/junhewk/med-lit-mcp@v${VERSION}`;
