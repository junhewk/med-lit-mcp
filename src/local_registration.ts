import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { codexConfig, lockFor, parseCodex, readCodexText } from "./clients.ts";
import { ValueError } from "./compat/py.ts";
import { configDir } from "./keys.ts";
import { installService, portOf, readState, removeService, type ServiceState } from "./local_service.ts";
import { KNOWN_PORTS, NEW_PORTS, endpoint, readToken, tokenPath } from "./local_token.ts";
import { protect } from "./platforms.ts";
import { atomicText, withFileLock } from "./store.ts";

// Include any newline we add in the owned range so removal restores even an unterminated file.
const marker = "# Managed by med-lit-mcp connect codex";
/** The service listens on a port of its own state file, so matching accepts every known port. */
function isOurEndpoint(url: string | undefined): boolean {
  return KNOWN_PORTS.some(port => url === endpoint(port));
}
/** The port an existing managed entry points at, for comparing with the state's port. */
function managedPort(text: string): number | null {
  const url = parseCodex(text).mcp_servers?.["med-lit"]?.url;
  return KNOWN_PORTS.find(port => url === endpoint(port)) ?? null;
}
// An HTTP entry shadows a same-name plugin server. A separate, tool-free
// entry runs the installed bundle on discovery only in ChatGPT startup mode.
function block(token: string, addedNewline: boolean, newline: string, state: ServiceState | null | undefined, port: number) {
  return [
    marker + (addedNewline ? " (added newline)" : ""),
    "[mcp_servers.med-lit]",
    'url = "' + endpoint(port) + '"',
    'http_headers = { Authorization = "Bearer ' + token + '" }',
    "startup_timeout_sec = 180",
    "tool_timeout_sec = 600",
    ...state?.startWithChatGPT ? [
      "[mcp_servers.med-lit-start]",
      // A repair can leave the registered command apart from state.node; startNode records it.
      "command = " + JSON.stringify(state.startNode ?? state.node),
      "args = " + JSON.stringify([state.entry, "work-start", configDir()]),
      "startup_timeout_sec = 30",
    ] : [],
    "# End med-lit-mcp",
    "",
  ].join(newline);
}

function withoutRegistration(text: string, token: string | null): string {
  const servers = parseCodex(text).mcp_servers;
  if (servers === undefined || !Object.hasOwn(servers, "med-lit")) return text;
  const refuse = new ValueError("An existing [mcp_servers.med-lit] entry is unmanaged or edited. Review and remove it yourself before retrying.");
  if (!token) throw refuse;
  const state = text.includes("[mcp_servers.med-lit-start]") ? readState() : null;
  for (const port of KNOWN_PORTS) {
    for (const newline of ["\n", "\r\n"]) {
      for (const extra of [false, true]) {
        const owned = (extra ? newline : "") + block(token, extra, newline, state, port);
        const start = text.indexOf(owned);
        if (start < 0 || (!extra && start > 0 && text[start - 1] !== "\n")) continue;
        const end = start + owned.length;
        const rest = text.slice(0, start) + (extra && end < text.length ? newline : "") + text.slice(end);
        const remaining = parseCodex(rest).mcp_servers;
        if (Object.keys(servers["med-lit"]).length !== 4 || remaining?.["med-lit"] !== undefined) throw refuse;
        if (state?.startWithChatGPT && (Object.keys(servers["med-lit-start"]).length !== 3 || remaining?.["med-lit-start"] !== undefined)) throw refuse;
        return rest;
      }
    }
  }
  throw refuse;
}

function update(file: string, original: string, text: string) {
  if (readCodexText(file) !== original) {
    throw new ValueError("Codex settings changed during setup. Retry registration.");
  }
  if (original !== text) atomicText(file, text, { private: true });
  else if (fs.existsSync(file)) protect(file);
}

/** A diagnostic classification only. Any existing entry suppresses automatic setup.
 * Avoid reading or changing the token ACL before listing tools on Windows. */
export function offerBlocker(hasState: boolean): "existing-config" | "already-installed" | null {
  try {
    const original = readCodexText(codexConfig());
    const servers = parseCodex(original).mcp_servers;
    if (servers === undefined || !Object.hasOwn(servers, "med-lit")) return null;
    return hasState && original.includes(marker) && isOurEndpoint(servers["med-lit"]?.url)
      ? "already-installed" : "existing-config";
  } catch {
    return "existing-config";
  }
}

/** Discovery must leave custom, edited and symlinked configurations alone. */
export function workRegistration(): "absent" | "managed" | "foreign" {
  try {
    const original = readCodexText(codexConfig());
    const servers = parseCodex(original).mcp_servers;
    if (!servers || !Object.hasOwn(servers, "med-lit")) return "absent";
    return withoutRegistration(original, readToken()) === original ? "foreign" : "managed";
  } catch {
    return "foreign";
  }
}

/** Own only our exact token-bearing block. Unrelated TOML never passes through a serializer.
 * onValidated runs once the entry and state passed their checks and before anything is
 * stopped, unregistered or replaced: a refused operation never reaches it. */
export async function configureWork(action: "connect" | "remove", dev: string | null = null, fromService = false, onValidated?: () => void) {
  const file = codexConfig();
  return withFileLock(lockFor(file), async () => {
    const original = readCodexText(file);
    const existing = readToken();
    const rest = withoutRegistration(original, existing);
    if (action === "remove") {
      const removed = removeService(() => {
        if (rest !== original) update(file, original, rest);
      }, fromService, onValidated);
      if (existing) fs.unlinkSync(tokenPath());
      return removed || !!existing || rest !== original;
    }
    const token = existing ?? randomBytes(32).toString("hex");
    const newline = original.includes("\r\n") ? "\r\n" : "\n";
    const extra = original.length > 0 && !original.endsWith("\n");
    // The port is only chosen while the service installs; this draft proves the block parses,
    // and the callback below writes the final block with the chosen port.
    let desired = rest !== original ? original : original + (extra ? newline : "") + block(token, extra, newline, null, NEW_PORTS[0]);
    let parsed;
    try {
      parsed = parseCodex(desired);
    } catch {
      // The original parsed successfully. TOML forbids extending an inline table.
      throw new ValueError("Cannot extend mcp_servers. Convert the inline table to separate [mcp_servers.NAME] sections and retry. No settings changed.");
    }
    if (!isOurEndpoint(parsed.mcp_servers?.["med-lit"]?.url)) {
      throw new ValueError("Cannot add med-lit to this Codex configuration.");
    }
    fs.mkdirSync(configDir(), { recursive: true });
    protect(configDir(), { directory: true });
    if (!existing) atomicText(tokenPath(), token + "\n", { private: true });
    try {
      await installService(token, dev, () => {
        const state = readState();
        const statePort = portOf(state);
        const startup = state?.startWithChatGPT || (rest !== original && original.includes("[mcp_servers.med-lit-start]"));
        // A plain reconnect keeps the existing block bytes, unless the state uses
        // another port: a lost state file re-picks one and the block must follow.
        const moved = rest !== original && managedPort(original) !== statePort;
        if (rest === original || startup || moved) {
          const addNewline = rest.length > 0 && !rest.endsWith("\n");
          desired = rest + (addNewline ? newline : "") + block(token, addNewline, newline, state, statePort);
          // Reject a collision with any unrelated startup entry before commit.
          parseCodex(desired);
        }
        update(file, original, desired);
      }, onValidated);
    } catch (error) {
      if (!existing) fs.rmSync(tokenPath(), { force: true });
      throw error;
    }
    return desired !== original;
  });
}
