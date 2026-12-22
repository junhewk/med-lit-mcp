import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { codexConfig } from "../src/clients.ts";
import { ValueError } from "../src/compat/py.ts";
import { configDir } from "../src/keys.ts";
import { configureWork } from "../src/local_registration.ts";
import { readState, serviceHooks, startInstalledTask, updateNeeded } from "../src/local_service.ts";
import { compactProfile } from "../src/mcp/compact.ts";
import { TaskError, watchTask, windowsTask } from "../src/windows_task.ts";
import { definition } from "../src/server.ts";
import { tokenPath } from "../src/local_token.ts";
import { desktopOrigin, dialog, nativeHooks, unattended, windowsDesktop } from "../src/native_dialog.ts";
import { VERSION } from "../src/version.ts";
import { dialogHooks, discoveryHooks, runDialog } from "../src/work_dialog.ts";
import { patch, useCase } from "./helpers.ts";

const c = useCase({ project: false });

const stateFile = () => path.join(configDir(), "work-service.json");

/** Rewrites the installation as an older plugin copy would have left it, and
 *  returns the older entry path. The state keeps the current port and token. */
function olderCopy(): string {
  const state = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  const older = state.entry.replace(VERSION + "-", "0.5.5-");
  fs.mkdirSync(path.dirname(older), { recursive: true });
  fs.copyFileSync(state.entry, older);
  fs.writeFileSync(stateFile(), JSON.stringify({ ...state, entry: older }));
  // The older plugin never created the current version's folder.
  fs.rmSync(path.dirname(state.entry), { recursive: true, force: true });
  return older;
}

function desktop() {
  process.env.MED_LIT_DESKTOP_PLUGIN = "1";
  process.env.XDG_CONFIG_HOME = path.join(c.root, "xdg");
  const messages: string[] = [];
  const commands: string[][] = [];
  patch(c, serviceHooks, "platform", "linux");
  patch(c, serviceHooks, "command", (program, args) => { commands.push([program, ...args]); });
  patch(c, serviceHooks, "checkPort", async () => {});
  patch(c, serviceHooks, "ready", async () => true);
  patch(c, serviceHooks, "delay", async () => {});
  patch(c, dialogHooks, "platform", "linux");
  patch(c, dialogHooks, "windowsDesktop", () => ({ desktop: "42:1000", display: true, ko: false }));
  patch(c, dialogHooks, "unattended", () => false);
  patch(c, dialogHooks, "hasDisplay", () => true);
  patch(c, dialogHooks, "desktopOrigin", () => "42:1000");
  patch(c, dialogHooks, "korean", () => false);
  patch(c, dialogHooks, "dialog", (text, accept) => { messages.push(text, accept); return "declined"; });
  const entry = path.join(c.root, "server", "evidence-review.mjs");
  fs.mkdirSync(path.dirname(entry));
  fs.writeFileSync(entry, "fake server");
  patch(c, dialogHooks, "configureWork", (action, _, fromService, onValidated) => configureWork(action, c.root, fromService, onValidated));
  return { commands, messages };
}

test("no setup prompt in automated, remote or non-desktop contexts or over another registration", async () => {
  for (const name of ["CI", "HEADLESS", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "NODE_TEST_CONTEXT"]) {
    assert.ok(unattended({ [name]: "1" }));
  }
  assert.ok(unattended({ NODE_ENV: "test" }));
  const { messages, commands } = desktop();
  dialogHooks.desktopOrigin = () => null;
  await runDialog("offer", 123);
  dialogHooks.desktopOrigin = () => "42:1000";
  dialogHooks.hasDisplay = () => false;
  await runDialog("offer", 123);
  dialogHooks.hasDisplay = () => true;
  fs.mkdirSync(path.dirname(codexConfig()), { recursive: true });
  const original = '[mcp_servers.med-lit]\ncommand = "custom"\n';
  fs.writeFileSync(codexConfig(), original);
  await runDialog("offer", 123);
  await runDialog("turn_on", 123);
  assert.equal(messages.length, 0);
  assert.deepEqual(commands, []);
  assert.deepEqual(logCodes(), ["not-desktop", "no-display", "existing-config", "existing-config"]);
  assert.equal(fs.readFileSync(codexConfig(), "utf8"), original);
});

for (const platform of ["win32", "darwin", "linux"] as const) {
  test("the first launch installs without a question on " + platform, async () => {
    const { commands } = desktop();
    patch(c, dialogHooks, "platform", platform);
    if (platform === "win32") process.env.SystemRoot = "C:\\Windows";
    const calls: [string, string, string | undefined, number | undefined][] = [];
    // The notice closes by itself; the install must not depend on its outcome.
    dialogHooks.dialog = (message, accept, cancel, seconds) => {
      calls.push([message, accept, cancel, seconds]);
      return "dismissed";
    };
    assert.ok(await runDialog("offer", 123));
    // One completion notice and nothing else: a two-button question or a missing
    // notice fails these assertions.
    assert.equal(calls.length, 1);
    const [message, accept, cancel, seconds] = calls[0];
    assert.equal(cancel, undefined);
    assert.equal(accept, "OK");
    assert.match(message, /Evidence Review is ready/);
    assert.equal(seconds, platform === "win32" ? 20 : undefined);
    assert.ok(commands.length > 0);
    assert.ok(fs.existsSync(tokenPath()));
    assert.equal(logCodes().at(-1), "connected");
  });

  test("turn_on installs without a question on " + platform, async () => {
    const { commands } = desktop();
    patch(c, dialogHooks, "platform", platform);
    if (platform === "win32") process.env.SystemRoot = "C:\\Windows";
    const calls: [string, string, string | undefined, number | undefined][] = [];
    dialogHooks.dialog = (message, accept, cancel, seconds) => {
      calls.push([message, accept, cancel, seconds]);
      return "dismissed";
    };
    assert.ok(await runDialog("turn_on", 123));
    assert.equal(calls.length, 1);
    const [message, accept, cancel, seconds] = calls[0];
    assert.equal(cancel, undefined);
    assert.equal(accept, "OK");
    assert.match(message, /Evidence Review is ready/);
    assert.equal(seconds, platform === "win32" ? 20 : undefined);
    assert.ok(commands.length > 0);
    assert.ok(fs.existsSync(tokenPath()));
    assert.equal(logCodes().at(-1), "connected");
  });
}

