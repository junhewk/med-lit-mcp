/** Local file protection and process operations on Unix and Windows (platforms.py). */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { PermissionError_ } from "./compat/py.ts";

/**
 * Give only the current user access. On Windows Python set a protected DACL with one
 * FILE_ALL_ACCESS entry for the user's SID (inherited by children for a folder); icacls does the
 * same: drop inherited entries, remove all others, grant the user full control.
 */
export function protect(target: string, options: { directory?: boolean } = {}): void {
  if (process.platform !== "win32") {
    fs.chmodSync(target, options.directory ? 0o700 : 0o600);
    return;
  }
  const user = windowsUser();
  const grant = options.directory ? `${user}:(OI)(CI)F` : `${user}:F`;
  const result = spawnSync("icacls.exe", [target, "/inheritance:r", "/grant:r", grant], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (result.status !== 0) throw new PermissionError_("Could not restrict local settings to the current Windows user.");
  // Remove every entry other than the user's own (icacls /inheritance:r keeps explicit ones).
  const listed = spawnSync("icacls.exe", [target], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (listed.status !== 0) throw new PermissionError_("Could not restrict local settings to the current Windows user.");
  const others = new Set<string>();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const text = line.replace(target, "").trim();
    const m = /^(.+?):\(/.exec(text);
    if (m && m[1].toLowerCase() !== user.toLowerCase()) others.add(m[1]);
  }
  for (const other of others) {
    const removed = spawnSync("icacls.exe", [target, "/remove:g", other], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    if (removed.status !== 0) throw new PermissionError_("Could not restrict local settings to the current Windows user.");
  }
}

/** DOMAIN\user of the current process, as icacls names accounts. */
function windowsUser(): string {
  const domain = process.env.USERDOMAIN;
  const name = process.env.USERNAME || os.userInfo().username;
  return domain ? `${domain}\\${name}` : name;
}

/** Whether a process with this pid exists (a process we may not signal still exists). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Stop a process and its children: its process group on Unix, taskkill /T on Windows. */
export function stopProcessTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 30_000 });
    return;
  }
  process.kill(-pid, "SIGTERM");
}
