# Installs Kairos from this clone on Windows 11 (KAI-240). macOS and Linux: scripts/install.sh.
#
# It runs six steps in order: dependencies, packages, build, terminal-host, services, app.
# It shows every command that changes the system or downloads a tool, and asks first. Run it
# again after a failure: finished work is reused. Works with Windows PowerShell 5.1 and later.
#
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 [-SkipApp] [-From <step>] [-Only <step>]
#       [-BinDir <dir>] [-NoReport] [-Yes]
#
# -Yes agrees to every command it shows, including installers that ask for administrator rights.
# Exit: 0 everything asked for is installed; 3 installed, but the app has no package here; anything
# else is a failed step's own code.
[CmdletBinding()]
param(
    [switch]$Yes,
    [switch]$SkipApp,
    [ValidateSet('', 'dependencies', 'packages', 'build', 'terminal-host', 'services', 'app')][string]$From = '',
    [ValidateSet('', 'dependencies', 'packages', 'build', 'terminal-host', 'services', 'app')][string]$Only = '',
    [string]$BinDir = '',
    [switch]$NoReport
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$Steps = @('dependencies', 'packages', 'build', 'terminal-host', 'services', 'app')
$SkippedCode = 75
$Repo = Split-Path -Parent $PSScriptRoot
$LocalData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME '.local' }
$Toolchain = if ($env:KAIROS_TOOLCHAIN) { $env:KAIROS_TOOLCHAIN } else { Join-Path (Join-Path $LocalData 'Kairos') 'toolchain' }
$LogDir = Join-Path (Join-Path $LocalData 'Kairos') 'install-logs'
$RunId = '{0}-{1}' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $PID

function Get-DependencyList { Get-Content -Raw -Encoding UTF8 (Join-Path $Repo 'scripts/dependencies.json') | ConvertFrom-Json }

function Get-NodeArch {
    # PROCESSOR_ARCHITEW6432 names the real processor when a 32-bit PowerShell runs this.
    $machine = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($machine -eq 'ARM64') { 'arm64' } elseif ($machine -eq 'AMD64') { 'x64' } else { throw "Kairos has no Node build pinned for $machine" }
}

function Get-NodeFolder { 'node-v{0}-win-{1}' -f (Get-DependencyList).pins.node, (Get-NodeArch) }

# This run only: the pinned tools first, then what an installer just added. Your own PATH is never edited.
function Update-SessionPath {
    $parts = @((Join-Path $Toolchain (Get-NodeFolder)), (Join-Path $Toolchain 'pnpm'), $env:PATH)
    foreach ($scope in 'Machine', 'User') { $parts += [Environment]::GetEnvironmentVariable('Path', $scope) }
    $parts += Join-Path (Join-Path $HOME '.cargo') 'bin'
    $seen = @{}
    $env:PATH = (($parts -join [IO.Path]::PathSeparator).Split([IO.Path]::PathSeparator) | Where-Object { $_ -and -not $seen[$_] } | ForEach-Object { $seen[$_] = $true; $_ }) -join [IO.Path]::PathSeparator
}

# One line of a program's output. Stderr arrives as an error record, and an empty one would print as its type's name.
function Get-OutputLine($Item) {
    if ($Item -is [Management.Automation.ErrorRecord] -and -not $Item.Exception.Message) { return '' }
    return "$Item"
}

# Runs a program and returns its exit code. Its output goes to the screen and the step's log.
# Windows PowerShell 5.1 turns a program's stderr into errors, so errors must not stop the script here.
function Invoke-Program([string]$Program, [string[]]$Arguments = @()) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $Program @Arguments 2>&1 | ForEach-Object { Get-OutputLine $_ } | Write-Log
        return $LASTEXITCODE
    } finally { $ErrorActionPreference = $previous }
}

function Read-Program([string]$Program, [string[]]$Arguments = @()) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { return @(& $Program @Arguments 2>$null | ForEach-Object { "$_" }) } catch { return @() } finally { $ErrorActionPreference = $previous }
}

$script:Log = $null
function Write-Log {
    param([Parameter(ValueFromPipeline = $true)][AllowEmptyString()][string]$Text)
    process {
        Write-Host $Text
        if ($script:Log) { Add-Content -LiteralPath $script:Log -Value $Text -Encoding UTF8 }
    }
}