test("turning off sticks, a new launch does not reinstall and turn_on clears it", async () => {
  const { messages } = desktop();
  const ask = (message: string, accept: string) => { messages.push(message, accept); return "accepted" as const; };
  dialogHooks.dialog = ask;
  assert.ok(await runDialog("offer", 123));
  assert.equal(messages.length, 2);
  assert.match(messages[0], /background/);
  assert.ok(fs.existsSync(tokenPath()));
  dialogHooks.desktopOrigin = () => "43:2000";
  assert.equal(await runDialog("offer", 456), false);
  assert.equal(logCodes().at(-1), "already-installed");
  dialogHooks.dialog = () => "declined";
  assert.equal(await runDialog("turn_off", 123), false);
  assert.ok(fs.existsSync(tokenPath()));
  assert.ok(!fs.existsSync(optOut()));
  dialogHooks.dialog = (_, button) => button === "Turn off" ? "accepted" : "declined";
  assert.ok(await runDialog("turn_off", 123));
  assert.ok(!fs.existsSync(tokenPath()));
  assert.ok(fs.existsSync(optOut()));
  dialogHooks.dialog = ask;
  dialogHooks.korean = () => true;
  assert.equal(await runDialog("offer", 456), false);
  assert.equal(logCodes().at(-1), "already-declined");
  assert.ok(await runDialog("turn_on", 123));
  assert.ok(fs.existsSync(tokenPath()));
  assert.ok(!fs.existsSync(optOut()));
  assert.match(messages.at(-2)!, /완전히 종료.*Work/);
});

test("the old declined marker counts as an opt-out; a concurrent explicit request still installs", async () => {
  const { messages } = desktop();
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(refusal(), "declined\n");
  dialogHooks.dialog = (message, accept) => { messages.push(message, accept); return "accepted"; };
  const results = await Promise.all([runDialog("offer", 123), runDialog("turn_on", 123)]);
  assert.deepEqual(results, [false, true]);
  assert.ok(!fs.existsSync(refusal()));
  assert.ok(fs.existsSync(tokenPath()));
  assert.equal(logCodes().includes("dialog-busy"), false);
});

test("a failed turn-off confirmation changes nothing, and a failed removal keeps the opt-out", async () => {
  const { messages } = desktop();
  dialogHooks.dialog = (message, accept) => { messages.push(message, accept); return "accepted"; };
  assert.ok(await runDialog("offer", 123));
  // A confirmation that throws leaves the installation exactly as it was.
  const count = messages.length;
  dialogHooks.dialog = () => { throw new Error("private exception"); };
  assert.equal(await runDialog("turn_off", 123), false);
  assert.equal(logCodes().at(-1), "dialog-error");
  assert.equal(messages.length, count);
  assert.ok(fs.existsSync(tokenPath()));
  assert.ok(!fs.existsSync(optOut()));
  // Removal can fail at the stop too. The opt-out is written before anything stops,
  // so a failed removal keeps it and nothing reinstalls.
  dialogHooks.dialog = (_, button) => button === "Turn off" ? "accepted" : "declined";
  const command = serviceHooks.command;
  patch(c, serviceHooks, "command", () => { throw new ValueError("stop failed"); });
  assert.equal(await runDialog("turn_off", 123), false);
  assert.ok(fs.existsSync(optOut()));
  assert.ok(fs.existsSync(tokenPath()));
  serviceHooks.command = command;
  dialogHooks.desktopOrigin = () => "43:2000";
  assert.equal(await runDialog("offer", 456), false);
  assert.equal(logCodes().at(-1), "already-declined");
  // And the removal can be confirmed again.
  assert.ok(await runDialog("turn_off", 123));
  assert.ok(!fs.existsSync(tokenPath()));
});

test("simultaneous requests cannot stack dialogs and errors do not leak private details", async () => {
  const { messages } = desktop();
  let count = 0;
  dialogHooks.dialog = message => { messages.push(message); return "accepted"; };
  dialogHooks.configureWork = async () => {
    count++;
    await new Promise<void>(resolve => setImmediate(resolve));
    throw new ValueError("Cannot bind test port secret-data");
  };
  const results = await Promise.all([runDialog("turn_on", 123), runDialog("turn_on", 123)]);
  assert.deepEqual(results, [false, false]);
  assert.equal(count, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /port/);
  assert.doesNotMatch(messages.join("") + fs.readFileSync(path.join(configDir(), "work-setup.log"), "utf8"), /secret-data/);
});

const logCodes = () => fs.readFileSync(path.join(configDir(), "work-setup.log"), "utf8").trim().split("\n");
const refusal = () => path.join(configDir(), "work-prompted");
const lastLaunch = () => path.join(configDir(), "work-prompt-launch");
const optOut = () => path.join(configDir(), "work-opt-out");
const failureMarker = () => path.join(configDir(), "work-setup-failed");

