/** Windows discovery owns its helper until tools/list. Unix helpers remain detached. */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./config.ts";
import { selfCommand } from "./entry.ts";
import { configDir } from "./keys.ts";
import { configureWork, offerBlocker, workRegistration } from "./local_registration.ts";
import { readState, startInstalledTask, updateNeeded } from "./local_service.ts";
import { type DialogOutcome, desktopOrigin, dialog, hasDisplay, korean, unattended, windowsDesktop } from "./native_dialog.ts";
import { processAlive, stopProcessTree } from "./platforms.ts";
import { WORK } from "./projects.ts";
import { TaskError } from "./windows_task.ts";
import { VERSION } from "./version.ts";
import { RUN_FILE, RUN_ID, atomicText, readJson, sqlite, withFileLock } from "./store.ts";

/** offer installs, update only replaces an older installed copy; both run by themselves at app start. */
type Request = "offer" | "update" | "turn_on" | "turn_off";
export const dialogHooks = {
  platform: process.platform, offerTimeoutMs: 150_000, spawn, desktopOrigin,
  dialog, hasDisplay, korean, unattended, configureWork, launch, windowsDesktop, stopProcessTree,
};

const texts = {
  off: [
    "Turn off the Evidence Review background service? This removes its login item, access token and Codex entry. Your reviews, keys, settings and plugin are kept.",
    "Evidence Review 백그라운드 서비스를 끌까요? 로그인 시작 항목, 서비스 접속 토큰과 Codex 연결 항목을 삭제합니다. 리뷰, 키, 설정과 플러그인은 그대로 둡니다.",
  ],
  done: [
    // Upgrading from 0.5.6 or earlier goes through the med-lit plugin, so the notice names the
    // plugin rather than the mention, which differs until the client re-registers.
    "Evidence Review is ready. Fully quit and reopen ChatGPT, then use the Evidence Review plugin in a new Work chat. It runs in the background on this computer and starts by itself when you sign in or open ChatGPT. To stop it, ask the Evidence Review plugin to turn off the background service.",
    "Evidence Review가 준비되었습니다. ChatGPT를 완전히 종료했다가 다시 열고 새 Work 채팅에서 Evidence Review 플러그인을 사용하세요. 이 컴퓨터에서 백그라운드로 실행되며, 로그인하거나 ChatGPT를 열 때 저절로 시작됩니다. 끄려면 Evidence Review 플러그인에 백그라운드 서비스를 꺼 달라고 하세요.",
  ],
  updated: [
    // 0.5.7 users update through the med-lit plugin and do not have @evidence-review yet.
    `Evidence Review was updated to version ${VERSION}. If the Evidence Review plugin does not respond, fully quit and reopen ChatGPT.`,
    `Evidence Review가 ${VERSION} 버전으로 업데이트되었습니다. Evidence Review 플러그인이 응답하지 않으면 ChatGPT를 완전히 종료한 뒤 다시 여세요.`,
  ],
  removed: [
    "The Evidence Review background service is off. Fully quit and reopen ChatGPT desktop.",
    "Evidence Review 백그라운드 서비스를 껐습니다. ChatGPT 데스크톱 앱을 완전히 종료한 뒤 다시 여세요.",
  ],
};

const events = [
  "not-desktop", "no-display", "already-installed", "existing-config", "already-asked",
  "already-declined", "not-installed", "dialog-busy", "confirm-removal",
  "probe-error", "probe-timeout", "task-denied", "task-failed", "port-busy", "server-not-ready",
  "helper-started", "offer-timeout", "declined", "dismissed", "dialog-error", "setup-error",
  "search-running", "connected", "updated", "removed",
] as const;
type EventCode = typeof events[number];

function readSmallFile(file: string) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  return info?.isFile() && info.size <= 4096 ? fs.readFileSync(file, "utf8").trim() : "";
}

const optOutFile = () => path.join(configDir(), "work-opt-out");
const launchFile = () => path.join(configDir(), "work-prompt-launch");
const failureFile = () => path.join(configDir(), "work-setup-failed");

