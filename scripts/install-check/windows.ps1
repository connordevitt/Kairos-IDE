# KAI-240: parses scripts/install.ps1 and tests its logic with stand-in programs.
# Run with PowerShell 7 on any system: pwsh scripts/install-check/windows.ps1
# This is not a Windows run. winget, MSVC, WebView2 and logon tasks are not tested here. On Windows, run it with
# Windows PowerShell 5.1 as well (powershell -File ...): only there does a program's stderr become an error.
$ErrorActionPreference = 'Stop'
$path = Join-Path (Split-Path -Parent $PSScriptRoot) 'install.ps1'
$failures = 0
function Check([string]$Name, [bool]$Ok) {
    if ($Ok) { Write-Host "ok: $Name" } else { Write-Host "NOT OK: $Name"; $script:failures += 1 }
}

$errors = $null
[void][Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errors)
Check 'install.ps1 parses' ($errors.Count -eq 0)
$errors | ForEach-Object { Write-Host "  $($_.Extent.StartLineNumber): $($_.Message)" }

$env:LOCALAPPDATA = Join-Path ([IO.Path]::GetTempPath()) "kairos-ps1-$PID"
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
. $path
Check 'dot-sourcing runs nothing' (-not (Test-Path $LogDir))
Check 'the Node folder carries the pin' ((Get-NodeFolder) -eq "node-v$((Get-DependencyList).pins.node)-win-x64")
Check 'every Windows processor has a Node checksum' ([bool](Get-DependencyList).nodeSha256.'win-x64.zip' -and [bool](Get-DependencyList).nodeSha256.'win-arm64.zip')

$shell = (Get-Process -Id $PID).Path
Check 'a program''s exit code comes back alone' ((Invoke-Program $shell @('-NoProfile', '-Command', 'Write-Output out; [Console]::Error.WriteLine("err"); exit 5')) -eq 5)
Check 'a command that fails to start is a failure' ((& { $Yes = $true; Invoke-Agreed 'Testing:' 'no-such-program-here' }) -ne 0)
if ($env:OS -eq 'Windows_NT') { Check 'native stderr does not fail a successful agreed command' ((& { $Yes = $true; Invoke-Agreed 'Testing:' 'cmd.exe /d /c "echo native-stderr 1>&2"' }) -eq 0) }

# The same on any system: 5.1 hands stderr to the script as an error record, which Write-Error makes everywhere.
Check 'an error record does not fail an agreed command that worked' ((& { $Yes = $true; Invoke-Agreed 'Testing:' 'Write-Error "info: progress"; $global:LASTEXITCODE = 0' }) -eq 0)
Check 'an agreed command''s own exit code still counts' ((& { $Yes = $true; Invoke-Agreed 'Testing:' "& '$shell' -NoProfile -Command 'exit 7'" }) -eq 7)
Check 'errors stop the script again afterwards' ($ErrorActionPreference -eq 'Stop')
$blank = New-Object Management.Automation.ErrorRecord (New-Object Management.Automation.RemoteException ''), 'NativeCommandErrorMessage', 'NotSpecified', $null
Check 'an empty stderr line is logged as an empty line' ((Get-OutputLine $blank) -eq '' -and (Get-OutputLine 'text') -eq 'text')

# Stand-ins: record each program, answer from a table.
$script:calls = @(); $script:codes = @{}; $script:reads = @{}; $script:reports = @()
function Invoke-Program([string]$Program, [string[]]$Arguments = @()) {
    $line = (@($Program) + $Arguments) -join ' '
    $script:calls += $line
    foreach ($key in $script:codes.Keys) { if ($line -like $key) { return $script:codes[$key] } }
    return 0
}
function Read-Program([string]$Program, [string[]]$Arguments = @()) {
    $line = (@($Program) + $Arguments) -join ' '
    foreach ($key in $script:reads.Keys) { if ($line -like $key) { return $script:reads[$key] } }
    return @()
}
function Send-Report([string]$Step, [int]$Code, [string]$LogFile) { $script:reports += "$Step $Code $(Test-Path $LogFile)" }
function Install-Node { $script:calls += 'install-node' }
function Reset { $script:calls = @(); $script:codes = @{}; $script:reports = @(); $script:Only = ''; $script:From = ''; $script:SkipApp = $false; $script:Yes = $true
    $script:reads = @{ 'node --version' = "v$((Get-DependencyList).pins.node)"; 'rustc -vV' = @('rustc 1.99.1', 'host: x86_64-pc-windows-msvc') } }