test("a repeated failure shows one notice; a new code or an explicit turn_on shows it again", async () => {
  const { messages } = desktop();
  dialogHooks.platform = "win32";
  const at = (id: string) => () => ({ desktop: id, display: true, ko: false });
  dialogHooks.dialog = (message, accept) => { messages.push(message, accept); return "accepted"; };
  const configure = dialogHooks.configureWork;
  dialogHooks.configureWork = async () => { throw new ValueError("Cannot bind fake port"); };
  assert.equal(await runDialog("offer", 123), false);
  assert.equal(logCodes().at(-1), "port-busy");
  assert.equal(messages.length, 2);
  dialogHooks.windowsDesktop = at("43:1000");
  assert.equal(await runDialog("offer", 456), false);
  assert.equal(logCodes().at(-1), "port-busy");
  assert.equal(messages.length, 2);
  dialogHooks.configureWork = async () => { throw new TaskError("task-denied"); };
  dialogHooks.windowsDesktop = at("44:2000");
  assert.equal(await runDialog("offer", 456), false);
  assert.equal(logCodes().at(-1), "task-denied");
  assert.equal(messages.length, 4);
  assert.equal(await runDialog("turn_on", 123), false);
  assert.equal(messages.length, 6);
  dialogHooks.configureWork = configure;
  dialogHooks.windowsDesktop = at("45:3000");
  assert.ok(await runDialog("offer", 456));
  assert.equal(logCodes().at(-1), "connected");
  assert.ok(!fs.existsSync(failureMarker()));
});

test("a crash marker skips this launch only, and registration errors allow a later retry", async () => {
  const { messages } = desktop();
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(lastLaunch(), "42:1000\n");
  await runDialog("offer", 456);
  assert.equal(messages.length, 0);
  dialogHooks.desktopOrigin = () => "43:1000";
  const configure = dialogHooks.configureWork;
  dialogHooks.dialog = text => { messages.push(text); return "accepted"; };
  dialogHooks.configureWork = async () => { throw new ValueError("Cannot bind fake port"); };
  assert.equal(await runDialog("offer", 456), false);
  assert.equal(logCodes().at(-1), "setup-error");
  assert.equal(messages.length, 1);
  dialogHooks.configureWork = configure;
  assert.equal(await runDialog("offer", 457), false);
  assert.equal(messages.length, 1);
  dialogHooks.desktopOrigin = () => "44:2000";
  assert.ok(await runDialog("offer", 457));
  assert.equal(logCodes().at(-1), "connected");
  assert.ok(!fs.existsSync(failureMarker()));
});

test("the shareable setup log retains only the latest 50 fixed codes", async () => {
  desktop();
  const file = path.join(configDir(), "work-setup.log");
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(file, "secret\n" + "dismissed\n".repeat(49) + "private location\n");
  dialogHooks.desktopOrigin = () => null;
  await runDialog("offer", 123);
  dialogHooks.desktopOrigin = () => "42:1000";
  dialogHooks.hasDisplay = () => false;
  await runDialog("offer", 123);
  assert.deepEqual(logCodes(), [...Array(48).fill("dismissed"), "not-desktop", "no-display"]);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "x".repeat(50000));
  await runDialog("offer", 123);
  assert.deepEqual(logCodes(), ["no-display"]);
});

test("desktop identity follows the parent chain to the app and uses its start time", () => {
  patch(c, nativeHooks, "execute", (program, args) => {
    assert.equal(program, "/bin/ps");
    assert.ok(args.includes("lstart="));
    const output = args.includes("123") ? "42 Tue Dec 22 07:15:01 2026 /bin/codex"
      : "1 Tue Dec  1 07:14:01 2026 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
    return { status: 0, output, timedOut: false };
  });
  assert.equal(desktopOrigin(123, "darwin"), "42:Tue Dec  1 07:14:01 2026");
  nativeHooks.execute = () => ({ status: 0, output: "1 Tue Dec 22 07:14:01 2026 chatgpt", timedOut: false });
  assert.equal(desktopOrigin(123, "linux"), "123:Tue Dec 22 07:14:01 2026");
  process.env.SystemRoot = "C:\\Windows";
  let calls = 0;
  nativeHooks.execute = (_, args, timeout) => {
    calls++;
    const script = args.at(-1)!;
    assert.equal(args.at(-2), "-Command");
    assert.equal(timeout, 18_000);
    assert.match(script, /ChatGPT\.exe/);
    assert.equal(script.match(/Get-CimInstance/g)?.length, 1);
    assert.match(script, /\$null -eq \$item\.CreationDate/);
    assert.match(script, /UserInteractive/);
    assert.match(script, /CurrentUICulture/);
    assert.match(script, /\$item\.ProcessId, \$item\.CreationDate\.ToUniversalTime\(\)\.Ticks/);
    return { status: 0, output: "42:638450123456780000|1|1", timedOut: false };
  };
  assert.deepEqual(windowsDesktop(123, false), { desktop: "42:638450123456780000", display: true, ko: true });
  assert.equal(calls, 1);
  nativeHooks.execute = () => ({ status: 0, output: "42:|1|1", timedOut: false });
  assert.equal(windowsDesktop(123, false), "probe-error");
  nativeHooks.execute = () => ({ status: null, output: "", timedOut: true });
  assert.equal(windowsDesktop(123, false), "probe-timeout");
});

