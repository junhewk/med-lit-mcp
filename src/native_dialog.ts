/** Runs only in the short-lived native setup helper, never on the MCP request path. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { windowsPowerShell } from "./platforms.ts";

export type DialogOutcome = "accepted" | "declined" | "dismissed" | "error";

function execute(program: string, args: string[], timeout = 5000) {
  const result = spawnSync(program, args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout,
    // Keep the process start time stable across changes to the user's locale or time zone.
    env: program === "/bin/ps" ? { ...process.env, LC_ALL: "C", TZ: "UTC" } : process.env,
  });
  return {
    status: result.status,
    output: result.stdout?.trim() ?? "",
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  };
}

export const nativeHooks = { execute, exists: fs.existsSync, platform: process.platform };

function run(program: string, args: string[]) {
  const result = nativeHooks.execute(program, args);
  return result.status === 0 ? result.output : null;
}

function powerShellArgs(script: string) {
  return ["-NoProfile", "-NonInteractive", "-STA", "-Command", "$ErrorActionPreference = 'Stop'\n" + script];
}

export type DesktopInfo = { desktop: string | null; display: boolean; ko: boolean };
export type ProbeFailure = "probe-timeout" | "probe-error";

// Fetch only the fields and executable names needed for the launcher chain.
// Do not inspect command lines, environments, or the user's other applications.
export function windowsParentChain(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid launcher PID");
  return `
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$filter = "SessionId = $session AND (Name = 'ChatGPT.exe' OR Name = 'node.exe' OR Name LIKE 'codex%.exe' OR Name = 'ChatGPT Helper.exe')"
$byId = @{}
Get-CimInstance Win32_Process -Filter $filter -Property Name,ProcessId,ParentProcessId,CreationDate | ForEach-Object {
  $byId[[int]$_.ProcessId] = $_
}
$parent = ${pid}
$desktop = ''
for ($i = 0; $i -lt 6; $i++) {
  $item = $byId[[int]$parent]
  if (!$item) { break }
  if ($item.Name -eq 'ChatGPT.exe') {
    if ($null -eq $item.CreationDate) { throw 'Missing process start time' }
    $desktop = '{0}:{1}' -f $item.ProcessId, $item.CreationDate.ToUniversalTime().Ticks
    break
  }
  if ($item.Name -notmatch '^(codex(-cli|-(x86_64|aarch64)-pc-windows-msvc)?|node|ChatGPT Helper)[.]exe$') { break }
  $parent = $item.ParentProcessId
}`;
}

export function windowsDesktop(pid: number, removing: boolean): DesktopInfo | ProbeFailure {
  const shell = windowsPowerShell();
  if (!shell) return "probe-error";
  const script = `
${removing ? "$desktop = ''" : windowsParentChain(pid)}
$display = [Environment]::UserInteractive -and [Diagnostics.Process]::GetCurrentProcess().SessionId -gt 0
$ko = [Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName -eq 'ko'
'{0}|{1}|{2}' -f $desktop, [int]$display, [int]$ko`;
  const result = nativeHooks.execute(shell, powerShellArgs(script), 18_000);
  if (result.timedOut) return "probe-timeout";
  const match = result.output.match(/^(\d+:\d+)?\|([01])\|([01])$/);
  if (result.status !== 0 || !match) return "probe-error";
  return { desktop: match[1] || null, display: match[2] === "1", ko: match[3] === "1" };
}

export function unattended(env: NodeJS.ProcessEnv) {
  return ["CI", "CONTINUOUS_INTEGRATION", "NODE_TEST_CONTEXT", "VITEST", "JEST_WORKER_ID",
    "SSH_TTY", "SSH_CONNECTION", "SSH_CLIENT", "HEADLESS", "MED_LIT_HEADLESS"].some(key => !!env[key])
    || env.NODE_ENV === "test" || env.MED_LIT_SCOPE === "bot";
}

// The app-server and CLI both identify as codex-mcp-client. Follow only the direct
// launcher chain, never inspect arguments, other processes or their environments.
export function desktopOrigin(pid: number, platform = nativeHooks.platform): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  for (let i = 0; i < 6 && pid > 1; i++) {
    const line = run("/bin/ps", ["-ww", "-p", String(pid), "-o", "ppid=", "-o", "lstart=", "-o", "comm="]);
    const match = line?.match(/^(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/);
    if (!match) break;
    const executable = match[3].trim();
    const identity = pid + ":" + match[2];
    if (platform === "darwin" && executable.endsWith("/ChatGPT.app/Contents/MacOS/ChatGPT")) return identity;
    if (platform === "linux" && /^chatgpt$/i.test(path.basename(executable))) return identity;
    if (!/^(codex|codex-cli|node|ChatGPT Helper.*)$/.test(path.basename(executable))) break;
    pid = Number(match[1]);
  }
  return null;
}

export function hasDisplay() {
  if (process.platform === "darwin") return fs.statSync("/dev/console").uid === process.getuid!();
  return process.platform === "linux" && !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

export function korean() {
  if (process.platform === "darwin") {
    const languages = run("/usr/bin/defaults", ["read", "-g", "AppleLanguages"]);
    if (languages) return /^\(\s*"?ko\b/i.test(languages);
  }
  return /^ko\b/i.test(Intl.DateTimeFormat().resolvedOptions().locale);
}

const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";

function buttonResult(result: ReturnType<typeof execute>): DialogOutcome {
  if (result.timedOut) return nativeHooks.platform === "win32" ? "error" : "dismissed";
  if (result.status !== 0) return "error";
  switch (result.output) {
    case "accepted":
    case "declined":
    case "dismissed":
      return result.output;
    default:
      return "error";
  }
}

export function dialog(message: string, accept: string, cancel?: string, windowsSeconds = 110): DialogOutcome {
  const timeout = 120_000;
  if (nativeHooks.platform === "darwin") {
    const buttons = cancel ? [cancel, accept] : [accept];
    const script = `try
  activate
  set answer to display dialog ${JSON.stringify(message)} with title "Evidence Review" buttons {${buttons.map(s => JSON.stringify(s)).join(", ")}} default button 1 giving up after 115
  if (gave up of answer) then return "dismissed"
  if (button returned of answer) is ${JSON.stringify(accept)} then return "accepted"
  ${cancel ? `if (button returned of answer) is ${JSON.stringify(cancel)} then return "declined"` : ""}
  return "dismissed"
on error number -128
  return "dismissed"
end try`;
    return buttonResult(nativeHooks.execute("/usr/bin/osascript", ["-e", script], timeout));
  }
  if (nativeHooks.platform === "win32") {
    const shell = windowsPowerShell();
    if (!shell) return "error";
    const script = `
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace MedLit -Name DialogWindow -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ShowWindow(System.IntPtr handle, int command);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsWindowVisible(System.IntPtr handle);
'@
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'Evidence Review'
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.AutoSize = $true
$form.AutoSizeMode = 'GrowAndShrink'
$form.Padding = New-Object Windows.Forms.Padding(18)
$panel = New-Object Windows.Forms.FlowLayoutPanel
$panel.AutoSize = $true
$panel.FlowDirection = 'TopDown'
$panel.WrapContents = $false
$label = New-Object Windows.Forms.Label
$label.AutoSize = $true
$label.MaximumSize = New-Object Drawing.Size(440,0)
$label.Text = ${quote(message)}
$label.UseMnemonic = $false
$panel.Controls.Add($label)
$row = New-Object Windows.Forms.FlowLayoutPanel
$row.AutoSize = $true
${cancel ? `$no = New-Object Windows.Forms.Button
$no.AutoSize = $true
$no.TabStop = $false
$no.Text = ${quote(cancel)}
$no.DialogResult = 'No'
$row.Controls.Add($no)
` : ""}
$form.KeyPreview = $true
$form.Add_KeyDown({
  if ($_.KeyCode -in [Windows.Forms.Keys]::Space,[Windows.Forms.Keys]::Enter -and
      ($form.Tag -ne 'visible' -or !$form.ActiveControl)) {
    $_.SuppressKeyPress = $true
    return
  }
  if ($_.KeyCode -eq [Windows.Forms.Keys]::Escape) {
    $_.SuppressKeyPress = $true
    $form.Close()
  }
})
$yes = New-Object Windows.Forms.Button
$yes.AutoSize = $true
$yes.TabStop = $false
$yes.Text = ${quote(accept)}
$yes.DialogResult = 'Yes'
$row.Controls.Add($yes)
$panel.Controls.Add($row)
$form.Controls.Add($panel)
# Start on the form. Only Tab or a deliberate click can select a button.
$form.Add_Load({ $form.ActiveControl = $null })
$form.Add_Shown({ $form.ActiveControl = $null })
# The launcher hides the console. The first ShowWindow can inherit SW_HIDE.
# Check again from the modal message loop, even if Shown never fires.
$form.Tag = 'pending'
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({
  $timer.Stop()
  if ($form.Tag -eq 'visible') { $form.Close(); return }
  $handle = $form.Handle
  [void][MedLit.DialogWindow]::ShowWindow($handle, 5)
  [void][MedLit.DialogWindow]::ShowWindow($handle, 5)
  $form.BringToFront()
  $form.Activate()
  $form.ActiveControl = $null
  ${cancel ? "$no.TabStop = $true" : ""}
  $yes.TabStop = $true
  if (![MedLit.DialogWindow]::IsWindowVisible($handle)) {
    $form.Tag = 'error'
    $form.Close()
    return
  }
  $form.Tag = 'visible'
  $timer.Interval = ${windowsSeconds * 1000}
  $timer.Start()
})
$timer.Start()
$result = $form.ShowDialog()
$timer.Dispose()
if ($form.Tag -eq 'error') { 'error' }
else {
  switch ($result) {
    'Yes' { 'accepted' }
    'No' { 'declined' }
    default { 'dismissed' }
  }
}
$form.Dispose()`;
    return buttonResult(nativeHooks.execute(shell, powerShellArgs(script), windowsSeconds * 1000 + 10_000));
  }
  if (nativeHooks.exists("/usr/bin/zenity")) {
    const mode = cancel ? ["--question", "--default-cancel", "--cancel-label", cancel] : ["--info"];
    const result = nativeHooks.execute("/usr/bin/zenity", [...mode, "--title", "Evidence Review", "--no-markup", "--text", message, "--ok-label", accept], timeout);
    // The negative button and closing the window can both return 1. Timeout returns 5.
    if (result.timedOut || result.status === 1 || result.status === 5) return "dismissed";
    return result.status === 0 ? "accepted" : "error";
  }
  if (nativeHooks.exists("/usr/bin/kdialog")) {
    const mode = cancel ? ["--yesno", message, "--defaultno", "--yes-label", accept, "--no-label", cancel] : ["--msgbox", message];
    const result = nativeHooks.execute("/usr/bin/kdialog", ["--title", "Evidence Review", ...mode], timeout);
    // Two-button kdialog versions may also report No for Escape or window close.
    if (result.timedOut || result.status === 1 || result.status === 2) return "dismissed";
    return result.status === 0 ? "accepted" : "error";
  }
  return "error";
}
