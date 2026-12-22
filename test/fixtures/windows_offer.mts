/** Preloaded in the test server and its helper. No native UI, login service or network. */
import fs from "node:fs";
import path from "node:path";
import { configureWork } from "../../src/local_registration.ts";
import { serviceHooks } from "../../src/local_service.ts";
import { dialogHooks } from "../../src/work_dialog.ts";

const root = process.env.OFFER_TEST_ROOT!;
const task = path.join(root, "fake-task");
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function record(step: string) {
  fs.appendFileSync(path.join(root, "events"), step + "\n");
  if (process.env.KILL_AT === step) pause(30_000);
}

dialogHooks.platform = "win32";
dialogHooks.unattended = () => false;
dialogHooks.windowsDesktop = () => {
  record("origin");
  return { desktop: "42:" + process.env.LAUNCH_TIME, display: true, ko: false };
};
dialogHooks.hasDisplay = () => true;
dialogHooks.korean = () => false;
dialogHooks.dialog = (text, button, cancel, seconds) => {
  if (cancel || seconds !== 20 || button !== "OK" || !text.includes("Evidence Review is ready")) throw Error("unexpected notice");
  record("before-notice");
  pause(100);
  record("finished");
  return "dismissed";
};
dialogHooks.configureWork = (action, _, fromService, onValidated) => {
  record("install");
  return configureWork(action, root, fromService, onValidated);
};
serviceHooks.platform = "win32";
serviceHooks.checkPort = async () => {};
serviceHooks.delay = async () => {};
serviceHooks.ready = async () => fs.existsSync(task);
serviceHooks.command = (_, args) => {
  const script = args.at(-1)!;
  if (script.includes("Register-ScheduledTask")) {
    record("before-task");
    fs.writeFileSync(task, "running");
    record("after-task");
  } else if (script.includes("Unregister-ScheduledTask")) {
    fs.rmSync(task, { force: true });
  }
};