/** A confirmed turn-off must stick: the still installed plugin must not start the
 * service again at the next launch. The old "declined" marker counts as an opt-out too. */
export function optedOut(directory = configDir()) {
  return fs.existsSync(path.join(directory, "work-opt-out"))
    || readSmallFile(path.join(directory, "work-prompted")) === "declined";
}

/** Written before a confirmed removal, so a crash during removal cannot reinstall. */
export function setOptOut() {
  atomicText(optOutFile(), "off\n", { private: true });
}

/** An explicit turn_on or `connect codex` is new consent: the opt-out goes away. */
export function clearOptOut() {
  fs.rmSync(optOutFile(), { force: true });
  fs.rmSync(path.join(configDir(), "work-prompted"), { force: true });
}

/** A success clears the failure memory, so a later different failure shows its notice. */
export function clearFailureMemory() {
  fs.rmSync(failureFile(), { force: true });
}

/** An explicit installation path (`connect codex`, `setup --chatgpt`,
 * `setup --local-http --client codex`) is new consent: configureWork clears the
 * opt-out once the entry and state pass validation, and success clears the failure
 * memory. The automatic offer never uses this and never clears an opt-out. */
export async function installWork(dev: string | null = null): Promise<boolean> {
  const changed = await configureWork("connect", dev, false, clearOptOut);
  clearFailureMemory();
  return changed;
}

/** An explicit removal: the durable opt-out is written after validation and before
 * anything is stopped or unregistered, so a refused removal (foreign or edited
 * entry, invalid state) leaves none and a failed stop keeps it. */
export async function removeWork(fromService = false): Promise<boolean> {
  return configureWork("remove", null, fromService, setOptOut);
}

/** A review search started by med-lit is still running when a run manifest records
 * it with a live process. Only the registered projects are scanned; a dead pid, an
 * unreadable manifest or a worker-thread search (no pid, Electron builds only) does
 * not count. An automatic update must not interrupt a search; the next launch does
 * the update then. */
function searchRunning(): boolean {
  try {
    const registry = readJson(path.join(stateDir(), "projects.json")) as
      { projects?: Record<string, { path?: string }> } | null;
    for (const entry of Object.values(registry?.projects ?? {})) {
      if (!entry?.path) continue;
      const runs = path.join(entry.path, WORK, "runs");
      let names: string[];
      try {
        names = fs.readdirSync(runs, { withFileTypes: true })
          .filter(item => item.isDirectory() && RUN_ID.test(item.name)).map(item => item.name);
      } catch { continue; }
      for (const name of names) {
        let manifest: any;
        try { manifest = readJson(path.join(runs, name, RUN_FILE)); } catch { continue; }
        const pid = manifest?.search_pid;
        if (manifest?.search_status === "running" && Number.isSafeInteger(pid) && pid > 0 && processAlive(pid)) return true;
      }
    }
  } catch { /* An unreadable registry cannot prove that a search runs. */ }
  return false;
}

async function log(event: EventCode) {
  // The user may share this log. Carry forward only known codes, never launch IDs or error text.
  try {
    const file = path.join(configDir(), "work-setup.log");
    await withFileLock(file + ".lock", () => {
      const history = readSmallFile(file).split(/\r?\n/).filter(line => events.some(code => code === line));
      // Only fixed codes inherit the profile folder ACL on Windows. Updating
      // this log must not launch PowerShell during a suppressed discovery.
      atomicText(file, [...history.slice(-49), event].join("\n") + "\n");
    });
  } catch { /* Logging must not change the outcome of registration or removal. */ }
}

async function skip(reason: EventCode): Promise<false> {
  await log(reason);
  return false;
}

function failureCode(error: unknown): EventCode {
  if (error instanceof TaskError) return error.code;
  const message = error instanceof Error ? error.message : "";
  if (/Cannot bind|already using|using med-lit.s port/i.test(message)) return "port-busy";
  if (/did not start/i.test(message)) return "server-not-ready";
  return "setup-error";
}

