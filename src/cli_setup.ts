/** Register agent clients before collecting private settings, with terminal setup as an option (cli_setup.py). */
import { type SpawnOptions, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { ArgumentParser, type Namespace, pyInt } from "./compat/argparse.ts";
import { resolvePath } from "./compat/paths.ts";
import { FileNotFoundError_, PermissionError_, PY_WS, PyException, SystemExit, ValueError, errorText, isOSError, repr } from "./compat/py.ts";
import * as clients from "./clients.ts";
import { COMMAND, expanduser, home, projectsDir, userPath } from "./config.ts";
import * as keys from "./keys.ts";
import * as settings from "./settings.ts";
import { VERSION } from "./version.ts";

/** The server name registered with Hermes, Claude Code and pi since the 0.6.0 rename. */
export const SERVER_NAME = "evidence-review";
/** The pre-rename name, removed from those clients after a new registration succeeds. */
const LEGACY_SERVER_NAME = "med-lit";
const NOT_SPACE = `[^@${PY_WS}]`;
const EMAIL_SOURCE = `^${NOT_SPACE}+@${NOT_SPACE}+\\.${NOT_SPACE}+`;
/** EMAIL.match(): Python's `$` also matches before a final newline. */
export const EMAIL = new RegExp(`${EMAIL_SOURCE}(?:\\n)?$`, "u");
/** EMAIL.fullmatch() */
export const EMAIL_FULL = new RegExp(`${EMAIL_SOURCE}$`, "u");
export const CHAT_SETUP_CLIENTS = new Set(["hermes", "claude-code", "codex"]);

export class KeyboardInterrupt extends PyException { override readonly pyType: string = "KeyboardInterrupt"; }
export class EOFError extends PyException { override readonly pyType: string = "EOFError"; }
export class SubprocessError extends PyException { override readonly pyType: string = "SubprocessError"; }
/** subprocess.TimeoutExpired: "Command '[…]' timed out after N seconds". */
export class TimeoutExpired extends SubprocessError {
  override readonly pyType: string = "TimeoutExpired";
  constructor(command: string[], timeout: number) { super(`Command '${repr(command)}' timed out after ${timeout} seconds`); }
}

// ---------------------------------------------------------------------------------------------
// Terminal input: input() and getpass.getpass()

type Ask = (prompt: string) => string | Promise<string>;

/** Lines of a stdin that is not a terminal, read once and handed out in order (input() on a pipe). */
let piped: { lines: string[]; ended: boolean; waiting: { resolve: (line: string) => void; reject: (e: Error) => void }[]; rl: readline.Interface } | null = null;

function pipedLine(): Promise<string> {
  if (!piped) {
    const rl = readline.createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
    const state = { lines: [] as string[], ended: false, waiting: [] as { resolve: (line: string) => void; reject: (e: Error) => void }[], rl };
    rl.on("line", line => {
      const waiter = state.waiting.shift();
      if (waiter) waiter.resolve(line);
      else state.lines.push(line);
    });
    rl.on("close", () => {
      state.ended = true;
      for (const waiter of state.waiting.splice(0)) waiter.reject(new EOFError(""));
    });
    piped = state;
  }
  const state = piped;
  if (state.lines.length) return Promise.resolve(state.lines.shift()!);
  if (state.ended) return Promise.reject(new EOFError(""));
  return new Promise((resolve, reject) => state.waiting.push({ resolve, reject }));
}

/** One line typed at the terminal; hidden: nothing is echoed (getpass). Ctrl-C and Ctrl-D as Python. */
function ttyLine(prompt: string, hidden: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let muted = false;
    const output = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) process.stdout.write(chunk, encoding);
        callback();
      },
    });
    const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
    let done = false;
    const finish = (error: Error | null, line = "") => {
      if (done) return;
      done = true;
      rl.close();
      if (hidden) process.stdout.write("\n");
      if (error) reject(error);
      else resolve(line);
    };
    rl.on("line", line => finish(null, line));
    rl.on("SIGINT", () => finish(new KeyboardInterrupt("")));
    rl.on("close", () => finish(new EOFError("")));
    rl.setPrompt(prompt);
    rl.prompt();
    muted = hidden;
  });
}

/** input(prompt) */
async function input(prompt: string): Promise<string> {
  if (process.stdin.isTTY) return ttyLine(prompt, false);
  process.stdout.write(prompt);
  return pipedLine();
}

/** getpass.getpass(prompt): hidden on a terminal, else read with a warning as Python's fallback does. */
async function getpass(prompt: string): Promise<string> {
  if (process.stdin.isTTY) return ttyLine(prompt, true);
  process.stderr.write("Warning: Password input may be echoed.\n" + prompt);
  return pipedLine();
}

/** Stop reading stdin so the process can exit. */
export function closeInput(): void {
  if (piped) {
    piped.rl.close();
    piped = null;
  }
}

/** Prompts that --yes answers with defaults; keys are only ever read without echo. */
export class Console {
  private readonly ask: Ask;
  private readonly hiddenAsk: Ask;