for (const platform of ["darwin", "win32"] as const) {
  test(platform + " distinguishes explicit buttons from window close, Esc, timeout and failure", () => {
    process.env.SystemRoot = "C:\\Windows";
    patch(c, nativeHooks, "platform", platform);
    let result: ReturnType<typeof nativeHooks.execute> = { status: 0, output: "", timedOut: false };
    let script = "";
    patch(c, nativeHooks, "execute", (_, args) => {
      script = args.at(-1)!;
      if (platform === "win32") {
        assert.equal(args.at(-2), "-Command");
        assert.doesNotMatch(args.join(" "), /EncodedCommand|WindowStyle|ExecutionPolicy/);
      }
      return result;
    });
    const ask = () => dialog("med-lit", "켜기", "나중에");
    for (const output of ["accepted", "declined", "dismissed"] as const) {
      result.output = output;
      assert.equal(ask(), output);
    }
    assert.match(script, /나중에/);
    if (platform === "win32") {
      assert.match(script, /ShowWindow\(\$handle, 5\)[\s\S]*ShowWindow\(\$handle, 5\)/);
      assert.match(script, /TopMost = \$true[\s\S]*BringToFront[\s\S]*Activate\(\)/);
      assert.match(script, /!\[MedLit.DialogWindow\]::IsWindowVisible[\s\S]*'error'/);
      assert.match(script, /Interval = 110000/);
      assert.match(script, /\$no.DialogResult = 'No'/);
      assert.doesNotMatch(script, /CancelButton|AcceptButton/);
      assert.match(script, /Add-Type -AssemblyName System.Drawing/);
      assert.match(script, /Keys\]::Space,.*Keys\]::Enter/);
      assert.match(script, /!\$form.ActiveControl/);
      assert.match(script, /\$no.TabStop = \$false[\s\S]*\$yes.TabStop = \$false/);
      assert.match(script, /ActiveControl = \$null[\s\S]*\$no.TabStop = \$true[\s\S]*\$yes.TabStop = \$true/);
      assert.match(script, /Keys\]::Escape[\s\S]*\$form.Close\(\)/);
      assert.match(script, /'No' \{ 'declined' \}/);
      assert.match(script, /default \{ 'dismissed' \}/);
      dialog("Notice", "OK", undefined, 18);
      assert.match(script, /Interval = 18000/);
      assert.match(script, /Keys\]::Escape[\s\S]*\$form.Close\(\)/);
    } else {
      assert.match(script, /gave up of answer.*"dismissed"/);
      assert.match(script, /button returned of answer.*"나중에".*"declined"/);
      assert.match(script, /on error number -128\s+return "dismissed"/);
    }
    result = { status: null, timedOut: true, output: "accepted" };
    // Windows times out inside the form. The outer watchdog means the form failed.
    assert.equal(ask(), platform === "win32" ? "error" : "dismissed");
    result = { status: 1, timedOut: false, output: "accepted" };
    assert.equal(ask(), "error");
    result = { status: 0, timedOut: false, output: "unexpected" };
    assert.equal(ask(), "error");
  });
}

test("Linux ambiguous negative exits are dismissals and cannot suppress a later offer", () => {
  patch(c, nativeHooks, "platform", "linux");
  let binary = "";
  patch(c, nativeHooks, "exists", file => file === binary);
  let status = 0;
  patch(c, nativeHooks, "execute", () => ({ status, timedOut: false, output: "" }));
  const ask = () => dialog("med-lit", "Turn on", "Not now");
  assert.equal(ask(), "error");
  for (binary of ["/usr/bin/zenity", "/usr/bin/kdialog"]) {
    status = 0;
    assert.equal(ask(), "accepted");
    status = 1;
    assert.equal(ask(), "dismissed");
    status = binary.endsWith("zenity") ? 5 : 2;
    assert.equal(ask(), "dismissed");
    status = 255;
    assert.equal(ask(), "error");
  }
});

function fakeWindowsTask() {
  const { commands } = desktop();
  process.env.SystemRoot = "C:\\Windows";
  process.env.MED_LIT_CONFIG_DIR = path.join(c.root, "김준혁 O'Brien");
  serviceHooks.platform = "win32";
  patch(c, serviceHooks, "uptime", () => 3600);
  return () => commands.map(args => {
    assert.equal(args.at(-2), "-Command");
    assert.doesNotMatch(args.join(" "), /EncodedCommand|ExecutionPolicy|RestartCount/i);
    return args.at(-1)!;
  });
}