function failure(error: unknown, ko: boolean) {
  const message = error instanceof Error ? error.message : "";
  if (error instanceof TaskError) {
    return ko ? "Windows 작업을 등록하거나 시작할 수 없습니다. 작업 스케줄러 권한을 확인하세요."
      : "Windows could not register or start the task. Check your Task Scheduler permissions.";
  }
  if (/bind|\bport\b|did not start/i.test(message)) {
    return ko ? "서비스에 연결할 수 없습니다. 다른 프로그램이 Evidence Review 포트를 사용하는지 확인하고 다시 시도하세요."
      : "The service could not start. Check whether another program is using the Evidence Review port and try again.";
  }
  if (/Codex|toml|mcp_servers/i.test(message)) {
    return ko ? "Codex 설정을 변경할 수 없습니다. 기존 Evidence Review 연결과 파일 권한을 확인하고 다시 시도하세요."
      : "Codex settings could not be updated. Check the existing Evidence Review entry and file permissions, then retry.";
  }
  return ko ? "로그인 서비스 설정을 변경할 수 없습니다. Node.js 22.13 이상과 로그인 항목 및 파일 권한을 확인하고 다시 시도하세요."
    : "Could not change the login service. Check Node.js 22.13 or later, login permissions and file access, then retry.";
}