  constructor(readonly assumeYes: boolean, ask?: Ask, secret?: Ask) {
    this.ask = ask ?? (prompt => hooks.input(prompt));
    this.hiddenAsk = secret ?? (prompt => hooks.getpass(prompt));
  }

  async text(prompt: string, defaultValue = ""): Promise<string> {
    if (this.assumeYes) return defaultValue;
    const answer = pyStrip(await this.ask(`${prompt}${defaultValue ? ` [${defaultValue}]` : ""}: `));
    return answer || defaultValue;
  }

  async confirm(prompt: string, defaultValue = true): Promise<boolean> {
    if (this.assumeYes) return defaultValue;
    const answer = pyStrip(await this.ask(`${prompt} [${defaultValue ? "Y/n" : "y/N"}]: `)).toLowerCase();
    return !answer ? defaultValue : answer.startsWith("y");
  }

  async secret(prompt: string): Promise<string> {
    return pyStrip(await this.hiddenAsk(`${prompt}: `));
  }
}

const pyStrip = (s: string): string => s.replace(new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "gu"), "");

// ---------------------------------------------------------------------------------------------
// Finding programs

/** shutil.which: an executable on PATH (with PATHEXT on Windows), or a path given directly. */
export function which(name: string): string | null {
  const windows = process.platform === "win32";
  const extensions = windows ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const candidates = (base: string): string[] => {
    if (!windows) return [base];
    const known = extensions.some(ext => base.toLowerCase().endsWith(ext.toLowerCase()));
    return known ? [base] : extensions.map(ext => base + ext);
  };
  if (name.includes("/") || (windows && name.includes("\\"))) {
    return candidates(name).find(executable) ?? null;
  }
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!folder) continue;
    const found = candidates(path.join(folder, name)).find(executable);
    if (found) return found;
  }
  return null;
}

/** A file this user may run (os.access X_OK; on Windows any file). */
export function executable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * How clients start the server: npx with this release from npm, or a source checkout's built
 * bundle for development (--dev).
 *
 * Port (the 2.2 exception for the launch command): Python registered uvx (or `uv run` in the
 * checkout). npx is found on PATH, else in Hermes Desktop's bundled Node, which is not on PATH. The
 * command starts npm's npx script with the Node beside it, by absolute paths, so a client whose PATH
 * lacks Node's folder (desktop apps started from the dock or Start menu) can still start it;
 * clients.serverEnvironment adds that folder to the server's PATH for the evidence-review program npx
 * runs, which starts with `#!/usr/bin/env node`.
 */
export function serverCommand(dev: string | null): string[] {
  if (dev) {
    return [process.execPath, path.join(resolvePath(expanduser(dev)), "server", "evidence-review.mjs"), "mcp"];
  }
  const npx = hooks.which("npx") ?? hermesNpx();
  if (!npx) {
    // 2.2 exception: was "uvx was not found. Install uv first: https://docs.astral.sh/uv/getting-started/installation/"
    throw new SystemExit("npx was not found. Install Node.js first: https://nodejs.org/");
  }
  return [...npxLauncher(npx), "-y", `evidence-review@${VERSION}`, "mcp"];
}

/**
 * npx as Node plus npm's npx-cli.js when that is how it is installed (a symlink to it on Unix,
 * npx.cmd beside node_modules/npm on Windows), else npx itself (a version manager's shim).
 */
export function npxLauncher(npx: string): string[] {
  if (!path.isAbsolute(npx)) return [npx];
  const folder = path.dirname(npx);
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  let script: string | null = null;
  if (process.platform === "win32") {
    const beside = path.join(folder, "node_modules", "npm", "bin", "npx-cli.js");
    if (isFileSafe(beside)) script = beside;
  } else {
    try {
      const real = fs.realpathSync(npx);
      if (real.endsWith(".js")) script = real;
    } catch {
      script = null;
    }
  }
  if (!script) return [npx];
  const node = path.join(folder, nodeName);
  return [executable(node) ? node : process.execPath, script];
}

const isFileSafe = (file: string): boolean => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/**
 * The npx of the Node runtime Hermes Desktop ships under ~/.hermes/tools (Python used the uvx it
 * ships in ~/.hermes/bin): the newest folder that holds npx with node beside it.
 */
export function hermesNpx(): string | null {
  const windows = process.platform === "win32";
  const [npxName, nodeName] = windows ? ["npx.cmd", "node.exe"] : ["npx", "node"];
  const found: string[] = [];
  const visit = (folder: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(entries.map(e => e.name));
    if (names.has(npxName) && names.has(nodeName) && executable(path.join(folder, npxName))) found.push(path.join(folder, npxName));
    if (depth >= 3) return;
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) visit(path.join(folder, entry.name), depth + 1);
    }
  };
  visit(path.join(home(), ".hermes", "tools"), 0);
  const bin = path.join(home(), ".hermes", "bin", npxName);
  if (executable(bin) && executable(path.join(home(), ".hermes", "bin", nodeName))) found.push(bin);
  found.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  return found[0] ?? null;
}