function Confirm-Step([string]$Question) {
    if ($Yes) { return $true }
    if ([Console]::IsInputRedirected) { Write-Log 'Nobody is at the terminal to agree. Run it yourself, or pass -Yes.'; return $false }
    if ((Read-Host "$Question [y/N]") -match '^(y|yes)$') { return $true }
    Write-Log 'Not done: you did not agree.'
    return $false
}

# The exact command is shown, then run. Returns 0 when it worked. As in Invoke-Program, stderr alone is not a failure.
function Invoke-Agreed([string]$Reason, [string]$Command) {
    "", $Reason, "  $Command" | Write-Log
    if (-not (Confirm-Step 'Run this?')) { return 1 }
    if ($Yes) { $Command = $Command -replace 'winget install', 'winget install --accept-package-agreements --accept-source-agreements' }
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    try { Invoke-Expression $Command 2>&1 | ForEach-Object { Get-OutputLine $_ } | Write-Log } catch { Write-Log "$_"; return 1 } finally { $ErrorActionPreference = $previous }
    return $LASTEXITCODE
}

function Install-Node {
    $list = Get-DependencyList
    $arch = Get-NodeArch
    $archive = "$(Get-NodeFolder).zip"
    $file = Join-Path $Toolchain $archive
    New-Item -ItemType Directory -Force $Toolchain | Out-Null
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/v$($list.pins.node)/$archive" -OutFile $file
    $want = $list.nodeSha256."win-$arch.zip"
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $want) { throw "The Node download does not match its checksum, so it was not unpacked: $file" }
    Expand-Archive -Force -LiteralPath $file -DestinationPath $Toolchain
    # Only the archive downloaded above: never an empty path, a folder or anything outside the toolchain.
    if (-not $Toolchain -or -not $archive -or -not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Refusing to remove an unexpected path' }
    Remove-Item -LiteralPath $file
}

function Step-Dependencies {
    $pin = (Get-DependencyList).pins.node
    if ((Read-Program 'node' @('--version')) -ne "v$pin") {
        "", "Kairos needs Node $pin. It goes into $Toolchain; any Node you already have stays as it is." | Write-Log
        if (-not (Confirm-Step 'Download it from nodejs.org?')) { return 1 }
        Install-Node
        Update-SessionPath
    }
    $doctor = @('scripts/doctor.mjs')
    if ($SkipApp) { $doctor += '--skip-app' }
    if ((Invoke-Program 'node' $doctor) -eq 2) { return 1 }
    foreach ($command in (Read-Program 'node' ($doctor + '--commands'))) {
        if (-not $command) { continue }
        $code = Invoke-Agreed 'To install what is missing:' $command
        if ($code -ne 0) { return $code }
        Update-SessionPath
    }
    return Invoke-Program 'node' $doctor
}

function Step-Packages { Invoke-Program 'pnpm' @('install', '--frozen-lockfile') }

function Step-Build { Invoke-Program 'pnpm' @('run', 'build') }

# The same folder and target that install-cli.mjs uses, so the services step reuses this build.
function Step-TerminalHost {
    $line = Read-Program 'rustc' @('-vV') | Where-Object { $_ -like 'host: *' }
    if (-not $line) { Write-Log 'rustc does not run'; return 1 }
    Invoke-Program 'cargo' @('build', '--release', '--locked', '-p', 'kairos-pty', '--target', $line.Substring(6), '--target-dir', (Join-Path (Join-Path $Repo 'target') 'cli-install'))
}

function Step-Services {
    $arguments = @('scripts/install-cli.mjs', '--from-checkout')
    if ($BinDir) { $arguments += @('--bin-dir', $BinDir) }
    # This script files the one report, with the whole log.
    $previous = $env:KAIROS_FAILURE_REPORTS
    $env:KAIROS_FAILURE_REPORTS = 'off'
    try { Invoke-Program 'node' $arguments } finally { $env:KAIROS_FAILURE_REPORTS = $previous }
}

