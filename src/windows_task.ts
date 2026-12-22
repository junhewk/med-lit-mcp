import path from "node:path";
import { ValueError } from "./compat/py.ts";
import { windowsPowerShell } from "./platforms.ts";

export function quotePS(value: string) {
  return "'" + value.replaceAll("'", "''") + "'";
}

// Task Scheduler expands environment variables in its action fields. Keep the
// settings path out of the command and pass it as the working directory.
export function windowsTask(state: { node: string; entry: string; taskId?: string }, directory: string) {
  const program = windowsPowerShell();
  if (!program) throw new ValueError("Cannot locate Windows PowerShell. Check SystemRoot.");
  if (!state.taskId || !/^[a-f0-9]{32}$/.test(state.taskId)) {
    throw new ValueError("Unknown Windows task. Check the existing med-lit Work task before retrying.");
  }
  const relative = path.relative(directory, state.entry).replaceAll("/", "\\");
  if (!/^work-server\\[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{16}\\med-lit-mcp\.mjs$/.test(relative)
    || /[%“”‘’\u201a\u201b"\r\n]|\$\(/.test(directory + state.node)) {
    throw new ValueError("Unsupported Windows service path.");
  }
  const marker = "work-task-" + state.taskId;
  // A single readable action works with the default Windows client script policy.
  // Retain the only writer of the child's stdin pipe until WaitForExit returns.
  const command = [
    "$ErrorActionPreference = 'Stop';",
    "$info = New-Object System.Diagnostics.ProcessStartInfo;",
    "$info.FileName = " + quotePS(state.node) + ";",
    "$info.Arguments = '" + relative + " serve --windows-task " + state.taskId + "';",
    "$info.UseShellExecute = $false;",
    "$info.CreateNoWindow = $true;",
    "$info.RedirectStandardInput = $true;",
    "$enabled = [IO.Path]::Combine([Environment]::CurrentDirectory, '" + marker + "');",
    "$delay = 1;",
    "while ([IO.File]::Exists($enabled)) {",
    "  $started = [DateTime]::UtcNow;",
    "  try {",
    "    $server = [Diagnostics.Process]::Start($info);",
    "    try { $server.WaitForExit() } finally { $server.Dispose() }",
    "  } catch [System.ComponentModel.Win32Exception] { };",
    "  if (!([IO.File]::Exists($enabled))) { break };",
    "  if (([DateTime]::UtcNow - $started).TotalSeconds -ge 60) { $delay = 1 };",
    "  Start-Sleep -Seconds $delay;",
    "  $delay = [Math]::Min(30, $delay * 2)",
    "}",
  ].join(" ");
  const args = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + command + '"';
  return { program, args, directory, marker: path.join(directory, marker) };
}

type Task = ReturnType<typeof windowsTask>;

export class TaskError extends ValueError {
  constructor(readonly code: "task-denied" | "task-failed") {
    super(code === "task-denied" ? "Windows denied the med-lit task request." : "Could not manage the med-lit Windows task.");
  }
}

// Map access denied and privilege not held without logging localized Windows errors.
export function taskScript(script: string) {
  return `$ErrorActionPreference = 'Stop'
try {
${script}
} catch {
  if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.Exception -is [UnauthorizedAccessException] -or
      $_.Exception.HResult -in -2147024891,-2147023582 -or $_.FullyQualifiedErrorId -match '0x80070005|0x80070522') { exit 5 }
  exit 1
}`;
}

export function registrationScript(task: Task, logon: boolean, check = false) {
  const description = check ? "Temporary med-lit sign-in, restart and stop check"
    : "Run the med-lit local Node.js server for ChatGPT Work " + (logon ? "at sign-in" : "when ChatGPT starts")
      + ". Restart it after a crash. Remove through med-lit.";
  return `
if (Get-ScheduledTask -TaskName $task -TaskPath '\\' -ErrorAction SilentlyContinue) { throw 'Task already exists' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$action = New-ScheduledTaskAction -Execute ${quotePS(task.program)} -Argument ${quotePS(task.args)} -WorkingDirectory ${quotePS(task.directory)}
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ${check ? "(New-TimeSpan -Minutes 2)" : "([TimeSpan]::Zero)"} -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$description = ${quotePS(description)}
${logon ? "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $sid" : ""}
Register-ScheduledTask -TaskName $task -Description $description -Action $action ${logon ? "-Trigger $trigger " : ""}-Principal $principal -Settings $settings`;
}

export function ownedTaskScript(task: Task) {
  return `
$job = Get-ScheduledTask -TaskName $task -TaskPath '\\' -ErrorAction SilentlyContinue
if ($job) {
  $action = $job.Actions[0]
  $managed = $action.Execute -eq ${quotePS(task.program)} -and $action.Arguments -ceq ${quotePS(task.args)} -and $action.WorkingDirectory -eq ${quotePS(task.directory)}
  if ($job.Actions.Count -ne 1 -or -not $managed) { throw 'Unmanaged scheduled task' }
}`;
}

// Only the Windows task supplies a private stdin pipe. Losing its writer means
// the supervisor exited, even if Windows did not terminate the whole process tree.
export function watchTask(input: NodeJS.ReadableStream, exit: () => void) {
  const detach = () => {
    input.off("end", stop).off("close", stop).off("error", stop);
  };
  const stop = () => {
    detach();
    exit();
  };
  input.once("end", stop).once("close", stop).once("error", stop).resume();
  return detach;
}