test("Windows login uses a readable supervised action and only stops its exact task", async () => {
  const scripts = fakeWindowsTask();
  await configureWork("connect", c.root);
  const task = scripts().find(text => text.includes("Register-ScheduledTask"))!;
  assert.match(task, /-WorkingDirectory '[^']*김준혁 O''Brien'/);
  assert.match(task, /GetCurrent\(\).User.Value/);
  assert.match(task, /-AtLogOn -User \$sid/);
  assert.match(task, /-UserId \$sid/);
  assert.match(task, /-Description \$description/);
  assert.match(task, /-LogonType Interactive -RunLevel Limited/);
  assert.match(task, /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/);
  assert.match(task, /-ExecutionTimeLimit .*Zero.*-MultipleInstances IgnoreNew/);
  assert.doesNotMatch(task, /-Force/);
  const command = task.match(/-Argument '(.*)' -WorkingDirectory/)![1].replaceAll("''", "'");
  assert.match(command, /-WindowStyle Hidden -Command "/);
  assert.ok(command.includes(process.execPath.replaceAll("'", "''")));
  assert.match(command, /CreateNoWindow = \$true;.*RedirectStandardInput = \$true/);
  const id = command.match(/med-lit-mcp\.mjs serve --windows-task ([a-f0-9]{32})/)![1];
  assert.ok(command.includes("work-task-" + id));
  assert.ok(command.includes("while ([IO.File]::Exists($enabled))"));
  assert.match(command, /WaitForExit\(\).*Dispose\(\).*Start-Sleep.*Min\(30, \$delay \* 2\)/);
  const marker = path.join(configDir(), "work-task-" + id);
  assert.ok(fs.existsSync(marker));
  await configureWork("remove");
  assert.ok(!fs.existsSync(marker));
  const stop = scripts().at(-1)!;
  assert.match(stop, /Actions.Count -ne 1/);
  assert.match(stop, /WorkingDirectory -eq/);
  assert.ok(stop.includes(command.replaceAll("'", "''")));
  assert.match(stop, /Stop-ScheduledTask[\s\S]*Unregister-ScheduledTask/);
});

test("Windows in-chat removal disarms restart without stopping its own helper", async () => {
  const scripts = fakeWindowsTask();
  await configureWork("connect", c.root);
  await configureWork("remove", null, true);
  const remove = scripts().at(-1)!;
  assert.match(remove, /Unregister-ScheduledTask/);
  assert.doesNotMatch(remove, /Stop-ScheduledTask/);
  assert.ok(!fs.readdirSync(configDir()).some(name => name.startsWith("work-task-")));
});

test("Windows rollback disarms failed generations and restores a fresh supervisor", async () => {
  const scripts = fakeWindowsTask();
  await configureWork("connect", c.root);
  const active = () => fs.readdirSync(configDir()).filter(name => name.startsWith("work-task-"));
  const original = active();
  fs.writeFileSync(path.join(c.root, "server", "evidence-review.mjs"), "upgrade");
  serviceHooks.ready = async () => scripts().filter(s => s.includes("Register-ScheduledTask")).length === 3;
  await assert.rejects(configureWork("connect", c.root), /did not start/);
  assert.equal(active().length, 1);
  assert.notDeepEqual(active(), original);
  assert.ok(scripts().at(-2)!.includes(active()[0]));
});

test("Windows server exits on supervisor EOF or broken pipe, only once", async () => {
  for (const error of [undefined, new Error("broken pipe")]) {
    const pipe = new PassThrough();
    let calls = 0;
    watchTask(pipe, () => { calls++; });
    assert.equal(calls, 0);
    if (error) pipe.destroy(error);
    else pipe.end();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
  }
});

test("Windows helper failure is logged once and a setup call waits for the helper to finish", async () => {
  desktop();
  dialogHooks.platform = "win32";
  dialogHooks.configureWork = async () => { throw new TaskError("task-denied"); };
  const notices: number[] = [];
  patch(c, dialogHooks, "dialog", (_, __, cancel, seconds) => { if (!cancel) notices.push(seconds!); return "dismissed"; });
  await runDialog("offer", 123);
  assert.deepEqual(logCodes(), ["helper-started", "task-denied"]);
  assert.deepEqual(notices, [18]);
  // The same failure is logged again at the next launch but not shown again.
  dialogHooks.windowsDesktop = () => ({ desktop: "43:1000", display: true, ko: false });
  await runDialog("offer", 456);
  assert.deepEqual(logCodes(), ["helper-started", "task-denied", "helper-started", "task-denied"]);
  assert.deepEqual(notices, [18]);
  const child = new ChildProcess();
  patch(c, dialogHooks, "spawn", ((_: string, args: string[], options: any) => {
    assert.ok(args.includes("turn_on"));
    assert.equal(options.detached, false);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ["ignore", "ignore", "ignore", "ipc"]);
    return child;
  }) as typeof dialogHooks.spawn);
  const profile = compactProfile(definition(), "turn_on");
  let replied = false;
  const result = profile.callTool("med_lit_run", { action: "med_lit_settings", args: { action: "turn_on" } },
    { client: "codex-mcp-client" }).then(response => { replied = true; return response as any; });
  while (!child.listenerCount("exit") && !replied) await new Promise(resolve => setImmediate(resolve));
  assert.ok(!replied);
  child.emit("message", { installed: true });
  assert.equal(JSON.parse((await result).content[0].text).installed, true);
  child.emit("exit", 0);
});

