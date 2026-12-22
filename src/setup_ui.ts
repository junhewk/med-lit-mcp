/** Short-lived local settings form. Private input never passes through the model (setup_ui.py). */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import readline from "node:readline";
import { JSONDecodeError, dumps, loads } from "./compat/json.ts";
import { isDir, isFile } from "./compat/paths.ts";
import { KeyError, PY_WS, PermissionError_, PyException, SystemExit, TimeoutError_, TypeError_, ValueError, errorText, isOSError } from "./compat/py.ts";
import { quote, quotePlus } from "./compat/url.ts";
import * as clients from "./clients.ts";
import { EMAIL_FULL, type SetupArgs, serverCommand, spawnArgs, which } from "./cli_setup.ts";
import { projectsDir, userPath } from "./config.ts";
import * as keys from "./keys.ts";
import { atomicText, withFileLock } from "./store.ts";

/** A message safe to display in the settings form. */
export class SettingsError extends ValueError { override readonly pyType: string = "SettingsError"; }
/** mcp.shared.exceptions.McpError: an error answer from the server. */
export class McpError extends PyException { override readonly pyType: string = "McpError"; }

const strip = (s: string): string => s.replace(new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "gu"), "");
const monotonic = (): number => performance.now() / 1000;

/** threading.Event */
export class Event {
  private flag = false;
  private waiters: (() => void)[] = [];
  isSet(): boolean { return this.flag; }
  set(): void {
    this.flag = true;
    for (const waiter of this.waiters.splice(0)) waiter();
  }
  /** Wait up to timeout seconds; whether the event is set. */
  wait(timeout: number | null = null): Promise<boolean> {
    if (this.flag) return Promise.resolve(true);
    return new Promise(resolve => {
      let timer: NodeJS.Timeout | null = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        resolve(this.flag);
      };
      this.waiters.push(done);
      if (timeout !== null) {
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter(w => w !== done);
          resolve(this.flag);
        }, timeout * 1000);
        timer.unref();
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The operating system's folder chooser

const MAC_SCRIPT = `on run argv
try
set initialFolder to path to home folder
if (count of argv) > 0 then
try
set initialFolder to POSIX file (item 1 of argv) as alias
end try
end if
return POSIX path of (choose folder with prompt "Choose a folder for Evidence Review reviews" default location initialFolder)
on error number -128
return ""
end try
end run`;

const WINDOWS_SCRIPT = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);
Add-Type -AssemblyName System.Windows.Forms;
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;
$dialog.Description = 'Choose a folder for Evidence Review reviews';
$dialog.SelectedPath = $env:MED_LIT_FOLDER_PICKER_INITIAL;
try { if ($dialog.ShowDialog() -eq 'OK') { Write-Output $dialog.SelectedPath } }
finally { $dialog.Dispose() }`;

/** Open the OS folder dialog. Cancellation leaves the typed path intact. */
export async function chooseFolder(folder: string): Promise<string | null> {
  let command: string[];
  let env: NodeJS.ProcessEnv | undefined;
  if (process.platform === "darwin") {
    command = ["/usr/bin/osascript", "-e", MAC_SCRIPT, folder];
  } else if (process.platform === "win32") {
    command = ["powershell.exe", "-NoLogo", "-NoProfile", "-STA", "-Command", WINDOWS_SCRIPT];
    env = { ...process.env, MED_LIT_FOLDER_PICKER_INITIAL: folder };
  } else {
    throw new SettingsError("Folder selection is available on macOS and Windows. Enter a folder path instead.");
  }
  const result = await new Promise<{ code: number | null; stdout: string } | null>(resolve => {
    const child = spawn(command[0], command.slice(1), { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
    const out: Buffer[] = [];
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 180_000);
    child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr!.resume();
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out).toString("utf8") }); });
  });
  if (!result || result.code) throw new SettingsError("Could not open the folder chooser. Enter a folder path instead.");
  return strip(result.stdout) || null;
}

// ---------------------------------------------------------------------------------------------
// The connection check: a small MCP client over stdio, as mcp's stdio_client and ClientSession

/** mcp's get_default_environment(): only these variables reach the server. */
function defaultEnvironment(): Record<string, string> {
  const names = process.platform === "win32"
    ? ["APPDATA", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE", "SYSTEMDRIVE",
      "SYSTEMROOT", "TEMP", "USERNAME", "USERPROFILE"]
    : ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value === undefined || value.startsWith("()")) continue;
    env[name] = value;
  }
  return env;
}

/** Exercise the actual launcher and MCP handshake, without writing review data. */
export async function checkConnection(command: string[]): Promise<Record<string, unknown>> {
  const [file, args, options] = spawnArgs(command);
  const child: ChildProcess = spawn(file, args, { ...options, env: defaultEnvironment(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let failure: Error | null = null;
  const fail = (error: Error) => {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.on("error", error => fail(error));
  child.on("exit", () => fail(new McpError("Connection closed")));
  child.stdin!.on("error", error => fail(error));
  const lines = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
  lines.on("line", line => {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message && message.id !== undefined && pending.has(message.id)) {
      const waiter = pending.get(message.id)!;
      pending.delete(message.id);
      if (message.error) waiter.reject(new McpError(String(message.error.message ?? "")));
      else waiter.resolve(message.result);
    }
  });
  let next = 0;
  const send = (message: object) => child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const request = (method: string, params: object) => {
    if (failure) return Promise.reject(failure);
    const id = next++;
    return new Promise<any>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  };
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError_("")), 180_000);
  });
  try {
    return await Promise.race([limit, (async () => {
      await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "mcp", version: "0.1.0" } });
      send({ method: "notifications/initialized" });
      const tools = (await request("tools/list", {})).tools ?? [];
      const result = await request("tools/call", { name: "guide", arguments: { topic: "workflow" } });
      if (result?.isError) throw new SettingsError("The server could not read its workflow guide.");
      return { connected: true, tools: tools.length };
    })()]);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.removeAllListeners("exit");
    child.stdin!.end();
    // As mcp's stdio_client: the server may finish after its input closes, else it is stopped.
    const exited = child.exitCode !== null || child.signalCode !== null
      || await new Promise<boolean>(resolve => {
        const wait = setTimeout(() => resolve(false), 2000);
        child.once("exit", () => { clearTimeout(wait); resolve(true); });
      });
    if (!exited) child.kill();
  }
}

/**
 * The command the ChatGPT form registers: this release through npx (Python: `uv tool run --from
 * med-lit-mcp==<version>` by an absolute uv), or a checkout with --dev.
 */
export function uiCommand(args: { dev: string | null }): string[] {
  if (args.dev) return serverCommand(args.dev);
  let command: string[];
  try {
    command = serverCommand(null);
  } catch (error) {
    if (!(error instanceof SystemExit)) throw error;
    command = [];
  }
  if (!command.length || !path.isAbsolute(command[0]) || !isFile(command[0])) {
    // 2.2 exception: was "uv was not found. Install uv, then run the med-lit install script again."
    throw new SettingsError("npx was not found. Install Node.js, then run the Evidence Review install script again.");
  }
  return command;
}

// ---------------------------------------------------------------------------------------------
// The form's HTTP server

const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; "
  + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export interface SetupServerOptions {
  register?: boolean;
  connectWork?: () => Promise<boolean>;
  email?: string | null;
  folder?: string | null;
  client?: string;
  /** Do not keep the process alive for the form (the MCP server's own form). */
  unref?: boolean;
}

export class SetupServer {
  readonly register: boolean;
  private readonly connectWork?: () => Promise<boolean>;
  readonly email: string | null;
  readonly folder: string | null;
  readonly client: string;
  readonly token = randomBytes(32).toString("base64url");
  lastActivity = monotonic();
  readonly finished = new Event();
  busy = false;
  succeeded = false;
  browserFailed = false;
  readonly http: http.Server;
  private port = 0;

  constructor(readonly command: string[], options: SetupServerOptions = {}) {
    const client = options.client ?? "chatgpt";
    this.connectWork = options.connectWork;
    this.register = (options.register ?? true) && (client === "chatgpt" || !!this.connectWork);
    this.email = options.email ?? null;
    this.folder = options.folder ?? null;
    this.client = client;
    this.http = http.createServer((request, response) => { void this.handle(request, response); });
    if (options.unref) this.http.unref();
  }

  /** Bind 127.0.0.1 on a free port (ThreadingHTTPServer's constructor). */
  async listen(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(0, "127.0.0.1", () => {
        this.http.off("error", reject);
        resolve();
      });
    });
    this.port = (this.http.address() as { port: number }).port;
    return this;
  }

  static open(command: string[], options: SetupServerOptions = {}): Promise<SetupServer> {
    return new SetupServer(command, options).listen();
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  close(): Promise<void> {
    return new Promise(resolve => {
      this.http.close(() => resolve());
      this.http.closeAllConnections();
    });
  }

  /** Whether no request has come for 15 minutes while no operation runs. */
  idle(): boolean {
    return !this.busy && monotonic() - this.lastActivity > 900;
  }

  private respond(response: http.ServerResponse, status: number, value: unknown, html = false): void {
    const body = Buffer.from(html ? (value as string) : dumps(value), "utf8");
    response.writeHead(status, {
      "Content-Type": html ? "text/html; charset=utf-8" : "application/json",
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": CSP,
      // Python's http.server answered with HTTP/1.0 and closed each connection.
      Connection: "close",
    });
    response.end(body);
  }

  private authorized(request: http.IncomingMessage, response: http.ServerResponse, api = true): boolean {
    if (request.headers.host !== `127.0.0.1:${this.port}`) {
      this.respond(response, 403, { error: "Open settings using the original link." });
      return false;
    }
    const origin = request.headers.origin;
    if (origin && origin !== this.origin) {
      this.respond(response, 403, { error: "Cross-origin requests are not allowed." });
      return false;
    }
    if (api && !sameSecret(String(request.headers["x-med-lit-token"] ?? ""), this.token)) {
      this.respond(response, 403, { error: "This settings session has expired. Run the Evidence Review install script again." });
      return false;
    }
    this.lastActivity = monotonic();
    return true;
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      if (request.method === "GET") await this.get(request, response);
      else if (request.method === "POST") await this.post(request, response);
      else this.respond(response, 501, { error: "Unsupported method" });
    } catch {
      // Python's server logged nothing (log_message is silent) and dropped the connection.
      response.destroy();
    }
  }

  private async get(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const target = request.url ?? "";
    if (!this.authorized(request, response, target !== "/")) return;
    if (target === "/") {
      this.respond(response, 200, fs.readFileSync(new URL("./setup/index.html", import.meta.url), "utf8"), true);
    } else if (target === "/api/settings") {
      let config: Record<string, string>, stored: Record<string, string>;
      try {
        config = keys.readConfig();
        stored = keys.readKeys();
      } catch (error) {
        if (!(isOSError(error) || error instanceof ValueError || error instanceof JSONDecodeError)) throw error;
        this.respond(response, 400, { error: "Could not open saved settings. Repair the local Evidence Review settings files, then reopen this form. Do not paste them into chat." });
        return;
      }
      this.respond(response, 200, {
        client: this.client,
        client_name: Object.hasOwn(clients.CLIENT_NAMES, this.client) ? clients.CLIENT_NAMES[this.client] : "your agent",
        register: this.register,
        register_service: this.register && !!this.connectWork,
        email: this.email || (Object.hasOwn(config, "NCBI_EMAIL") ? config.NCBI_EMAIL : ""),
        folder: this.folder || (Object.hasOwn(config, "MED_LIT_PROJECTS_DIR") ? config.MED_LIT_PROJECTS_DIR : projectsDir()),
        providers: keys.PROVIDERS.map(p => ({ name: p.name, title: p.title, purpose: p.purpose, signup: p.signup, set: Boolean(stored[p.env]) })),
      });
    } else {
      this.respond(response, 404, { error: "Not found" });
    }
  }

  private async post(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.authorized(request, response)) return;
    if (strip(String(request.headers["content-type"] ?? "").split(";")[0]) !== "application/json") {
      this.respond(response, 415, { error: "JSON content required" });
      return;
    }
    if (this.finished.isSet()) {
      this.respond(response, 409, { error: "Setup has finished. Reopen settings to make more changes." });
      return;
    }
    if (this.busy) {
      this.respond(response, 409, { error: "A settings operation is in progress. Please wait." });
      return;
    }
    this.busy = true;
    try {
      const size = intHeader(request.headers["content-length"] ?? "0");
      if (!(size > 0 && size <= 32768)) throw new SettingsError("Settings request is too large or empty.");
      const data = loads((await readBody(request, size)).toString("utf8"));
      if (!isDict(data)) throw new SettingsError("Invalid settings request.");
      const target = request.url;
      if (target === "/api/choose-folder") {
        const initial = Object.hasOwn(data, "folder") ? data.folder : "";
        if (typeof initial !== "string") throw new SettingsError("Invalid folder path.");
        const folder = await hooks.chooseFolder(initial);
        this.respond(response, 200, { folder, cancelled: folder === null });
      } else if (target === "/api/test-key") {
        const name = Object.hasOwn(data, "name") ? data.name : null;
        if (name !== null && typeof name === "object") throw new TypeError_("unhashable type");
        const provider = typeof name === "string" && Object.hasOwn(keys.BY_NAME, name) ? keys.BY_NAME[name] : null;
        let value = Object.hasOwn(data, "value") ? data.value : null;
        if (provider === null || typeof value !== "string" || !strip(value)) throw new SettingsError("Enter a key before checking it.");
        value = strip(value);
        const given = Object.hasOwn(data, "insttoken") ? data.insttoken : null;
        const insttoken = truthy(given) ? given : (keys.readKeys().SCOPUS_INSTTOKEN ?? null);
        if (insttoken !== null && typeof insttoken !== "string") throw new SettingsError("Invalid institutional token.");
        let [ok, message] = await hooks.testKey(provider, value, { insttoken });
        for (const secret of [value, insttoken]) {
          if (!secret) continue;
          for (const representation of [secret, quote(secret, ""), quotePlus(secret)]) message = message.split(representation).join("[hidden]");
        }
        this.respond(response, 200, { ok, message });
      } else if (target === "/api/save") {
        const result = await this.save(data);
        const complete = truthy(result.connected) || !this.register;
        if (complete) this.succeeded = true;
        this.respond(response, 200, result);
        if (complete) this.finished.set();
      } else if (target === "/api/cancel") {
        this.respond(response, 200, { cancelled: true });
        this.finished.set();
      } else {
        this.respond(response, 404, { error: "Not found" });
      }
    } catch (error) {
      if (error instanceof clients.RegistrationConflict) {
        this.respond(response, 409, { error: "A different Evidence Review connection already exists. Choose Replace connection to continue.", conflict: true });
      } else if (error instanceof clients.ClientConfigurationError) {
        this.respond(response, 400, { error: "Could not update the client connection. Ask ChatGPT to check its existing MCP configuration, then retry. Your email and keys were not changed." });
      } else if (error instanceof SettingsError) {
        this.respond(response, 400, { error: errorText(error) });
      } else if (isOSError(error) || error instanceof ValueError || error instanceof TypeError_ || error instanceof KeyError
        || error instanceof JSONDecodeError || error instanceof TypeError) {
        this.respond(response, 400, { error: "Could not save or check these settings. Check the email, folder and key entries, then retry. Existing settings may have been saved." });
      } else {
        throw error;
      }
    } finally {
      this.busy = false;
    }
  }

  private async save(data: Record<string, any>): Promise<Record<string, unknown>> {
    const email = Object.hasOwn(data, "email") ? data.email : null;
    const folder = Object.hasOwn(data, "folder") ? data.folder : null;
    if (typeof email !== "string" || !EMAIL_FULL.test(strip(email))) throw new SettingsError("Enter a valid contact email.");
    if (typeof folder !== "string" || !strip(folder)) throw new SettingsError("Enter a folder for reviews.");
    const root = userPath(folder);
    if (fs.existsSync(root) && !isDir(root)) throw new SettingsError("The review folder points to a file.");
    const changes = Object.hasOwn(data, "keys") ? data.keys : {};
    if (!isDict(changes) || Object.keys(changes).some(name => !Object.hasOwn(keys.BY_NAME, name))) {
      throw new SettingsError("Invalid key entries.");
    }
    const keyUpdates: Record<string, string | null> = {};
    for (const [name, change] of Object.entries(changes)) {
      if (!isDict(change) || !["keep", "set", "remove"].includes(change.action as string)) throw new SettingsError("Invalid key action.");
      const env = keys.BY_NAME[name].env;
      if (change.action === "set") {
        if (typeof change.value !== "string" || !strip(change.value)) throw new SettingsError("A new key cannot be empty.");
        keyUpdates[env] = change.value;
      } else if (change.action === "remove") {
        keyUpdates[env] = null;
      }
    }
    const replace = Object.hasOwn(data, "replace") ? data.replace : false;
    if (typeof replace !== "boolean") throw new SettingsError("Invalid replacement choice.");
    try {
      fs.mkdirSync(root, { recursive: true });
      hooks.temporaryFile(root);
    } catch (error) {
      if (!isOSError(error)) throw error;
      throw new SettingsError("Cannot write to this review folder. Choose a folder you can write to.");
    }
    if (this.register && !this.connectWork) {
      await clients.registerCodex(this.command, { replace, client: "chatgpt" });
    }
    try {
      await withFileLock(path.join(keys.configDir(), ".settings.lock"), async () => {
        const save = () => {
          keys.writeConfig({ NCBI_EMAIL: strip(email), MED_LIT_PROJECTS_DIR: root });
          keys.updateKeys(keyUpdates);
          keys.loadIntoEnviron();
        };
        if (!this.register || !this.connectWork) return save();

        // Service startup is the last step. Restore the exact prior files if either step fails.
        const originals = [keys.CONFIG_FILE, keys.KEYS_FILE].map(name => {
          const file = path.join(keys.configDir(), name);
          return { file, text: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null };
        });
        try {
          save();
          try {
            await this.connectWork();
          } catch (error) {
            if (error instanceof ValueError) throw new SettingsError(errorText(error));
            throw error;
          }
        } catch (error) {
          for (const { file, text } of originals) {
            if (text === null) fs.rmSync(file, { force: true });
            else if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) atomicText(file, text, { private: true });
          }
          keys.loadIntoEnviron();
          throw error;
        }
      });
    } catch (error) {
      if (!(error instanceof PermissionError_) && !["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException)?.code ?? "")) {
        throw error;
      }
      const windowsHint = process.platform === "win32" ? " Make sure Windows PowerShell is allowed to run." : "";
      throw new SettingsError(
        "Could not write or protect Evidence Review's private settings folder. Some settings may have been saved. "
        + "Check that your account can write there and change its permissions."
        + windowsHint
        + " Then retry. To use a different folder that supports private permissions, set MED_LIT_CONFIG_DIR and restart Evidence Review.",
      );
    }
    if (!this.register) return { saved: true, complete: true, message: "Settings saved. Return to your chat to continue." };
    let result: Record<string, unknown>;
    try {
      result = this.connectWork ? { connected: true } : await hooks.checkConnection(this.command);
    } catch {
      // Errors from the child must never echo environment or stored keys.
      return {
        saved: true, connected: false,
        message: "Settings saved, but the connection check failed. Check your internet connection and select Retry connection. Reopen the installer if the problem continues.",
      };
    }
    return {
      ...result, saved: true,
      message: "Evidence Review is ready. Restart ChatGPT desktop, keep this computer connected and start a new Work chat.",
    };
  }
}

const isDict = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const truthy = (v: unknown): boolean =>
  !(v === null || v === undefined || v === false || v === 0 || v === "" || (Array.isArray(v) && !v.length) || (isDict(v) && !Object.keys(v).length));

/** secrets.compare_digest on two strings. */
function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8"), b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** int() of a header value; ValueError otherwise. */
function intHeader(value: string | string[]): number {
  const text = strip(Array.isArray(value) ? value[0] : value);
  if (!/^[+-]?\d+(?:_\d+)*$/.test(text)) throw new ValueError(`invalid literal for int() with base 10: '${text}'`);
  return Number(text.replace(/_/g, ""));
}

/** rfile.read(size): the first size bytes of the body. */
function readBody(request: http.IncomingMessage, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
    });
    request.on("end", () => resolve(Buffer.concat(chunks, length).subarray(0, size)));
    request.on("error", reject);
  });
}

/** tempfile.TemporaryFile(dir=root): create and remove a file there. */
function temporaryFile(dir: string): void {
  const file = path.join(dir, `tmp${randomBytes(6).toString("hex")}`);
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.closeSync(fd);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Opening the browser, as Python's webbrowser.open

/** Start a program and wait for it to exit: whether it exited with 0. */
function waitFor(command: string[], options: { verbatim?: boolean } = {}): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const child = spawn(command[0], command.slice(1), { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: options.verbatim });
      child.on("error", () => resolve(false));
      child.on("exit", code => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

/** Start a program in the background (webbrowser.BackgroundBrowser): whether it started. */
function background(command: string[]): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const child = spawn(command[0], command.slice(1), { stdio: "ignore", detached: true, windowsHide: true });
      child.on("error", () => resolve(false));
      child.on("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * webbrowser.open(url): the BROWSER variable's commands first (each waited for), then the system's
 * opener (macOS open, Windows start, on Linux and other systems with a display xdg-open, gio and the
 * browsers webbrowser knows). Console browsers, which webbrowser tries without a display, are left
 * out: the form needs a graphical browser.
 */
export async function openBrowser(url: string): Promise<boolean> {
  for (const choice of (process.env.BROWSER ?? "").split(path.delimiter)) {
    if (!choice) continue;
    const command = choice.includes("%s") ? choice.split(/\s+/).filter(Boolean).map(part => part.replace("%s", url)) : [choice, url];
    if (await waitFor(command)) return true;
  }
  if (process.platform === "darwin") return waitFor(["/usr/bin/open", url]);
  if (process.platform === "win32") {
    return waitFor([process.env.comspec || "cmd.exe", "/d", "/s", "/c", `"start "" "${url}""`], { verbatim: true });
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  const desktop = (process.env.XDG_CURRENT_DESKTOP ?? "").split(":");
  const candidates: string[][] = [["xdg-open", url], ["gio", "open", "--", url]];
  if (desktop.includes("GNOME") || process.env.GNOME_DESKTOP_SESSION_ID) candidates.push(["gvfs-open", url]);
  if (desktop.includes("KDE") || process.env.KDE_FULL_SESSION) candidates.push(["kfmclient", "openURL", url]);
  for (const name of ["x-www-browser", "firefox", "iceweasel", "seamonkey", "mozilla-firefox", "mozilla", "microsoft-edge",
    "google-chrome", "chrome", "chromium", "chromium-browser", "opera", "epiphany", "konqueror"]) {
    candidates.push([name, url]);
  }
  for (const command of candidates) {
    const found = which(command[0]);
    if (found && (await background([found, ...command.slice(1)]))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------

const print = (text: string) => { process.stdout.write(text + "\n"); };

/** `evidence-review setup --ui`: serve the form until it is saved, cancelled or idle for 15 minutes. */
export async function main(args: Partial<SetupArgs> & { no_register: boolean }): Promise<number> {
  const selected = args.client ?? null;
  const client = selected && selected.length ? selected[0] : "chatgpt";
  const work = client === "chatgpt" || (client === "codex" && args.local_http);
  const command = work || args.no_register ? [] : serverCommand(args.dev ?? null);
  const server = await hooks.createServer(command, {
    connectWork: work ? async () => (await import("./work_dialog.ts")).installWork(args.dev ?? null) : undefined,
    register: !args.no_register && work, email: args.email ?? null, folder: args.projects_dir ?? null, client,
  });
  try {
    const url = `${server.origin}/#${server.token}`;
    print(`Evidence Review settings: ${url}`);
    print("Complete the form in your browser. This session closes after 15 minutes of inactivity.");
    // Some custom browser commands wait for the browser to close. Keep serving settings while the
    // OS opens its window, including slow or blocking handlers.
    void (async () => {
      let opened: boolean;
      try {
        opened = await hooks.openBrowser(url);
      } catch {
        opened = false;
      }
      if (!opened) print("Could not open your browser. Open the settings link above to continue.");
    })();
    while (!server.finished.isSet()) {
      await server.finished.wait(1);
      if (!server.finished.isSet() && server.idle()) return 1;
    }
    return server.succeeded ? 0 : 1;
  } finally {
    await server.close();
  }
}

/** Functions tests replace (Python patched check_connection, choose_folder, keys.test_key, tempfile, SetupServer, ui_command, webbrowser.open). */
export const hooks = {
  checkConnection,
  chooseFolder,
  testKey: (provider: keys.Provider, value: string, options: { insttoken?: string | null } = {}) => keys.testKey(provider, value, options),
  temporaryFile,
  createServer: (command: string[], options: SetupServerOptions) => SetupServer.open(command, options),
  uiCommand,
  openBrowser,
};