export async function runDialog(request: Request, parent: number): Promise<boolean> {
  if (dialogHooks.unattended(process.env)) return false;
  const removing = request === "turn_off";
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const windows = dialogHooks.platform === "win32";
  if (!removing && process.env.MED_LIT_DESKTOP_PLUGIN !== "1") return skip("not-desktop");
  if (windows) await log("helper-started");
  const info = windows ? dialogHooks.windowsDesktop(parent, removing) : null;
  if (typeof info === "string") return skip(info);
  const desktop = info ? info.desktop : removing ? null : dialogHooks.desktopOrigin(parent);
  if (!removing && !desktop) return skip("not-desktop");

  const launch = launchFile();
  // Discovery and a manual retry can start together. A suppressed offer must not
  // take the dialog lock away from the user's request.
  function suppressedOffer(): EventCode | null {
    if (request !== "offer" && request !== "update") return null;
    // A confirmed turn-off, the old declined marker or this launch must not install again.
    if (optedOut()) return "already-declined";
    if (readSmallFile(launch) === desktop) return "already-asked";
    return null;
  }
  const suppressed = suppressedOffer();
  if (suppressed) return skip(suppressed);
  if (!(info?.display ?? dialogHooks.hasDisplay())) return skip("no-display");

  // Do not queue behind another dialog or fall back to an in-process lock.
  const lock = new (sqlite().DatabaseSync)(path.join(configDir(), ".work-dialog.lock"));
  try {
    try { lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE"); } catch { return skip("dialog-busy"); }
    let state;
    try { state = readState(); } catch { return skip("setup-error"); }
    if (removing && state?.codexHome) process.env.CODEX_HOME = state.codexHome;
    const registration = workRegistration();
    if (registration === "foreign") return skip("existing-config");
    if (removing && (!state || registration !== "managed")) return skip("not-installed");
    // A killed installer may have saved state and even started the service
    // before committing config.toml. The next launch repairs it without asking.
    if (request === "update" && registration !== "managed") return skip("not-installed");
    let updated = false;
    if (!removing && registration === "managed") {
      // An installed service stays until the plugin carries a strictly newer version.
      // The check reads files only, never PowerShell, so discovery stays cheap.
      if (request === "offer" || !updateNeeded(state)) return skip("already-installed");
      // An update must not interrupt a review search; the next launch updates then.
      if (searchRunning()) return skip("search-running");
      updated = true;
    }

    if (desktop) {
      // Another helper could have finished since the initial check.
      const reason = suppressedOffer();
      if (reason) return skip(reason);
      // Record the launch before installing so a crash cannot install twice.
      atomicText(launch, desktop + "\n", { private: true });
    }

    const ko = info?.ko ?? dialogHooks.korean();
    const language = ko ? 1 : 0;
    const ok = ko ? "확인" : "OK";
    const notice = (message: string, seconds: number) => dialogHooks.dialog(message, ok, undefined, windows ? seconds : undefined);
    // Send the setup result before a final synchronous WinForms notice.
    const report = async (installed: boolean) => {
      if (windows && request === "turn_on" && process.send && process.connected) {
        await new Promise<void>(resolve => process.send!({ installed }, () => resolve()));
      }
    };
    if (removing) {
      // Installing needs no question anymore; the turn-off confirmation stays.
      await log("confirm-removal");
      let outcome: DialogOutcome;
      try {
        outcome = dialogHooks.dialog(texts.off[language], ko ? "끄기" : "Turn off", ko ? "취소" : "Cancel");
      } catch {
        return skip("dialog-error");
      }
      if (outcome !== "accepted") return skip(outcome === "error" ? "dialog-error" : outcome);
    }
    try {
      // The consent markers move with the validated operation, never with a refused one:
      // a confirmed turn-off writes the opt-out after validation and before anything is
      // stopped or unregistered, an explicit turn_on clears it after validation, and an
      // automatic offer carries none. A crash or a failed stop keeps the opt-out written
      // here, so a removal cannot lead to a reinstall.
      await dialogHooks.configureWork(removing ? "remove" : "connect", null, removing,
        removing ? setOptOut : request === "turn_on" ? clearOptOut : undefined);
    } catch (error) {
      const code = windows ? failureCode(error) : "setup-error";
      await log(code);
      await report(false);
      // The same failure is not repeated at every launch: show the notice again
      // only when the code changes or after an explicit turn_on.
      if (removing || request === "turn_on" || readSmallFile(failureFile()) !== code) {
        const shown = notice(failure(error, ko), 18);
        if (shown === "error") await log("dialog-error");
        // Record the failure code only if the notice was really shown.
        else if (!removing) atomicText(failureFile(), code + "\n", { private: true });
      }
      return false;
    }
    const message = removing ? texts.removed[language] : updated ? texts.updated[language] : texts.done[language];
    await log(removing ? "removed" : updated ? "updated" : "connected");
    clearFailureMemory();
    await report(true);
    if (notice(message, removing ? 8 : 20) === "error") await log("dialog-error");
    return true;
  } finally {
    lock.close();
  }
}

// This entry has no tools. The app-server merges same-name plugin and
// configured servers, so the HTTP service cannot bootstrap its own stopped task.
export async function startOnDiscovery(args: string[]) {
  if (args.length !== 1 || !path.isAbsolute(args[0])) return 2;
  process.env.MED_LIT_CONFIG_DIR = args[0];
  if (!dialogHooks.unattended(process.env)) {
    try { startInstalledTask(process.ppid); } catch (error) { await log(failureCode(error)); }
  }
  const { serve } = await import("./mcp/protocol.ts");
  await serve({ name: "med-lit-start", version: VERSION, instructions: "", tools: [], prompts: [], toolHandlers: {}, promptHandlers: {} });
  return 0;
}

export async function main(args: string[]): Promise<number> {
  const [request, parent] = args;
  if (request !== "offer" && request !== "update" && request !== "turn_on" && request !== "turn_off") return 2;
  return await runDialog(request, Number(parent)) ? 0 : 1;
}

/** A tool-free plugin entry. Once the service is registered as "med-lit", Codex no longer starts the
 * plugin's own "med-lit" server, so updates need an entry with another name. */
export async function updateOnDiscovery() {
  const { serve } = await import("./mcp/protocol.ts");
  const hooks = process.env.MED_LIT_DESKTOP_PLUGIN === "1" ? discoveryHooks("update") : undefined;
  await serve({ name: "med-lit-update", version: VERSION, instructions: "", tools: [], prompts: [], toolHandlers: {}, promptHandlers: {} }, undefined, hooks);
  return 0;
}

/** Reads files only. Most app starts have nothing to update and must not start a helper. */
function updateReady() {
  try {
    const state = readState();
    if (optedOut() || offerBlocker(state !== null) !== "already-installed" || !updateNeeded(state)) return false;
    if (!searchRunning()) return true;
    void log("search-running");
  } catch { /* The service keeps running as it is. */ }
  return false;
}

export function discoveryHooks(request: "offer" | "update" = "offer") {
  const codex = (client: string | null) => client?.split(" ")[0] === "codex-mcp-client";
  if (dialogHooks.platform !== "win32") {
    return { onInitialize(client: string | null) {
      if (codex(client) && (request === "offer" || updateReady())) dialogHooks.launch(request);
    } };
  }
  return { async beforeToolsList(client: string | null, signal: AbortSignal) {
    if (!codex(client) || signal.aborted || dialogHooks.unattended(process.env)) return;
    if (request === "update" && !updateReady()) return;
    try {
      const directory = configDir();
      if (optedOut(directory)) {
        void log("already-declined");
        return;
      }
      const blocked = offerBlocker(readState() !== null);
      if (blocked && request === "offer") {
        void log(blocked);
        return;
      }
      // Claim discovery before starting a helper. The helper still serializes
      // the installation with manual setup and removal using .work-dialog.lock.
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const lock = new (sqlite().DatabaseSync)(path.join(directory, ".work-offer.lock"));
      try {
        try { lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE"); } catch {
          void log("dialog-busy");
          return;
        }
        await dialogHooks.launch(request, undefined, signal);
      } finally {
        lock.close();
      }
    } catch {
      void log("setup-error");
    }
  } };
}

function launch(request: Request, onRemoved?: () => void, signal?: AbortSignal): Promise<boolean> | void {
  if (dialogHooks.unattended(process.env)) return;
  const windows = dialogHooks.platform === "win32";
  let command = selfCommand("work-dialog", request, String(process.ppid));
  if (request === "turn_off" && process.platform === "linux") {
    // Run outside the unit's control group so stopping the unit cannot interrupt cleanup.
    command = ["/usr/bin/systemd-run", "--user", "--collect", "--quiet", "--setenv=MED_LIT_CONFIG_DIR=" + configDir(), "--", ...command];
  }
  const child = dialogHooks.spawn(command[0], command.slice(1), {
    // Windows cannot delete an installed bundle while it is a working directory.
    cwd: request === "turn_off" ? configDir() : undefined,
    detached: !windows, windowsHide: true,
    stdio: windows && request === "turn_on" ? ["ignore", "ignore", "ignore", "ipc"] : "ignore",
  });
  if (!windows) {
    child.on("error", () => { /* Discovery must work even if helpers are unavailable. */ });
    child.unref();
    return;
  }
  // Keep the Windows helper in the original job. Bound the entire operation,
  // including synchronous PowerShell calls, from the responsive stdio process.
  return new Promise<boolean>(resolve => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (success: boolean, error?: EventCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (error) void log(error);
      if (success) onRemoved?.();
      resolve(success);
    };
    const cancel = () => {
      finish(false, signal?.aborted ? undefined : "offer-timeout");
      child.unref();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { dialogHooks.stopProcessTree(child.pid, 2500); } catch { child.kill(); }
      }
    };
    if (request === "turn_on") {
      child.once("message", result => {
        if (typeof result === "object" && result && "installed" in result && typeof result.installed === "boolean") {
          finish(result.installed);
        }
      });
    }
    child.once("error", () => finish(false, "dialog-error"));
    child.once("exit", code => finish(code === 0, code === 0 || code === 1 ? undefined : "dialog-error"));
    if (request === "offer" || request === "update") {
      timer = setTimeout(cancel, dialogHooks.offerTimeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
    }
  });
}
