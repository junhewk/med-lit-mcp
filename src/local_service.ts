/** A per-user background service. The package in the npm cache can disappear at any time. */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ValueError, errorText } from "./compat/py.ts";
import { entryPath } from "./entry.ts";
import { home } from "./config.ts";
import { configDir } from "./keys.ts";
import { KNOWN_PORTS, NEW_PORTS, PORT, endpoint, instancePath, SHUTDOWN_GRACE_MS } from "./local_token.ts";
import { processAlive, windowsPowerShell } from "./platforms.ts";
import { atomicText } from "./store.ts";
import { windowsParentChain } from "./native_dialog.ts";
import { ownedTaskScript, quotePS, registrationScript, taskScript, TaskError, windowsTask } from "./windows_task.ts";
import { VERSION } from "./version.ts";

const label = "org.med-lit-mcp.work";
const unit = label + ".service";
const taskName = "$task = 'med-lit-mcp Work ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value";
export interface ServiceState { entry: string; node: string; port?: number; codexHome?: string; taskId?: string; startWithChatGPT?: boolean; startNode?: string }
const stateFile = () => path.join(configDir(), "work-service.json");

/** An installation without a recorded port predates this field and keeps the legacy port. */
export function portOf(state: ServiceState | null): number {
  return state?.port ?? PORT;
}

function command(program: string, args: string[], allowed: number[] = [], timeout = 30_000) {
  const result = spawnSync(program, args, { timeout, windowsHide: true, stdio: "ignore" });
  if (serviceHooks.platform === "win32" && result.status !== 0) {
    throw new TaskError(result.status === 5 ? "task-denied" : "task-failed");
  }
  if (result.status !== 0 && !allowed.includes(result.status ?? -1)) throw new ValueError("Could not manage the med-lit user service with " + program + ". Check your login session and permissions.");
}

function plistValue(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unitValue(value: string) {
  return JSON.stringify(value.replaceAll("%", "%%").replaceAll("$", "$$"));
}

function powershell(script: string, timeout = 15_000) {
  const program = windowsPowerShell();
  if (!program) throw new TaskError("task-failed");
  serviceHooks.command(program, ["-NoProfile", "-NonInteractive", "-Command", taskScript(script)], [], timeout);
}

/** The enable file belongs only to this task generation. Never register here. */
export function startInstalledTask(parent: number) {
  if (serviceHooks.platform !== "win32") return;
  const state = readState();
  if (!state?.startWithChatGPT) return;
  const task = windowsTask(state, configDir());
  const marker = fs.lstatSync(task.marker, { throwIfNoEntry: false });
  if (!marker?.isFile()) return;
  // No shell on normal, repeated discovery. A PID from an earlier boot is stale.
  let uptime = 0;
  try { uptime = serviceHooks.uptime(); } catch { /* Ask Task Scheduler directly. */ }
  if (marker.mtimeMs > Date.now() - uptime * 1000) {
    const pid = Number(fs.readFileSync(task.marker, "utf8"));
    if (Number.isSafeInteger(pid) && pid > 1 && pid < 0x80000000 && processAlive(pid)) return;
  }
  // The default 15 s also covers a cold start on Windows.
  powershell(`${taskName}
${windowsParentChain(parent)}
if (!$desktop) { exit 0 }
${ownedTaskScript(task)}
if ($job -and $job.State -eq 'Ready' -and $job.Triggers.Count -eq 0 -and [IO.File]::Exists(${quotePS(task.marker)})) {
  Start-ScheduledTask -InputObject $job
}`);
}

function serviceFile() {
  if (serviceHooks.platform === "darwin") return path.join(home(), "Library", "LaunchAgents", label + ".plist");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "systemd", "user", unit);
}