/** Hermes on PATH, else the launchers Hermes Desktop installs (its shim, then the agent checkout's). */
export function findHermes(): string | null {
  const found = hooks.which("hermes");
  if (found) return found;
  for (const candidate of [path.join(home(), ".local/bin/hermes"), path.join(home(), ".hermes/hermes-agent/.hermes/bin/hermes")]) {
    if (executable(candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Running programs

export interface Completed { args: string[]; returncode: number; stdout: string; stderr: string }

/**
 * spawn() arguments for a command. Windows runs .cmd and .bat files (npm's launchers) through
 * cmd.exe, as CreateProcess did for Python; their arguments are quoted and escaped for it.
 */
export function spawnArgs(command: string[]): [string, string[], SpawnOptions] {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command[0])) {
    const meta = /([()\][%!^"`<>&|;, *?])/g;
    const argument = (arg: string) => {
      let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
      quoted = `"${quoted}"`.replace(meta, "^$1");
      return quoted.replace(meta, "^$1"); // a batch file passes %* on: escape twice
    };
    const line = [command[0].replace(meta, "^$1"), ...command.slice(1).map(argument)].join(" ");
    return [process.env.comspec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { windowsVerbatimArguments: true }];
  }
  return [command[0], command.slice(1), {}];
}

/** The OSError Python's subprocess raised for a program that could not start. */
function startError(error: NodeJS.ErrnoException, program: string): Error {
  if (error.code === "ENOENT") return new FileNotFoundError_(`[Errno 2] No such file or directory: ${repr(program)}`);
  if (error.code === "EACCES") return new PermissionError_(`[Errno 13] Permission denied: ${repr(program)}`);
  return error;
}

/** subprocess.run(command, input=stdin, capture_output=True, text=True, timeout=timeout). */
export function runCommand(command: string[], stdin = "", timeout: number | null = 300): Promise<Completed> {
  return new Promise((resolve, reject) => {
    const [file, args, options] = spawnArgs(command);
    const child = spawn(file, args, { ...options, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [], err: Buffer[] = [];
    let timer: NodeJS.Timeout | null = null;
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr!.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", error => settle(() => reject(startError(error as NodeJS.ErrnoException, command[0]))));
    child.on("close", code => settle(() => resolve({
      args: command,
      returncode: code ?? 1,
      stdout: Buffer.concat(out).toString("utf8"),
      stderr: Buffer.concat(err).toString("utf8"),
    })));
    child.stdin!.on("error", () => undefined); // a program that does not read its input
    child.stdin!.end(stdin);
    if (timeout !== null) {
      timer = setTimeout(() => settle(() => {
        child.kill("SIGKILL");
        reject(new TimeoutExpired(command, timeout));
      }), timeout * 1000);
    }
  });
}

/** _run */
export function run(command: string[], stdin = "", timeout: number | null = 300): Promise<Completed> {
  return hooks.runCommand(command, stdin, timeout);
}

// ---------------------------------------------------------------------------------------------
// Registration

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const tail = (s: string, n: number) => [...s].slice(-n).join("");

export const HERMES_MCP_CONNECT_TIMEOUT = 180;

/** Write a config key in the selected Hermes profile, returning any CLI diagnostic. */
export async function setHermesConfig(hermesCommand: string[], key: string, value: string): Promise<string | null> {
  try {
    const result = await run([...hermesCommand, "config", "set", key, value]);
    return result.returncode === 0 ? null : tail(pyStrip(result.stderr || result.stdout), 500) || "Hermes config set did not complete.";
  } catch (error) {
    if (isOSError(error) || error instanceof SubprocessError) return errorText(error);
    throw error;
  }
}

/** Add the server to the selected Hermes profile. Return a diagnostic if registration fails. */
export async function addHermesServer(hermesCommand: string[], command: string[], envArgs: string[], serverName: string = SERVER_NAME): Promise<string | null> {
  const add = [...hermesCommand, "mcp", "add"];
  const help = await run([...add, "--help"]);
  // Hermes releases that advertise the flag can extend the initial discovery probe.
  const timeout = String(HERMES_MCP_CONNECT_TIMEOUT);
  const usage = stripVTControlCharacters(help.stdout + "\n" + help.stderr);
  const supportsFlag = help.returncode === 0 && /(?:^|[\s\[])--connect-timeout(?=[\s=,\]]|$)/u.test(usage);
  const timeoutArgs = supportsFlag ? ["--connect-timeout", timeout] : [];
  // For an existing entry, approve overwrite, then take the default (enable all tools
  // on success, keep the old entry on a failed probe). A fresh add asks only once.
  const added = await run(
    [...add, serverName, "--command", command[0], ...timeoutArgs, "--env", ...envArgs, "--args", ...command.slice(1)],
    "y\n\n",
  );
  const output = stripVTControlCharacters(added.stdout + "\n" + added.stderr);
  if (added.returncode !== 0 || !output.includes("Saved")) {
    return tail(pyStrip(added.stderr || added.stdout), 500) || "Hermes did not save the MCP server.";
  }
  const disabled = output.includes("(disabled)");
  if (!supportsFlag) {
    const key = `mcp_servers.${serverName}.connect_timeout`;
    const error = await setHermesConfig(hermesCommand, key, timeout);
    if (error !== null) {
      const status = disabled ? `Hermes saved ${serverName} as disabled.` : `Hermes saved ${serverName}.`;
      return `${status} Setting ${key} failed.\n${error}`;
    }
  }
  if (disabled) {
    return `Hermes saved ${serverName} as disabled. Test the server before enabling it.\n${tail(pyStrip(added.stderr || added.stdout), 500)}`;
  }
  return null;
}

/** Remove the pre-rename 'med-lit' entry from one Hermes profile once the new one is saved.
 *  A failed cleanup is a note, never a failure of the registration. */
async function removeLegacyServer(hermesCommand: string[], name: string): Promise<string> {
  const listed = (await run([...hermesCommand, "mcp", "list"])).stdout;
  if (!new RegExp(`^[${PY_WS}]*${escapeRegExp(name)}[${PY_WS}]`, "mu").test(listed)) return "";
  const result = await run([...hermesCommand, "mcp", "remove", name], "y\n");
  if (result.returncode !== 0) {
    return `\nThe legacy '${name}' entry could not be removed (${tail(pyStrip(result.stderr || result.stdout), 200)}); remove it with: ${hermesCommand.concat("mcp", "remove", name).join(" ")}.`;
  }
  return `\nRemoved the legacy '${name}' entry.`;
}

export async function registerHermes(hermes: string, command: string[], console: Console): Promise<string> {
  const listed = (await run([hermes, "mcp", "list"])).stdout;
  // The legacy 'med-lit' entry is replaced too: ask before removing it, as pi does.
  const present = [SERVER_NAME, LEGACY_SERVER_NAME]
    .filter(name => new RegExp(`^[${PY_WS}]*${escapeRegExp(name)}[${PY_WS}]`, "mu").test(listed));
  if (present.length > 0) {
    const label = present.length === 2 ? `'${SERVER_NAME}' or '${LEGACY_SERVER_NAME}'` : `'${present[0]}'`;
    if (!(await console.confirm(`Hermes already has a ${label} server. Replace it?`))) {
      return "kept the existing Hermes registration";
    }
  }
  const envArgs = Object.entries(clients.serverEnvironment(command, "hermes")).map(([name, value]) => `${name}=${value}`);
  const error = await addHermesServer([hermes], command, envArgs);
  if (error) return `Hermes registration failed:\n${error}`;
  const note = await removeLegacyServer([hermes], LEGACY_SERVER_NAME);
  return "registered with Hermes. Run /reload mcp (alias /reload-mcp) in open sessions" + note;
}

/** Remove the server (and the legacy 'med-lit' entry) from Hermes; true when one was there. */
export async function unregisterHermes(hermes: string): Promise<boolean> {
  const listed = (await run([hermes, "mcp", "list"])).stdout;
  let removed = false;
  for (const name of [SERVER_NAME, LEGACY_SERVER_NAME]) {
    if (!new RegExp(`^[${PY_WS}]*${escapeRegExp(name)}[${PY_WS}]`, "mu").test(listed)) continue;
    const result = await run([hermes, "mcp", "remove", name], "y\n");
    if (result.returncode !== 0) throw new ValueError(`Hermes could not remove ${name}:\n${tail(pyStrip(result.stderr || result.stdout), 500)}`);
    removed = true;
  }
  return removed;
}

export async function registerClaudeCode(claude: string, command: string[], console: Console): Promise<string> {
  const hasNew = (await run([claude, "mcp", "get", SERVER_NAME])).returncode === 0;
  const hasLegacy = (await run([claude, "mcp", "get", LEGACY_SERVER_NAME])).returncode === 0;
  // The legacy 'med-lit' entry is replaced too: ask before removing it, as pi does.
  if (hasNew || hasLegacy) {
    const label = hasNew && hasLegacy ? `'${SERVER_NAME}' or '${LEGACY_SERVER_NAME}'` : `'${hasNew ? SERVER_NAME : LEGACY_SERVER_NAME}'`;
    if (!(await console.confirm(`Claude Code already has a ${label} server. Replace it?`))) {
      return "kept the existing Claude Code registration";
    }
    if (hasNew) await run([claude, "mcp", "remove", SERVER_NAME, "--scope", "user"]);
  }
  const envArgs = Object.entries(clients.serverEnvironment(command, "claude-code")).map(([name, value]) => `${name}=${value}`);
  const result = await run([claude, "mcp", "add", SERVER_NAME, "--scope", "user", "--env", ...envArgs, "--", ...command]);
  if (result.returncode !== 0) {
    return `Claude Code registration failed:\n${tail(pyStrip(result.stderr || result.stdout), 500)}`;
  }
  // The legacy entry goes only after the new registration is saved; a failed cleanup is a note.
  let note = "";
  if ((await run([claude, "mcp", "get", LEGACY_SERVER_NAME])).returncode === 0) {
    const removed = await run([claude, "mcp", "remove", LEGACY_SERVER_NAME, "--scope", "user"]);
    note = removed.returncode === 0
      ? `\nRemoved the legacy '${LEGACY_SERVER_NAME}' entry.`
      : `\nThe legacy '${LEGACY_SERVER_NAME}' entry could not be removed (${tail(pyStrip(removed.stderr || removed.stdout), 200)}); remove it with: claude mcp remove ${LEGACY_SERVER_NAME} --scope user.`;
  }
  return "registered with Claude Code (all projects); restart Claude Code sessions" + note;
}

/** Remove the server and the legacy 'med-lit' entry from Claude Code's user scope. */
export async function unregisterClaudeCode(claude: string): Promise<boolean> {
  let removed = false;
  for (const name of [SERVER_NAME, LEGACY_SERVER_NAME]) {
    if ((await run([claude, "mcp", "get", name])).returncode !== 0) continue;
    const result = await run([claude, "mcp", "remove", name, "--scope", "user"]);
    if (result.returncode !== 0) throw new ValueError(`Claude Code could not remove ${name}:\n${tail(pyStrip(result.stderr || result.stdout), 500)}`);
    removed = true;
  }
  return removed;
}

export async function registerClient(name: string, executablePath: string, command: string[], console: Console): Promise<string> {
  if (name === "codex" || name === "pi") {
    const register = (options: { replace?: boolean } = {}) => (name === "codex" ? clients.registerCodex(command, options) : clients.registerPi(command, options));
    try {
      return await register();
    } catch (error) {
      if (!(error instanceof clients.RegistrationConflict)) throw error;
      return (await console.confirm(errorText(error))) ? register({ replace: true }) : `kept the existing ${name} registration`;
    }
  }
  return name === "hermes" ? registerHermes(executablePath, command, console) : registerClaudeCode(executablePath, command, console);
}

// ---------------------------------------------------------------------------------------------
// Settings

const print = (...parts: unknown[]) => { process.stdout.write(parts.map(String).join(" ") + "\n"); };

export async function askKey(provider: keys.Provider, console: Console): Promise<void> {
  print(`  ${provider.title}: ${provider.purpose}. Get one at ${provider.signup}`);
  const value = await console.secret("  Paste the key (input is hidden)");
  if (!value) {
    print("  skipped");
    return;
  }
  const insttoken = process.env.SCOPUS_INSTTOKEN || (keys.readKeys().SCOPUS_INSTTOKEN ?? null);
  const [ok, message] = await hooks.testKey(provider, value, { insttoken });
  print(`  test: ${message}`);
  if (ok === false && !(await console.confirm("  Save it anyway?", false))) return;
  keys.setKey(provider, value);
  process.env[provider.env] = value;
  print(`  saved to ${path.join(keys.configDir(), keys.KEYS_FILE)}`);
}

/** Defaults copied into each new interactive project; each review can still change its own. */
export async function askDefaults(console: Console): Promise<void> {
  const current = settings.newSettings("interactive");
  const questions: [string, string, string, (v: string) => unknown][] = [
    ["search.years", "Publication years ('2020-', '2010-2020', 'all'; empty = last three years)",
      current.search.years || "", v => v || null],
    ["search.per_source", "Records per source (1-200)", String(current.search.per_source), pyInt],
    ["search.preprint_allow", "Keep preprints? (y/n)", current.search.preprint_allow ? "y" : "n", v => v.toLowerCase().startsWith("y")],
    ["fetch.limit", "Most articles to fetch per search (empty = no limit)", String(current.fetch.limit || ""), v => (v ? pyInt(v) : null)],
    ["wiki.max_pages", "Pages read per article for the wiki (1-50)", String(current.wiki.max_pages || ""), v => (v ? pyInt(v) : null)],
  ];
  const values: Record<string, Record<string, unknown>> = {};
  for (const [key, prompt, defaultValue, convert] of questions) {
    let value: unknown;
    for (;;) {
      try {
        value = convert(await console.text(`  ${prompt}`, defaultValue));
        settings.applyChanges(current, { [key]: value });
        break;
      } catch (error) {
        if (!(error instanceof ValueError)) throw error;
        print(`  ${errorText(error)}`);
      }
    }
    const [section, name] = key.split(".");
    (values[section] ??= {})[name] = value;
  }
  const file = settings.saveUserDefaults("interactive", values);
  const bot = settings.newSettings("bot");
  for (;;) {
    try {
      const cap = settings.sessionCap(pyInt(await console.text("  Articles a Hermes bot screens per run (1-20)", String(bot.bot!.max_new_articles))));
      settings.saveUserDefaults("bot", { bot: { max_new_articles: cap } });
      break;
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      print(`  ${errorText(error)}`);
    }
  }
  print(`  saved to ${file}; each review keeps its own copy in med-lit.settings.json`);
}

/** The setup command's arguments (argparse's Namespace). */
export interface SetupArgs {
  command?: string;
  email: string | null;
  projects_dir: string | null;
  client: string[] | null;
  ui: boolean;
  terminal: boolean;
  no_register: boolean;
  local_http?: boolean;
  dev: string | null;
  yes: boolean;
}

const unique = (values: string[]) => [...new Set(values)];

export async function setup(args: SetupArgs, console: Console): Promise<number> {
  const http = args.local_http && !args.no_register;
  let command: string[] | undefined;
  async function register(name: string, executable: string) {
    if (http && name === "codex") {
      // Explicit connect: installWork clears an earlier opt-out once the entry passes
      // validation, and clears the failure memory on success.
      await (await import("./work_dialog.ts")).installWork(args.dev);
      return "Connected Evidence Review to Codex and ChatGPT desktop through the local service.";
    }
    command ??= serverCommand(args.dev);
    return hooks.registerClient(name, executable, command, console);
  }
  // Explicit chat clients connect first; their MCP tool collects private input outside chat.
  // Explicit settings and --terminal retain the terminal workflow.
  const chatClients = Boolean(args.client && args.client.length) && args.client!.every(name => CHAT_SETUP_CLIENTS.has(name));
  const bootstrap = chatClients && !args.no_register && !(args.terminal ?? false) && !args.email && !args.projects_dir;
  if (http && args.ui && args.client?.[0] === "codex") return hooks.uiMain(args);
  if (bootstrap || (args.ui && chatClients && !args.no_register)) {
    for (const name of unique(args.client!)) {
      let found: string | null;
      if (http && name === "codex") found = "desktop";
      else if (name === "hermes") found = hooks.findHermes();
      else found = hooks.which(name === "claude-code" ? "claude" : name);
      if (!found) throw new ValueError(`${clients.CLIENT_NAMES[name]} was not found. Install it before connecting Evidence Review.`);
      const message = await register(name, found);
      print(message);
      if (message.includes("failed")) return 1;
    }
    if (!args.ui) {
      const names = unique(args.client!).map(name => clients.CLIENT_NAMES[name]).join(", ");
      const conversation = args.client!.includes("hermes") ? "Use a new or reloaded chat" : "Start a new conversation";
      print(`Connected. ${conversation} in ${names}, `
        + 'then say "Set up Evidence Review". Enter email and keys only in the private form it opens, never in chat.');
      return 0;
    }
  }
  if (args.ui) return hooks.uiMain(args);
  keys.loadIntoEnviron();
  print("Evidence Review setup. Settings go to", keys.configDir());
  let email = args.email || (await console.text("Contact email for PubMed and Unpaywall", process.env.NCBI_EMAIL ?? ""));
  while (!EMAIL.test(email || "")) {
    if (console.assumeYes) throw new SystemExit("A valid --email is required with --yes");
    email = await console.text("Please enter a valid email address");
  }
  const folder = args.projects_dir || (await console.text("Folder for your reviews", projectsDir()));
  keys.writeConfig({ NCBI_EMAIL: email, MED_LIT_PROJECTS_DIR: userPath(folder) });

  if (!console.assumeYes) {
    print("\nAPI keys are optional; everything works with just the email.");
    const stored = Object.fromEntries(keys.status().map(row => [row.key, row.source]));
    for (const provider of keys.PROVIDERS) {
      const state = stored[provider.name] ? ` (currently from the ${stored[provider.name]})` : "";
      if (await console.confirm(`Add a ${provider.title} key${state}?`, false)) await askKey(provider, console);
    }
  }

  if (!console.assumeYes && (await console.confirm("\nSet your default settings for new reviews now?", false))) {
    await askDefaults(console);
  }

  if (args.no_register) {
    print("\nSaved. Skipped client registration (--no-register).");
    return 0;
  }
  const found: Record<string, string | null> = {
    hermes: hooks.findHermes(), "claude-code": hooks.which("claude"), codex: hooks.which("codex"), pi: hooks.which("pi"),
  };
  if (http && args.client?.includes("codex")) found.codex ??= "desktop";
  const wanted = args.client && args.client.length ? args.client : Object.keys(found).filter(name => found[name]);
  print();
  if (!wanted.length) print("No Hermes, Claude Code, Codex or pi found. Register the server yourself with:", serverCommand(args.dev).join(" "));
  let failed = false;
  for (const name of wanted) {
    const executablePath = Object.hasOwn(found, name) ? found[name] : null;
    if (!executablePath) {
      print(`- ${name}: not found on this machine`);
      failed = true;
      continue;
    }
    const prompt = http && name === "codex" ? "Install the Evidence Review login service for Codex and ChatGPT?" : `Register Evidence Review with ${name}?`;
    if (!(await console.confirm(prompt))) continue;
    const message = await register(name, executablePath);
    failed ||= message.includes("failed");
    print(`- ${name}: ${message}`);
  }
  // 2.2 exception: was "Manage keys later with: uvx med-lit-mcp keys"
  print(`\nDone. Ask your agent: "Start a new review on …". Manage keys later with: ${COMMAND} keys`);
  return failed ? 1 : 0;
}

export interface KeysArgs { command?: string; action: string | null; name: string | null }

const pad = (s: string, width: number) => s + " ".repeat(Math.max(0, width - [...s].length));

export async function keysCommand(args: KeysArgs, console: Console): Promise<number> {
  keys.loadIntoEnviron();
  if (args.action === null || args.action === "list") {
    for (const row of keys.status()) print(`${pad(row.key, 18)} ${pad(row.title, 28)} ${pad(row.source || "not set", 12)} ${row.value || ""}`);
    print(`\nKey store: ${path.join(keys.configDir(), keys.KEYS_FILE)}`);
    return 0;
  }
  let providers: keys.Provider[];
  if (!args.name) {
    if (args.action !== "test") throw new SystemExit(`Name the key: ${Object.keys(keys.BY_NAME).join(", ")}`);
    providers = keys.status().filter(row => row.source).map(row => keys.BY_NAME[row.key]);
  } else {
    if (!Object.hasOwn(keys.BY_NAME, args.name)) {
      throw new SystemExit(`Unknown key '${args.name}'; use one of ${Object.keys(keys.BY_NAME).join(", ")}`);
    }
    providers = [keys.BY_NAME[args.name]];
  }
  if (args.action === "set") {
    await askKey(providers[0], console);
  } else if (args.action === "remove") {
    print(keys.removeKey(providers[0]) ? "removed" : "that key was not in the key store");
  } else if (args.action === "test") {
    if (!providers.length) print("No keys are set.");
    for (const provider of providers) {
      const value = process.env[provider.env] ?? "";
      if (!value) {
        print(`${provider.name}: not set`);
        continue;
      }
      const [, message] = await hooks.testKey(provider, value, { insttoken: process.env.SCOPUS_INSTTOKEN ?? null });
      print(`${provider.name}: ${message}`);
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Command line (argparse, with Python's texts)

const MAIN_USAGE = "usage: evidence-review [-h] {setup,keys} ...";
const MAIN_HELP = `${MAIN_USAGE}

positional arguments:
  {setup,keys}
    setup       Set your email, folder and keys; register with Hermes, Claude
                Code, Codex or pi
    keys        Show, set, remove or test API keys

options:
  -h, --help    show this help message and exit
`;
const SETUP_USAGE = `usage: evidence-review setup [-h] [--email EMAIL] [--projects-dir PROJECTS_DIR]
                         [--client {hermes,claude-code,codex,pi,chatgpt}]
                         [--ui] [--terminal] [--no-register] [--dev CHECKOUT]
                         [--yes]`;
const SETUP_HELP = `${SETUP_USAGE}

options:
  -h, --help            show this help message and exit
  --email EMAIL
  --projects-dir PROJECTS_DIR
  --client {hermes,claude-code,codex,pi,chatgpt}
                        Register with this client (repeatable); default: every
                        one found
  --ui                  Open the private settings form (Hermes, Claude Code,
                        Codex or ChatGPT desktop)
  --terminal            Enter settings privately in this terminal instead of
                        configuring from chat
  --no-register         Only save settings and keys
  --dev CHECKOUT        Run the server from a source checkout (development)
  --yes                 Accept defaults without asking (keys are skipped)
`;
const KEYS_USAGE = "usage: evidence-review keys [-h] [{list,set,remove,test}] [name]";
const KEYS_HELP = `${KEYS_USAGE}

positional arguments:
  {list,set,remove,test}
  name                  ncbi, openalex, semantic-scholar, scopus, scopus-
                        insttoken

options:
  -h, --help            show this help message and exit
`;
const BOT_USAGE = `usage: evidence-review setup bot [-h] [--edit PROJECT] [--from-run RUN_ID]
                             [--name NAME] [--schedule CRON] [--dev CHECKOUT]
                             [--yes]`;
const BOT_HELP = `${BOT_USAGE}

Create a scheduled bot project (a Hermes cron job), or change one with --edit.

options:
  -h, --help         show this help message and exit
  --edit PROJECT     Update the shared bot server and edit the bot's
                     schedule, caps, criteria, question or status
  --from-run RUN_ID  Copy the question and criteria from this search
  --name NAME        Name of the new bot project
  --schedule CRON    Cron schedule such as '0 5 * * *' (daily at 05:00)
  --dev CHECKOUT     Run the bot's server from a source checkout (development)
  --yes              Accept defaults without asking
`;

const HELP = { dest: "help", flags: ["-h", "--help"], action: "help" as const };

const mainParser = () => new ArgumentParser("evidence-review", MAIN_USAGE, MAIN_HELP, [
  HELP,
  { dest: "command", choices: ["setup", "keys"] },
]);

const setupParser = () => new ArgumentParser("evidence-review setup", SETUP_USAGE, SETUP_HELP, [
  HELP,
  { dest: "email", flags: ["--email"] },
  { dest: "projects_dir", flags: ["--projects-dir"] },
  { dest: "client", flags: ["--client"], action: "append", choices: ["hermes", "claude-code", "codex", "pi", "chatgpt"] },
  { dest: "ui", flags: ["--ui"], action: "true" },
  { dest: "terminal", flags: ["--terminal"], action: "true" },
  { dest: "local_http", flags: ["--local-http"], action: "true" },
  { dest: "no_register", flags: ["--no-register"], action: "true" },
  { dest: "dev", flags: ["--dev"] },
  { dest: "yes", flags: ["--yes"], action: "true" },
]);

const keysParser = () => new ArgumentParser("evidence-review keys", KEYS_USAGE, KEYS_HELP, [
  HELP,
  { dest: "action", choices: ["list", "set", "remove", "test"] },
  { dest: "name" },
]);

export const botParser = () => new ArgumentParser("evidence-review setup bot", BOT_USAGE, BOT_HELP, [
  HELP,
  { dest: "edit", flags: ["--edit"] },
  { dest: "from_run", flags: ["--from-run"] },
  { dest: "name", flags: ["--name"] },
  { dest: "schedule", flags: ["--schedule"] },
  { dest: "dev", flags: ["--dev"] },
  { dest: "yes", flags: ["--yes"], action: "true" },
]);

/**
 * The main parser with its sub-commands: options before the command are the main parser's; the
 * sub-command parses the rest, and what neither recognizes is the main parser's error.
 */
function parseMain(argv: string[]): Namespace {
  const parser = mainParser();
  let index = argv.findIndex(arg => arg === "--" || !arg.startsWith("-") || arg === "-");
  const before = argv.slice(0, index < 0 ? argv.length : index);
  if (index >= 0 && argv[index] === "--") index = index + 1 < argv.length ? index + 1 : -1;
  const [ns, extras] = parser.parseKnownArgs(before);
  if (index < 0) parser.error("the following arguments are required: command");
  const command = argv[index];
  parser.parseKnownArgs(["--", command]); // an unknown command is an invalid choice
  const sub = command === "setup" ? setupParser() : keysParser();
  const [values, more] = sub.parseKnownArgs(argv.slice(index + 1));
  const leftover = [...extras, ...more];
  if (leftover.length) parser.error(`unrecognized arguments: ${leftover.join(" ")}`);
  return { ...ns, command, ...values };
}

export async function botMain(argv: string[]): Promise<number> {
  const parser = botParser();
  const args = parser.parseArgs(argv);
  if (args.schedule && !/^\d{1,2} \d{1,2} \* \* [0-6*]$/.test(pyStrip(args.schedule))) {
    parser.error("--schedule must look like 'M H * * *' (daily) or 'M H * * D' (weekly, D = 0-6, 0 = Sunday)");
  }
  try {
    const cliBot = await import("./cli_bot.ts");
    return await cliBot.main(args as any, new Console(args.yes));
  } catch (error) {
    if (error instanceof KeyboardInterrupt || error instanceof EOFError) {
      process.stderr.write("\ncancelled\n");
      return 130;
    }
    if (error instanceof ValueError) {
      process.stderr.write(`error: ${errorText(error)}\n`);
      return 1;
    }
    throw error;
  }
}

export async function main(argv: string[]): Promise<number> {
  try {
    return await mainBody(argv);
  } finally {
    closeInput();
  }
}

async function mainBody(argv: string[]): Promise<number> {
  if (argv[0] === "setup" && argv[1] === "bot") return botMain(argv.slice(2));
  const parser = mainParser();
  const args = parseMain(argv);
  if (args.command === "setup") {
    if (args.ui && args.client !== null && (args.client.length !== 1 || !["hermes", "claude-code", "codex", "chatgpt"].includes(args.client[0]))) {
      parser.error("--ui supports one --client: hermes, claude-code, codex or chatgpt");
    }
    if (args.ui && args.terminal) parser.error("Choose --ui or --terminal");
    if (!args.ui && args.client && args.client.includes("chatgpt")) parser.error("--client chatgpt needs --ui");
  }
  const console = new Console(args.yes ?? false);
  try {
    return args.command === "setup" ? await setup(args as SetupArgs, console) : await keysCommand(args as KeysArgs, console);
  } catch (error) {
    if (error instanceof SystemExit) throw error;
    if (error instanceof KeyboardInterrupt || error instanceof EOFError) {
      process.stderr.write("\ncancelled\n");
      return 130;
    }
    if (isOSError(error) || error instanceof ValueError || error instanceof SubprocessError) {
      process.stderr.write(`Setup failed: ${errorText(error)}\n`);
      return 1;
    }
    throw error;
  }
}

/** Functions tests replace (Python patched shutil.which, find_hermes, register_client, keys.test_key, setup_ui.main). */
export const hooks = {
  which,
  findHermes,
  registerClient,
  testKey: (provider: keys.Provider, value: string, options: { insttoken?: string | null } = {}) => keys.testKey(provider, value, options),
  uiMain: async (args: SetupArgs): Promise<number> => (await import("./setup_ui.ts")).main(args),
  runCommand,
  input,
  getpass,
};
