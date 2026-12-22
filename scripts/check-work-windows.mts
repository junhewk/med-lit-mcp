/** Optional, interactive Windows check. Temporary task only. No med-lit settings or network. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { dialog } from "../src/native_dialog.ts";
import { processAlive } from "../src/platforms.ts";
import { quotePS, registrationScript, taskScript, TaskError, watchTask, windowsTask } from "../src/windows_task.ts";

if (process.platform !== "win32") throw new Error("Run only on Windows.");
const taskId = randomBytes(16).toString("hex");
const name = "med-lit check " + taskId;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "med-lit 확인 "));
const entry = path.join(directory, "work-server", "0.0.0-" + taskId.slice(0, 16), "med-lit-mcp.mjs");
const pidFile = path.join(directory, "ready");
const task = windowsTask({ node: process.execPath, entry, taskId }, directory);

function run(script: string) {
  const result = spawnSync(task.program, ["-NoProfile", "-NonInteractive", "-Command",
    taskScript("$task = " + quotePS(name) + "\n" + script)], { windowsHide: true, timeout: 20_000 });
  if (result.status !== 0) throw new TaskError(result.status === 5 ? "task-denied" : "task-failed");
}

let registered = false;
try {
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(task.marker, "enabled\n");
  // Exit unsuccessfully once, then wait for the same pipe signal as the real server.
  fs.writeFileSync(entry, `
import fs from "node:fs";
if (!fs.existsSync("crashed")) {
  fs.writeFileSync("crashed", "yes");
  process.exit(7);
}
setTimeout(() => process.exit(2), 60000);
(${watchTask.toString()})(process.stdin, () => process.exit(0));
fs.writeFileSync("ready", String(process.pid));
`);
  try {
    run(registrationScript(task, true, true));
    console.log("Startup mode: Windows sign-in");
  } catch (error) {
    if (!(error instanceof TaskError) || error.code !== "task-denied") throw error;
    run(registrationScript(task, false, true));
    console.log("Startup mode: ChatGPT discovery (sign-in trigger denied)");
  }
  registered = true;
  run("Start-ScheduledTask -TaskName $task");
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await delay(200);
  if (!fs.existsSync(pidFile)) throw new Error("No restart after simulated exit 7.");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 0 || !processAlive(pid)) throw new Error("Restarted child did not stay up.");
  console.log("Restart passed");
  run("Stop-ScheduledTask -TaskName $task");
  for (let i = 0; i < 50 && processAlive(pid); i++) await delay(200);
  if (processAlive(pid)) throw new Error("Child still running after Stop.");
  console.log("Stop passed");
} finally {
  fs.rmSync(task.marker, { force: true });
  try {
    if (registered) run("Unregister-ScheduledTask -TaskName $task -Confirm:$false");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
console.log("Window check", dialog("med-lit 창 확인 / Window check only. No settings will change.", "OK", "나중에"));