function start(state: ServiceState) {
  const { entry, node } = state;
  if (!fs.existsSync(node)) throw new ValueError("Node.js is missing. Install Node.js 22.13+ and rerun connect codex.");
  const args = [node, entry, "serve", "--config-dir", configDir()];
  if (serviceHooks.platform === "win32") {
    const task = windowsTask(state, configDir());
    const register = (logon: boolean) => powershell(taskName + registrationScript(task, logon));
    try {
      register(!state.startWithChatGPT);
    } catch (error) {
      if (state.startWithChatGPT || !(error instanceof TaskError) || error.code !== "task-denied") throw error;
      state.startWithChatGPT = true;
      atomicText(stateFile(), JSON.stringify(state));
      register(false);
    }
    atomicText(task.marker, "enabled\n");
    powershell(`${taskName}
Start-ScheduledTask -TaskName $task -TaskPath '\\'`);
    return;
  }
  const file = serviceFile();
  if (serviceHooks.platform === "darwin") {
    atomicText(file, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>
${args.map(arg => "<string>" + plistValue(arg) + "</string>").join("\n")}
</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
</dict></plist>
`);
    serviceHooks.command("launchctl", ["bootstrap", "gui/" + process.getuid!(), file]);
  } else {
    atomicText(file, `[Unit]
Description=med-lit local MCP server

[Service]
ExecStart=${args.map(unitValue).join(" ")}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`);
    serviceHooks.command("systemctl", ["--user", "daemon-reload"]);
    serviceHooks.command("systemctl", ["--user", "enable", "--now", unit]);
  }
}

function stop(state: ServiceState, onStopped?: () => void, fromService = false) {
  const file = serviceHooks.platform === "win32" ? null : serviceFile();
  if (!file) {
    const task = windowsTask(state, configDir());
    // Disarm the supervisor before stopping or unregistering. The current
    // HTTP process will also stop listening when its own marker disappears.
    fs.rmSync(task.marker, { force: true });
    powershell(`${taskName}${ownedTaskScript(task)}
if ($job) {
  ${fromService ? "" : "if ($job.State -eq 'Running') { Stop-ScheduledTask -InputObject $job }"}
  Unregister-ScheduledTask -InputObject $job -Confirm:$false
}`);
  } else if (fs.existsSync(file)) {
    if (serviceHooks.platform === "darwin") {
      const target = "gui/" + process.getuid!() + "/" + label;
      serviceHooks.command("launchctl", ["bootout", target], [3, 113]);
    } else {
      // A failed installation can leave a unit on disk that systemd never loaded.
      serviceHooks.command("systemctl", ["--user", "stop", unit], [5]);
    }
  }
  // From here on, even a failure cleaning up files requires restarting the old service.
  onStopped?.();
  fs.rmSync(instancePath(), { force: true });
  if (file && fs.existsSync(file)) {
    try {
      if (serviceHooks.platform === "linux") serviceHooks.command("systemctl", ["--user", "disable", unit]);
    } finally {
      // A unit that failed to enable can also fail to disable. Never strand our file.
      fs.unlinkSync(file);
      if (serviceHooks.platform === "linux") serviceHooks.command("systemctl", ["--user", "daemon-reload"]);
    }
  }
}

async function checkPort(port: number) {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", () => reject(new ValueError("Cannot bind 127.0.0.1:" + port + ". Check whether another program is using med-lit's port.")));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

/** A new installation binds the first free port; one error names every port that was busy. */
async function pickPort(): Promise<number> {
  for (const port of NEW_PORTS) {
    try {
      await serviceHooks.checkPort(port);
      return port;
    } catch { /* Every port gets a try; the error below names them all. */ }
  }
  throw new ValueError("Cannot bind 127.0.0.1:" + NEW_PORTS.join(", ") + ". Check whether another program is using med-lit's port.");
}

// Check the listening instance before sending credentials. A different program may own the port.
async function ready(token: string, port: number) {
  const url = endpoint(port);
  try {
    const instance = fs.readFileSync(instancePath(), "utf8");
    const options = { redirect: "error", signal: AbortSignal.timeout(1500) } as const;
    const probe = await fetch(url, options);
    await probe.body?.cancel();
    if (probe.status !== 401 || !instance || probe.headers.get("x-med-lit-instance") !== instance) return false;
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const init = await fetch(url, { ...options, headers, method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) });
    const id = init.headers.get("mcp-session-id");
    await init.text();
    if (!init.ok || !id) return false;
    const session = { ...headers, "Mcp-Session-Id": id };
    try {
      const initialized = await fetch(url, { ...options, headers: session, method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
      if (initialized.status !== 202) return false;
      const list = await fetch(url, { ...options, headers: session, method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
      const result = await list.json() as { result?: { tools?: { name: string }[] } };
      const tools = result.result?.tools ?? [];
      return tools.length === 3 && ["med_lit_read", "med_lit_run", "med_lit_bot"].every(name => tools.some(tool => tool.name === name));
    } finally {
      await fetch(url, { ...options, headers: session, method: "DELETE" });
    }
  } catch { return false; }
}

export const serviceHooks = { platform: process.platform, uptime: os.uptime, command, checkPort, ready, delay: (ms: number) => delay(ms) };

// Only delete an installed copy named by our own state inside the private package directory.
function discardCopy({ entry }: ServiceState) {
  if (typeof entry !== "string" || path.basename(entry) !== "med-lit-mcp.mjs") return;
  const dir = path.dirname(entry);
  if (path.dirname(dir) !== path.join(configDir(), "work-server")) return;
  if (!/^[0-9]+[.][0-9]+[.][0-9]+-[a-f0-9]{16}$/.test(path.basename(dir))) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The version an installed copy's folder names, when the entry is inside our managed
 *  folder and the version reads as three numbers. Anything else is null: never guess. */
function managedVersion(state: ServiceState | null): [number, number, number] | null {
  if (!state || typeof state.entry !== "string" || path.basename(state.entry) !== "med-lit-mcp.mjs") return null;
  const dir = path.dirname(state.entry);
  if (path.dirname(dir) !== path.join(configDir(), "work-server")) return null;
  const match = path.basename(dir).match(/^(\d+)\.(\d+)\.(\d+)-[a-f0-9]{16}$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** True when the running VERSION is strictly newer than the installed copy's version.
 *  Never downgrades and never acts on an equal version with another digest: two plugin
 *  copies would otherwise replace each other in turn. Reads files only, never PowerShell. */
export function updateNeeded(state: ServiceState | null): boolean {
  const installed = managedVersion(state);
  const current = VERSION.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!installed || !current) return false;
  for (let i = 0; i < 3; i++) {
    const now = Number(current[i + 1]);
    if (now !== installed[i]) return now > installed[i];
  }
  return false;
}

export function readState(): ServiceState | null {
  if (!fs.existsSync(stateFile())) return null;
  const state = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  if (typeof state?.node !== "string" || typeof state.entry !== "string"
    || (state.port !== undefined && (!Number.isInteger(state.port) || !KNOWN_PORTS.includes(state.port)))) {
    throw new ValueError("Invalid med-lit service state.");
  }
  return state;
}

export function serviceWarning(): string | null {
  try {
    const state = readState();
    if (state && !fs.existsSync(state.node)) {
      return "The service's Node.js executable is missing. Install Node.js 22.13+ and rerun connect codex from the build that installed the service.";
    }
    return null;
  } catch {
    return "Cannot read the med-lit service state. Check work-service.json in the private settings folder.";
  }
}

export function removeService(unregister: () => void, fromService = false, onValidated?: () => void) {
  const state = readState();
  // The entry and state passed their checks. A marker written here survives a failed
  // stop or unregister, so a confirmed removal cannot lead to a reinstall.
  onValidated?.();
  if (state) stop(state, undefined, fromService);
  // Keep state and credentials until the config update succeeds so removal can be retried.
  unregister();
  if (!state) return false;
  discardCopy(state);
  fs.unlinkSync(stateFile());
  return true;
}

async function waitForPort(port: number) {
  const attempts = (SHUTDOWN_GRACE_MS + 5_000) / 100;
  for (let attempt = 0; ; attempt++) {
    try {
      await serviceHooks.checkPort(port);
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      await serviceHooks.delay(100);
    }
  }
}

function activate(state: ServiceState) {
  if (serviceHooks.platform === "win32") state.taskId = randomBytes(16).toString("hex");
  atomicText(stateFile(), JSON.stringify(state));
  start(state);
}

async function waitUntilReady(token: string, port: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await serviceHooks.delay(100);
    if (await serviceHooks.ready(token, port)) return;
  }
  throw new ValueError("med-lit did not start on 127.0.0.1:" + port + ". Check the port and rerun connect codex with Node.js 22.13+.");
}

function stageCopy(sourceEntry: string, installed: string) {
  const dir = path.dirname(installed);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const staging = fs.mkdtempSync(dir + ".tmp-");
  try {
    // The standalone viewer wrapper is not copied: the installed folder runs the bundle under the
    // frozen med-lit-mcp.mjs name below, and the wrapper would import a name that is not there.
    for (const name of ["setup", "viewer", "pdfjs-dist", "THIRD_PARTY_LICENSES.md"]) {
      const source = path.join(path.dirname(sourceEntry), name);
      if (fs.existsSync(source)) fs.cpSync(source, path.join(staging, name), { recursive: true });
    }
    // The installed copy keeps the med-lit-mcp.mjs name: windows_task.ts, check-work-windows.mts
    // and existing 0.5.x state entries all validate that exact basename.
    fs.copyFileSync(sourceEntry, path.join(staging, "med-lit-mcp.mjs"));
    fs.renameSync(staging, dir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export async function installService(token: string, dev: string | null, register: () => void, onValidated?: () => void) {
  if (!["darwin", "linux", "win32"].includes(serviceHooks.platform)) throw new ValueError("Unsupported service platform.");
  // The source bundle is server/evidence-review.mjs since 0.6.0; a 0.5.x checkout's
  // server/med-lit-mcp.mjs is still accepted so an upgrade can run from either build.
  const source = dev
    ? (fs.existsSync(path.resolve(dev, "server/evidence-review.mjs"))
        ? path.resolve(dev, "server/evidence-review.mjs")
        : path.resolve(dev, "server/med-lit-mcp.mjs"))
    : entryPath();
  if (!["evidence-review.mjs", "med-lit-mcp.mjs"].includes(path.basename(source)) || !fs.existsSync(source)) {
    throw new ValueError("Use the installed Evidence Review package or --dev with a built checkout.");
  }
  const digest = createHash("sha256").update(fs.readFileSync(source)).digest("hex").slice(0, 16);
  const entry = path.join(configDir(), "work-server", VERSION + "-" + digest, "med-lit-mcp.mjs");
  const desired: ServiceState = { entry, node: process.execPath, codexHome: process.env.CODEX_HOME || undefined };
  const previous = readState();
  // The entry and state passed their checks: an explicit install path may move its consent
  // markers here, after validation and before anything is stopped or replaced.
  onValidated?.();
  if (previous?.entry === entry && previous.node === desired.node && fs.existsSync(entry) && await serviceHooks.ready(token, portOf(previous))) {
    register();
    return;
  }
  let port: number;
  if (!previous) {
    if (serviceHooks.platform !== "win32" && fs.existsSync(serviceFile())) {
      throw new ValueError("A different med-lit user service already exists.");
    }
    if (serviceHooks.platform === "win32") {
      powershell(`${taskName}
if (Get-ScheduledTask -TaskName $task -TaskPath '\\' -ErrorAction SilentlyContinue) { throw 'Task already exists' }`);
    }
    port = await pickPort();
  } else {
    // An upgrade keeps the port the installation already uses.
    port = portOf(previous);
  }
  desired.port = port;

  const created = !fs.existsSync(entry);
  if (created) stageCopy(source, entry);
  let stopped = false;
  let activating = false;
  try {
    if (previous) {
      stop(previous, () => { stopped = true; });
      try {
        await waitForPort(port);
      } catch {
        // The old port can stay busy for good, e.g. a rebooted WSL reservation.
        // Prefer a new port so the installation can continue on another one.
        port = await pickPort();
        desired.port = port;
      }
    }
    activating = true;
    activate(desired);
    await waitUntilReady(token, port);
    // Configuration can change while the new process starts. Keep the old bundle until commit.
    register();
  } catch (error) {
    let loginRestored = false;
    try {
      if (activating) {
        try {
          stop(desired);
          // The new server's port, which it held or tried to bind.
          if (previous) await waitForPort(port);
        } catch (cleanupError) {
          // Even if the port is still busy, restore the previous login entry.
          if (!previous) throw cleanupError;
        }
      }
      if (previous && stopped) {
        if (!fs.statSync(previous.entry, { throwIfNoEntry: false })?.isFile()) {
          throw new ValueError("The previous med-lit server bundle is missing.");
        }
        const node = fs.existsSync(previous.node) ? previous.node : process.execPath;
        const repaired: ServiceState = { ...previous, node };
        // Fallback mode: the med-lit-start entry keeps the command it was registered
        // with. Record it so strict block matching survives this repair.
        if (previous.startWithChatGPT) repaired.startNode = previous.startNode ?? previous.node;
        activate(repaired);
        loginRestored = true;
        // The restored server listens on the previous port.
        await waitUntilReady(token, portOf(previous));
      }
    } catch (restoreError) {
      if (!previous && error instanceof TaskError) throw error;
      const original = error instanceof ValueError ? errorText(error) : "Could not install the med-lit service.";
      if (loginRestored) {
        throw new ValueError(original + " The previous login entry was restored, but the service is not ready. "
          + "If another program is using the port, med-lit should recover once the port is free.");
      }
      if (previous) atomicText(stateFile(), JSON.stringify(previous));
      const detail = restoreError instanceof ValueError ? " " + errorText(restoreError) : "";
      throw new ValueError(original + detail + " Check Node.js 22.13+ and rerun connect codex.");
    } finally {
      if (desired.taskId) fs.rmSync(path.join(configDir(), "work-task-" + desired.taskId), { force: true });
      if (!previous) fs.rmSync(stateFile(), { force: true });
      if (created && previous?.entry !== entry) discardCopy(desired);
    }
    throw error;
  }
  if (previous && previous.entry !== entry) {
    try { discardCopy(previous); } catch {
      process.stderr.write("med-lit: the previous server copy could not be deleted.\n");
    }
  }
}