# The app step, in a stand-in clone.
function Install-App([string]$Setup, [string]$Dir) { $script:calls += "install-app $Setup $Dir"; return $script:appCode }
$realRepo = $Repo
Reset; $script:Only = 'app'; $script:Repo = Join-Path $env:LOCALAPPDATA 'clone'
New-Item -ItemType Directory -Force (Join-Path $Repo 'apps/desktop/release/local') | Out-Null
Check 'without an app package the exit code is 3, never 0' ((Invoke-Install) -eq 3)
New-Item -ItemType Directory -Force (Join-Path $Repo 'apps/desktop/scripts') | Out-Null
New-Item -ItemType File -Force (Join-Path $Repo 'apps/desktop/scripts/package-windows.mjs') | Out-Null
'{"setup":"C:\\out\\Kairos_0.0.0_x64-setup.exe"}' | Set-Content (Join-Path $Repo 'apps/desktop/release/local/build-record.json')
$script:appCode = 0
Check 'the app is packaged, then installed for this user' (((Invoke-Install) -eq 0) -and ($script:calls -join '|') -like "node *package-windows.mjs --version 0.0.0 --out *|install-app C:\out\Kairos_0.0.0_x64-setup.exe $(Join-Path (Join-Path $env:LOCALAPPDATA 'Programs') 'Kairos')")
$script:calls = @(); $script:appCode = 2
Check 'a failed installer fails the step' ((Invoke-Install) -eq 2)
$script:calls = @(); $script:codes['node *package-windows.mjs*'] = 1
Check 'nothing is installed after a failed package' (((Invoke-Install) -eq 1) -and -not ($script:calls -like 'install-app*'))
$script:Repo = $realRepo

Reset; $script:SkipApp = $true
Check 'all steps succeed' ((Invoke-Install) -eq 0)
Check 'the steps run in order' (($script:calls -join '|') -match 'doctor.*pnpm install --frozen-lockfile\|pnpm run build\|cargo build .*x86_64-pc-windows-msvc.*\|node scripts/install-cli.mjs --from-checkout')
Check 'a present Node is kept' ($script:calls -notcontains 'install-node')

Reset; $script:reads['node --version'] = 'v20.0.0'; $script:Only = 'dependencies'
[void](Invoke-Install)
Check 'another Node gets the pinned one beside it' ($script:calls -contains 'install-node')

Reset; $script:codes['pnpm install*'] = 7
Check 'a failed step returns its exit code' ((Invoke-Install) -eq 7)
Check 'a failed step is reported once, with its log' (($script:reports -join '|') -eq 'packages 7 True')
Check 'nothing runs after a failed step' (-not ($script:calls -like 'pnpm run build'))

Reset; $script:From = 'services'; $script:SkipApp = $true
Check '-From with -SkipApp runs services only' (((Invoke-Install) -eq 0) -and ($script:calls -join '|') -eq 'node scripts/install-cli.mjs --from-checkout')

Reset; $script:Only = 'dependencies'; $script:reads['node scripts/doctor.mjs --commands'] = @('$global:ran = "yes"')
Check 'a missing tool is installed after agreement' (((Invoke-Install) -eq 0) -and $global:ran -eq 'yes')
$global:ran = ''; $script:Yes = $false
function Confirm-Step([string]$Question) { return $false }
Check 'without agreement nothing is run and the step fails' (((Invoke-Install) -ne 0) -and $global:ran -eq '')

Reset; $script:Only = 'dependencies'; $script:codes['node scripts/doctor.mjs'] = 1
Check 'still-missing tools fail the step' ((Invoke-Install) -eq 1)

Write-Host $(if ($failures) { "$failures check(s) failed" } else { 'install.ps1 logic: all checks passed (with stand-ins, not a real install)' })
exit $failures
