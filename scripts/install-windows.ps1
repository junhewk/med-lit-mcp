<#
.SYNOPSIS
Install or update Evidence Review (evidence-review) on Windows.

.DESCRIPTION
Saves your contact email, reviews folder and optional database keys (`evidence-review setup`) and
registers the server with the MCP clients on this computer (Hermes, Claude Code, Codex, pi). Use
the same command to install and update. ChatGPT and Codex use a pinned local service that starts
at login. Other clients use the release this script names from npm.

Needs Node.js 22.13 or later with npx (https://nodejs.org/). Written for Windows PowerShell 5.1 and
PowerShell 7.

.PARAMETER Client
Register with these clients: hermes, claude-code, codex or pi. Default: every one found.

.PARAMETER ChatGPT
Open the private browser form, then register and test the ChatGPT desktop connection.
Saving installs the local service at login.

.PARAMETER Email
Contact email for PubMed and Unpaywall.

.PARAMETER ProjectsDir
Folder for your reviews (default ~\med-lit).

.PARAMETER Yes
Accept defaults without asking (needs -Email; keys are skipped).

.PARAMETER NoRegister
Only save the settings and keys.

.PARAMETER Terminal
Enter settings here instead of configuring privately from Hermes, Claude Code or Codex chat.

.PARAMETER Dev
Run the server from a built source checkout instead of npm (development).

.EXAMPLE
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1

.EXAMPLE
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 -ChatGPT

.EXAMPLE
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 -Client codex -Email you@example.org -Yes
#>
[CmdletBinding()]
param(
    [string[]]$Client,
    [switch]$ChatGPT,
    [string]$Email,
    [string]$ProjectsDir,
    [switch]$Yes,
    [switch]$NoRegister,
    [switch]$Terminal,
    [string]$Dev
)

$ErrorActionPreference = 'Stop'

function Invoke-Checked {
    param([string]$File, [string[]]$Arguments)
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "'$File $($Arguments -join ' ')' failed with exit code $LASTEXITCODE"
    }
}

# Windows PowerShell 5.1 turns native stderr into terminating errors under 'Stop'.
function Invoke-Captured {
    param([string]$File, [string[]]$Arguments)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $File @Arguments 2>&1 | ForEach-Object { "$_" }
        return @{ Code = $LASTEXITCODE; Output = ($output -join "`n") }
    } finally {
        $ErrorActionPreference = $previous
    }
}

if ($ChatGPT -and ($Client -or $Yes -or $NoRegister -or $Terminal)) {
    [Console]::Error.WriteLine('-ChatGPT uses the browser form; it cannot be combined with -Client, -Yes, -NoRegister or -Terminal.')
    exit 2
}

# 1. Node.js with npx, which downloads and runs Evidence Review. npx.cmd rather than npx.ps1, which an
# execution policy may block.
$node = Get-Command node -ErrorAction SilentlyContinue
$npx = Get-Command npx.cmd -ErrorAction SilentlyContinue
if (-not $npx) { $npx = Get-Command npx -ErrorAction SilentlyContinue }
$nodeOk = $false
if ($node -and ($npx -or $Dev)) {
    $found = Invoke-Captured $node.Source @('-p', 'process.versions.node')
    $parts = ("$($found.Output)".Trim() -split '\.')
    if ($found.Code -eq 0 -and $parts.Count -ge 2) {
        $major = [int]$parts[0]; $minor = [int]$parts[1]
        $nodeOk = ($major -gt 22) -or ($major -eq 22 -and $minor -ge 13)
    }
}
if (-not $nodeOk) {
    Write-Output 'Node.js 22.13 or later is not installed. Install the LTS from https://nodejs.org/, open a new PowerShell window, and rerun this script.'
    exit 1
}

# 2. The server: this release from npm, or a built source checkout.
if ($Dev) {
    if (-not (Test-Path -LiteralPath (Join-Path $Dev 'server\evidence-review.mjs'))) {
        [Console]::Error.WriteLine("-Dev must name a built evidence-review checkout (no server\evidence-review.mjs in $Dev; run pnpm build there).")
        exit 2
    }
    $Dev = (Resolve-Path -LiteralPath $Dev).Path
    $runner = $node.Source
    $runnerArgs = @((Join-Path $Dev 'server\evidence-review.mjs'))
} else {
    $runner = $npx.Source
    $runnerArgs = @('-y', 'evidence-review@0.6.1')
}

try {
    $version = Invoke-Captured $runner ($runnerArgs + @('--version'))
    if ($version.Code -ne 0) { throw "evidence-review could not start:`n$($version.Output)" }
    Write-Output "==> $(($version.Output -split "`n")[-1])"

    # 3. Settings, keys and client registration.
    $setupArgs = @('setup')
    # The last published stdio-only release rejects --local-http, even for mixed installs.
    $httpSupported = $Dev -or ($runnerArgs[-1] -notmatch '@0\.5\.6$')
    if ($httpSupported -and -not $NoRegister -and ($ChatGPT -or ($Client -contains 'codex') -or (-not $Client -and (Get-Command codex -ErrorAction SilentlyContinue)))) {
        $setupArgs += '--local-http'
    }
    if ($ChatGPT) {
        $setupArgs += @('--ui', '--client', 'chatgpt')
    } else {
        foreach ($name in $Client) { $setupArgs += @('--client', $name) }
        if ($Email) { $setupArgs += @('--email', $Email) }
        if ($ProjectsDir) { $setupArgs += @('--projects-dir', $ProjectsDir) }
        if ($Yes) { $setupArgs += '--yes' }
        if ($NoRegister) { $setupArgs += '--no-register' }
        if ($Terminal) { $setupArgs += '--terminal' }
    }
    if ($Dev) { $setupArgs += @('--dev', $Dev) }
    Write-Output '==> Setting up Evidence Review'
    Invoke-Checked $runner ($runnerArgs + $setupArgs)

    # 4. Check: the saved configuration as the server reads it.
    Write-Output '==> Checking the configuration'
    Invoke-Checked $runner ($runnerArgs + @('--check'))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}

Write-Output ''
if ($ChatGPT -and -not $httpSupported) {
    Write-Output 'Done. This release supports local Codex sessions. For ChatGPT Work, use -Dev with a built checkout.'
} elseif ($ChatGPT) {
    Write-Output 'Done. Restart ChatGPT desktop. Keep this computer connected and start a new Work chat.'
} else {
    Write-Output 'Done. Restart your MCP client, run /reload mcp in Hermes (/reload-mcp on older versions), or run /reload in pi.'
    Write-Output 'Ask your agent to set up Evidence Review.'
    Write-Output '  "Set up Evidence Review, then help me start a new review on ..."'
}
Write-Output 'To update later, run this script again.'
