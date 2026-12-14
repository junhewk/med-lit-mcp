/** Local file protection and process operations on Unix and Windows (platforms.py). */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PermissionError_ } from "./compat/py.ts";

// Replace only the DACL. The SDDL grants full file access to the process token's user SID and
// protects the ACL from inheritance. OICI makes a directory's rule inherit to its children.
const PRIVATE_ACL = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$item = Get-Item -LiteralPath $env:MED_LIT_ACL_TARGET -Force
$access = [Security.AccessControl.AccessControlSections]::Access
$acl = $item.GetAccessControl($access)
$acl.SetSecurityDescriptorSddlForm(('D:P(A;{0};FA;;;{1})' -f $env:MED_LIT_ACL_INHERITANCE, $sid), $access)
$item.SetAccessControl($acl)
`;

/** Give only the current user access, with a protected DACL on Windows. */
export function protect(target: string, options: { directory?: boolean } = {}): void {
  if (process.platform !== "win32") {
    fs.chmodSync(target, options.directory ? 0o700 : 0o600);
    return;
  }
  const failure = "Could not restrict local settings to the current Windows user.";
  // A drive-qualified path avoids resolving the helper against the working directory or PATH.
  const systemRoot = [process.env.SystemRoot, process.env.windir].find(root => root && /^[a-z]:[\\/]/i.test(root));
  if (!systemRoot) throw new PermissionError_(failure);
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PRIVATE_ACL], {
    env: {
      ...process.env,
      MED_LIT_ACL_TARGET: target,
      MED_LIT_ACL_INHERITANCE: options.directory ? "OICI" : "",
    },
    stdio: "ignore",
    windowsHide: true,
    timeout: 30_000,
  });
  if (result.status !== 0) throw new PermissionError_(failure);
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