function Step-App {
    $package = Join-Path $Repo 'apps/desktop/scripts/package-windows.mjs'
    if (-not (Test-Path -LiteralPath $package)) {
        Write-Log 'SKIPPED: there is no Windows package for the desktop app yet. The command line tool and services are installed.'
        return $SkippedCode
    }
    $out = Join-Path $Repo 'apps/desktop/release/local'
    $code = Invoke-Program 'node' @($package, '--version', '0.0.0', '--out', $out)
    if ($code -ne 0) { return $code }
    $setup = (Get-Content -Raw -Encoding UTF8 (Join-Path $out 'build-record.json') | ConvertFrom-Json).setup
    $dir = Join-Path (Join-Path $LocalData 'Programs') 'Kairos'
    "", "Put the app in $dir, the Start menu and the desktop. If Kairos is open, it is closed first." | Write-Log
    $code = Install-App $setup $dir
    if ($code -eq 0) { Write-Log 'Open it from the Start menu: Kairos' }
    return $code
}

# The per-user installer, silently: no administrator, and an older Kairos there is replaced.
# Start-Process waits for it and passes /D= unquoted, as NSIS needs, even when the path has a space.
function Install-App([string]$Setup, [string]$Dir) {
    (Start-Process -FilePath $Setup -ArgumentList "/S /D=$Dir" -Wait -PassThru).ExitCode
}

function Send-Report([string]$Step, [int]$Code, [string]$LogFile) {
    $reporter = Join-Path $Repo 'scripts/report-failure.mjs'
    if ($NoReport -or -not (Test-Path -LiteralPath $reporter)) { return }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host 'The failure report needs Node, which is not installed yet. Nothing was sent.'; return }
    $arguments = @($reporter, '--stage', "install-$Step", '--exit-code', "$Code", '--log', $LogFile)
    if ($env:KAIROS_REPORT_DRY_RUN -eq '1') { $arguments += '--dry-run' }
    # Run directly, not through the log: it may ask a question on this terminal.
    $ErrorActionPreference = 'Continue'
    & node @arguments
}

function Select-Steps {
    if ($Only) { return @($Only) }
    if ($From) { return @($Steps[[array]::IndexOf($Steps, $From)..($Steps.Count - 1)]) }
    return $Steps
}

function Invoke-Install {
    New-Item -ItemType Directory -Force $LogDir | Out-Null
    $note = ''
    $incomplete = $false
    foreach ($step in (Select-Steps)) {
        if ($step -eq 'app' -and $SkipApp) { $note = 'The desktop app was skipped. To add it, run this again without -SkipApp.'; continue }
        $script:Log = Join-Path $LogDir "$RunId-$step.log"
        New-Item -ItemType File -Force $script:Log | Out-Null
        Write-Host "`n== $step"
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $name = 'Step-' + (($step -split '-' | ForEach-Object { $_.Substring(0, 1).ToUpper() + $_.Substring(1) }) -join '')
        try { $code = [int](@(& $name)[-1]) } catch { Write-Log "$_"; $code = 1 }
        if ($step -eq 'app' -and $code -eq $SkippedCode) { $note = 'The desktop app was not installed: Windows has no package yet.'; $incomplete = $true; continue }
        if ($step -eq 'services' -and $code -eq 4) {
            # Not a failure, and the text can name the user's tasks, so no report is offered.
            Write-Host "`nNot installed yet: Kairos is in use. The new build is ready, so this is quick once you are done: scripts\install.ps1 -From services"
            return 4
        }
        if ($code -ne 0) {
            Write-Host "`nFAILED: step `"$step`" (exit $code)`nLog: $script:Log`nTry again from there: scripts\install.ps1 -From $step"
            Send-Report $step $code $script:Log | Out-Host
            return $code
        }
        Write-Host ("== {0}: done in {1:n0} s" -f $step, $clock.Elapsed.TotalSeconds)
    }
    if (-not $Only) { Write-Host "`nKairos is installed. Logs: $LogDir" }
    if ($note) { Write-Host $note }
    # An unattended caller reads only this: an app that was asked for and not installed is never 0.
    if ($incomplete) { return 3 }
    return 0
}

# Dot-sourcing loads the functions without running anything (scripts/install-check/windows.ps1).
if ($MyInvocation.InvocationName -ne '.') {
    Set-Location -LiteralPath $Repo
    Update-SessionPath
    exit (Invoke-Install)
}