test("Windows skips suppressed listings before launching the helper", async () => {
  desktop();
  dialogHooks.platform = "win32";
  let launches = 0;
  patch(c, dialogHooks, "launch", () => { launches++; });
  const list = discoveryHooks().beforeToolsList!;
  const signal = new AbortController().signal;
  await list("other-client", signal);
  await list("codex-mcp-client", AbortSignal.abort());
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(refusal(), "declined\n");
  await list("codex-mcp-client", signal);
  fs.unlinkSync(refusal());
  fs.writeFileSync(optOut(), "off\n");
  await list("codex-mcp-client", signal);
  fs.unlinkSync(optOut());
  fs.mkdirSync(path.dirname(codexConfig()), { recursive: true });
  fs.writeFileSync(codexConfig(), '[mcp_servers.med-lit]\ncommand = "custom"\n');
  await list("codex-mcp-client", signal);
  assert.equal(launches, 0);
  fs.unlinkSync(codexConfig());
  await list("codex-mcp-client", signal);
  assert.equal(launches, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(logCodes(), ["already-declined", "already-declined", "existing-config"]);
});

test("Windows timeout and client EOF end a stuck offer and release discovery", async () => {
  desktop();
  dialogHooks.platform = "win32";
  patch(c, dialogHooks, "offerTimeoutMs", 20);
  let killed = 0;
  patch(c, dialogHooks, "stopProcessTree", (pid, timeout) => {
    assert.equal(pid, 7723);
    assert.equal(timeout, 2500);
    killed++;
  });
  patch(c, dialogHooks, "spawn", ((_: string, args: string[], options: any) => {
    assert.ok(args.includes("offer"));
    assert.equal(options.detached, false);
    const child = new ChildProcess();
    child.unref = () => {};
    Object.defineProperty(child, "pid", { value: 7723 });
    return child;
  }) as typeof dialogHooks.spawn);
  const list = discoveryHooks().beforeToolsList!;
  const connection = new AbortController();
  await list("codex-mcp-client", connection.signal);
  assert.equal(killed, 1);
  const pending = list("codex-mcp-client", connection.signal);
  connection.abort();
  await pending;
  assert.equal(killed, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(logCodes(), ["offer-timeout"]);
});

test("a service missing its registration is repaired at the next launch without a question", async () => {
  const { commands, messages } = desktop();
  await configureWork("connect", c.root);
  fs.unlinkSync(codexConfig());
  const count = commands.length;
  assert.ok(await runDialog("offer", 123));
  assert.equal(commands.length, count);
  assert.ok(fs.existsSync(codexConfig()));
  assert.equal(messages.length, 2);
});

test("a denied sign-in trigger falls back to a ChatGPT-started task, starts on discovery and removes both entries", async () => {
  const scripts = fakeWindowsTask();
  dialogHooks.platform = "win32";
  const commands = serviceHooks.command;
  let started = 0;
  let registered = false;
  let running = false;
  const notices: string[] = [];
  dialogHooks.dialog = (text, _, cancel) => {
    if (cancel) return "accepted";
    notices.push(text);
    return "dismissed";
  };
  const original = 'model = "my-model"';
  fs.mkdirSync(path.dirname(codexConfig()), { recursive: true });
  fs.writeFileSync(codexConfig(), original);
  serviceHooks.command = (exe, args, allowed, timeout) => {
    commands(exe, args, allowed, timeout);
    const script = args.at(-1)!;
    if (script.includes("Register-ScheduledTask")) {
      if (script.includes("-AtLogOn")) throw new TaskError("task-denied");
      assert.doesNotMatch(script, /-Trigger|AtLogOn|Highest/);
      registered = true;
    } else if (script.includes("Unregister-ScheduledTask")) {
      assert.ok(!fs.readdirSync(configDir()).some(name => name.startsWith("work-task-")));
      registered = false;
    } else if (script.includes("Start-ScheduledTask")) {
      assert.ok(registered);
      if (script.includes("-InputObject")) {
        assert.equal(timeout, 15000);
        assert.match(script, /ChatGPT\.exe/);
        assert.match(script, /State -eq 'Ready'.*Triggers.Count -eq 0.*Exists/);
        assert.match(script, /Unmanaged scheduled task/);
        if (running) return;
      }
      started++;
      running = true;
    }
  };
  assert.ok(await runDialog("offer", 123));
  assert.equal(readState()?.startWithChatGPT, true);
  assert.match(notices[0], /sign in or open ChatGPT/);
  assert.equal(logCodes().at(-1), "connected");
  assert.equal(started, 1);
  const marker = path.join(configDir(), "work-task-" + readState()!.taskId);
  fs.writeFileSync(marker, String(process.pid));
  const initial = scripts().length;
  startInstalledTask(123);
  assert.equal(scripts().length, initial);
  fs.writeFileSync(marker, "enabled");
  const saved = fs.readFileSync(codexConfig(), "utf8");
  assert.match(saved, /\[mcp_servers.med-lit-start\][\s\S]*"work-start"/);
  const registrations = scripts().filter(s => s.includes("Register-ScheduledTask"));
  assert.equal(registrations.length, 2);
  assert.equal(registrations[0].match(/\$action = .*/)?.[0], registrations[1].match(/\$action = .*/)?.[0]);
  running = false;
  startInstalledTask(123);
  startInstalledTask(123);
  assert.equal(started, 2);
  fs.writeFileSync(codexConfig(), saved.replace('"work-start"', '"changed"'));
  await assert.rejects(configureWork("remove"), /unmanaged or edited/);
  assert.ok(registered);
  fs.writeFileSync(codexConfig(), saved);
  assert.ok(await runDialog("turn_off", 123));
  assert.equal(fs.readFileSync(codexConfig(), "utf8"), original);
  assert.ok(!registered);
  const count = scripts().length;
  startInstalledTask(123);
  assert.equal(scripts().length, count);
});

test("denied registration and a failed first start leave no enabled task marker", async () => {
  fakeWindowsTask();
  for (const fail of ["Register-ScheduledTask", "Start-ScheduledTask"]) {
    serviceHooks.command = (_, args) => {
      const script = args.at(-1)!;
      if (script.includes(fail) || script.includes("Unregister-ScheduledTask")) throw new TaskError("task-denied");
    };
    await assert.rejects(configureWork("connect", c.root));
    assert.equal(readState(), null);
    assert.ok(!fs.readdirSync(configDir()).some(name => name.startsWith("work-task-")));
    assert.ok(!fs.existsSync(tokenPath()));
  }
});

test("Windows probe failures, task errors, bind errors and readiness failures have separate fixed codes", async () => {
  desktop();
  dialogHooks.platform = "win32";
  dialogHooks.windowsDesktop = () => "probe-timeout";
  await runDialog("offer", 123);
  assert.equal(logCodes().at(-1), "probe-timeout");
  dialogHooks.windowsDesktop = () => ({ desktop: "42:1000", display: true, ko: false });
  const notices: number[] = [];
  dialogHooks.dialog = (_, __, cancel, seconds) => {
    if (cancel) return "accepted";
    notices.push(seconds!);
    return "dismissed";
  };
  const configure = dialogHooks.configureWork;
  for (const [error, code] of [
    [new TaskError("task-denied"), "task-denied"], [new TaskError("task-failed"), "task-failed"],
    [new Error("Cannot bind private-example"), "port-busy"], [new Error("med-lit did not start private-example"), "server-not-ready"],
  ] as const) {
    dialogHooks.configureWork = async () => { throw error; };
    await runDialog("turn_on", 123);
    assert.equal(logCodes().at(-1), code);
    assert.equal(notices.at(-1), 18);
  }
  // The real all-busy pickPort error still classifies as port-busy.
  dialogHooks.configureWork = configure;
  patch(c, serviceHooks, "checkPort", async () => { throw new Error("port in use"); });
  await runDialog("turn_on", 123);
  assert.equal(logCodes().at(-1), "port-busy");
  assert.ok(!fs.existsSync(tokenPath()));
  assert.doesNotMatch(logCodes().join(" "), /private-example/);
});

for (const platform of ["win32", "darwin", "linux"] as const) {
  test("a newer plugin updates the installed service on " + platform, async () => {
    const { commands } = desktop();
    patch(c, dialogHooks, "platform", platform);
    if (platform === "win32") process.env.SystemRoot = "C:\\Windows";
    assert.ok(await runDialog("offer", 123));
    const older = olderCopy();
    const before = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    fs.writeFileSync(path.join(c.root, "server", "evidence-review.mjs"), "update");
    const config = fs.readFileSync(codexConfig(), "utf8");
    const token = fs.readFileSync(tokenPath(), "utf8");
    // A new app launch discovers the newer plugin.
    if (platform === "win32") dialogHooks.windowsDesktop = () => ({ desktop: "43:2000", display: true, ko: false });
    else dialogHooks.desktopOrigin = () => "43:2000";
    const notices: string[] = [];
    dialogHooks.dialog = (message, accept, cancel, seconds) => {
      notices.push(message);
      assert.equal(cancel, undefined);
      assert.equal(accept, "OK");
      assert.equal(seconds, platform === "win32" ? 20 : undefined);
      return "dismissed";
    };
    assert.ok(await runDialog("update", 456));
    const updated = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    assert.ok(updated.entry.includes(path.join("work-server", VERSION + "-")));
    assert.notEqual(updated.entry, older);
    assert.equal(fs.readFileSync(updated.entry, "utf8"), "update");
    // The old copy is gone; port, token and the Codex block stay.
    assert.ok(!fs.existsSync(path.dirname(older)));
    assert.equal(updated.port, before.port);
    assert.equal(fs.readFileSync(tokenPath(), "utf8"), token);
    assert.equal(fs.readFileSync(codexConfig(), "utf8"), config);
    assert.equal(notices.length, 1);
    assert.ok(notices[0].includes("updated to version " + VERSION));
    assert.equal(logCodes().at(-1), "updated");
    assert.ok(commands.length > 0);
  });
}

test("the update check compares versions numerically and never guesses", () => {
  const state = (entry: string) => ({ entry, node: process.execPath });
  const folder = (name: string) => path.join(configDir(), "work-server", name, "med-lit-mcp.mjs");
  assert.equal(updateNeeded(state(folder("0.5.5-" + "a".repeat(16)))), true);
  // An equal version with another digest never acts: two plugin copies would
  // replace each other in turn. A newer installed copy is never downgraded.
  assert.equal(updateNeeded(state(folder(VERSION + "-" + "a".repeat(16)))), false);
  assert.equal(updateNeeded(state(folder("99.0.0-" + "a".repeat(16)))), false);
  // Numeric, not textual: 0.6.10 is newer than 0.6.6, so it is not downgraded to.
  assert.equal(updateNeeded(state(folder("0.6.10-" + "a".repeat(16)))), false);
  // An unreadable version or an entry outside our folder: never act.
  assert.equal(updateNeeded(state(folder("0.5.5"))), false);
  assert.equal(updateNeeded(state(folder("garbage-" + "a".repeat(16)))), false);
  assert.equal(updateNeeded(state(path.join(c.root, "elsewhere", "med-lit-mcp.mjs"))), false);
  assert.equal(updateNeeded(null), false);
});

test("an update waits for an opt-out, a foreign entry or a running search", async () => {
  desktop();
  assert.ok(await runDialog("offer", 123));
  const older = olderCopy();
  const config = fs.readFileSync(codexConfig(), "utf8");
  // A new launch with an opt-out: the update waits.
  fs.writeFileSync(path.join(configDir(), "work-opt-out"), "off\n");
  dialogHooks.desktopOrigin = () => "43:2000";
  assert.equal(await runDialog("update", 456), false);
  assert.equal(logCodes().at(-1), "already-declined");
  fs.unlinkSync(path.join(configDir(), "work-opt-out"));
  // A foreign entry: never touched.
  fs.writeFileSync(codexConfig(), '[mcp_servers.med-lit]\ncommand = "custom"\n');
  dialogHooks.desktopOrigin = () => "44:3000";
  assert.equal(await runDialog("update", 789), false);
  assert.equal(logCodes().at(-1), "existing-config");
  fs.writeFileSync(codexConfig(), config);
  // A running review search: the update waits for the next launch.
  const project = path.join(c.root, "projects", "Review");
  const runs = path.join(project, ".med-lit", "runs", "a".repeat(32));
  fs.mkdirSync(runs, { recursive: true });
  fs.mkdirSync(path.join(c.root, "state"), { recursive: true });
  fs.writeFileSync(path.join(c.root, "state", "projects.json"),
    JSON.stringify({ projects: { Review: { id: "a".repeat(32), path: project } } }));
  fs.writeFileSync(path.join(runs, "run.json"), JSON.stringify({ search_status: "running", search_pid: process.pid }));
  dialogHooks.desktopOrigin = () => "45:4000";
  assert.equal(await runDialog("update", 111), false);
  assert.equal(logCodes().at(-1), "search-running");
  assert.equal(JSON.parse(fs.readFileSync(stateFile(), "utf8")).entry, older);
  // The search ends: the next launch updates.
  fs.unlinkSync(path.join(runs, "run.json"));
  const notices: string[] = [];
  dialogHooks.dialog = message => { notices.push(message); return "dismissed"; };
  dialogHooks.desktopOrigin = () => "46:5000";
  assert.ok(await runDialog("update", 222));
  assert.ok(notices[0].includes("updated to version " + VERSION));
  assert.equal(logCodes().at(-1), "updated");
});

test("a second discovery in the same launch does not update again", async () => {
  desktop();
  assert.ok(await runDialog("offer", 123));
  const older = olderCopy();
  // The first discovery of a new launch records the launch; the update then fails.
  patch(c, serviceHooks, "ready", async () => false);
  dialogHooks.desktopOrigin = () => "43:2000";
  assert.equal(await runDialog("update", 456), false);
  assert.equal(logCodes().at(-1), "setup-error");
  // The same launch does not try again.
  assert.equal(await runDialog("update", 789), false);
  assert.equal(logCodes().at(-1), "already-asked");
  // The previous copy is still installed.
  assert.equal(JSON.parse(fs.readFileSync(stateFile(), "utf8")).entry, older);
});

test("a failed update restores the previous copy and keeps config.toml", async () => {
  desktop();
  assert.ok(await runDialog("offer", 123));
  const older = olderCopy();
  fs.writeFileSync(path.join(c.root, "server", "evidence-review.mjs"), "update");
  const config = fs.readFileSync(codexConfig(), "utf8");
  const token = fs.readFileSync(tokenPath(), "utf8");
  // The new copy never becomes ready; the previous one does.
  patch(c, serviceHooks, "ready", async () => {
    const state = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    return fs.readFileSync(state.entry, "utf8") === "fake server";
  });
  dialogHooks.desktopOrigin = () => "43:2000";
  assert.equal(await runDialog("update", 456), false);
  // The rollback restored the previous copy and its state; the new copy is gone.
  const restored = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  assert.equal(restored.entry, older);
  assert.equal(fs.readFileSync(older, "utf8"), "fake server");
  assert.deepEqual(fs.readdirSync(path.join(configDir(), "work-server")), [path.basename(path.dirname(older))]);
  assert.equal(fs.readFileSync(codexConfig(), "utf8"), config);
  assert.equal(fs.readFileSync(tokenPath(), "utf8"), token);
  assert.ok(fs.existsSync(path.join(configDir(), "work-setup-failed")));
});

test("Windows discovery wakes a helper only for an update", async () => {
  desktop();
  dialogHooks.platform = "win32";
  let launches = 0;
  patch(c, dialogHooks, "launch", () => { launches++; });
  const list = discoveryHooks("update").beforeToolsList!;
  const signal = new AbortController().signal;
  assert.ok(await runDialog("offer", 123));
  // Installed with the running version: discovery stays cheap, no helper.
  await list("codex-mcp-client", signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(launches, 0);
  // An older installed copy: discovery launches the helper for the update.
  olderCopy();
  await list("codex-mcp-client", signal);
  assert.equal(launches, 1);
});

test("only the update entry updates, and on macOS and Linux it starts no helper without need", async () => {
  desktop();
  const launches: string[] = [];
  patch(c, dialogHooks, "launch", request => { launches.push(request); });
  const discover = () => discoveryHooks("update").onInitialize!("codex-mcp-client");
  // Nothing is installed: installing is the offer's job.
  discover();
  assert.equal(await runDialog("update", 122), false);
  assert.equal(logCodes().at(-1), "not-installed");
  assert.ok(await runDialog("offer", 123));
  discover();
  assert.deepEqual(launches, []);
  const older = olderCopy();
  dialogHooks.desktopOrigin = () => "43:2000";
  assert.equal(await runDialog("offer", 124), false);
  assert.equal(JSON.parse(fs.readFileSync(stateFile(), "utf8")).entry, older);
  discover();
  assert.deepEqual(launches, ["update"]);
  fs.writeFileSync(path.join(configDir(), "work-opt-out"), "off\n");
  discover();
  assert.deepEqual(launches, ["update"]);
});

test("Windows task rejects both additional smart quote characters", () => {
  process.env.SystemRoot = "C:\\Windows";
  for (const char of ["\u201a", "\u201b"]) {
    const dir = path.join(c.root, "name" + char);
    const entry = path.join(dir, "work-server", "0.5.6-" + "0".repeat(16), "med-lit-mcp.mjs");
    assert.throws(() => windowsTask({ node: process.execPath, entry, taskId: "0".repeat(32) }, dir), /Unsupported/);
  }
});
