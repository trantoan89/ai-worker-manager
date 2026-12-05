<#
.SYNOPSIS
  Run the AI Worker Manager daemon unattended: a Task Scheduler task starts
  `awm supervise` hidden at logon (DESIGN.md section 15.4).

.DESCRIPTION
  install    Register (or update) the task. -StartNow also starts it now.
  uninstall  Stop the daemon (awm stop), end the task and remove it.
  status     Show the task and the daemon (awm status, which also prints the log path).

  The task runs as you, only while you are logged on (desktop notifications
  need your session), with no time limit, also on battery. `awm supervise`
  restarts the daemon after a crash and writes <dataDir>\logs\awm.log
  (rotated at 10 MB, 5 old files kept). `awm stop` ends the daemon and the
  supervisor; it starts again at the next logon, or with:
  Start-ScheduledTask -TaskName "<name>".

  Use -DryRun with install to print what would be registered without
  registering anything.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 install -DryRun
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 install -StartNow
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 status
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 uninstall
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0, Mandatory = $true)]
  [ValidateSet("install", "uninstall", "status")]
  [string]$Action,

  # Config file; default: $env:AWM_CONFIG, else awm.config.json in the repo root.
  [string]$Config,

  # Task name. Use a different name per config to supervise several teams.
  [string]$TaskName = "AI Worker Manager",

  [switch]$DryRun,
  [switch]$StartNow
)

$ErrorActionPreference = "Stop"
$Repo = Split-Path -Parent $PSScriptRoot
$Cli = Join-Path $Repo "src\cli.ts"

if (-not $Config) { $Config = $env:AWM_CONFIG }
if (-not $Config) { $Config = Join-Path $Repo "awm.config.json" }
$Config = [System.IO.Path]::GetFullPath($Config)

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) { throw "node is not on PATH. Install Node 24 or later." }
$Node = $NodeCmd.Source
$NodeMajor = [int](((& $Node --version) -replace '^v', '').Split('.')[0])
if ($NodeMajor -lt 24) { throw "Node 24 or later is required (found $(& $Node --version) at $Node)." }

function Invoke-Awm([string[]]$AwmArgs) {
  $old = $env:AWM_CONFIG
  $env:AWM_CONFIG = $Config
  try { & $Node --no-warnings $Cli @AwmArgs } finally { $env:AWM_CONFIG = $old }
}

function Test-DaemonRunning {
  $s = Invoke-Awm @("status") | Out-String
  return $s -match "daemon: running"
}

function Get-AwmTask {
  return Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

switch ($Action) {
  "install" {
    if (-not (Test-Path $Config)) { throw "Config not found: $Config (copy awm.config.example.json, or pass -Config)." }
    # Fail early on a bad config, with the manager's own message.
    Invoke-Awm @("status") | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "awm status failed for $Config; fix the config first." }

    $user = "$env:USERDOMAIN\$env:USERNAME"
    # Paths are single-quoted for PowerShell; a single quote inside a path is doubled.
    $q = { param($s) "'" + ($s -replace "'", "''") + "'" }
    $command = "`$env:AWM_CONFIG = $(& $q $Config); Set-Location $(& $q $Repo); & $(& $q $Node) --no-warnings $(& $q $Cli) supervise"
    $arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"$command`""

    $taskAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arguments -WorkingDirectory $Repo
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
      -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -MultipleInstances IgnoreNew `
      -StartWhenAvailable `
      -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $description = "AI Worker Manager daemon for $Config (awm supervise). Managed by scripts\autostart.ps1."

    Write-Host "Task name : $TaskName"
    Write-Host "Runs as   : $user, only while logged on (interactive, not elevated)"
    Write-Host "Trigger   : at logon of $user"
    Write-Host "Program   : powershell.exe (hidden window)"
    Write-Host "Command   : $command"
    Write-Host "Settings  : no time limit; runs on battery; one instance; Task Scheduler retries a failed launch 3 times, 1 min apart"
    Write-Host "Log       : <dataDir>\logs\awm.log of that config"

    if ($DryRun) {
      Write-Host ""
      Write-Host "Dry run: nothing registered. Task XML that would be registered:"
      $task = New-ScheduledTask -Action $taskAction -Trigger $trigger -Principal $principal -Settings $settings -Description $description
      try {
        Write-Host ($task | Export-ScheduledTask)
      } catch {
        Write-Host "(Could not render the XML here: $($_.Exception.Message). The values above are what would be registered.)"
      }
      return
    }

    $existing = Get-AwmTask
    try {
      Register-ScheduledTask -TaskName $TaskName -Action $taskAction -Trigger $trigger -Principal $principal `
        -Settings $settings -Description $description -Force | Out-Null
    } catch {
      throw "Register-ScheduledTask failed: $($_.Exception.Message). If it says access is denied, run this script from an elevated PowerShell once."
    }
    if ($existing) { Write-Host "`nUpdated task '$TaskName'." } else { Write-Host "`nRegistered task '$TaskName'." }

    if ($StartNow) {
      if (Test-DaemonRunning) {
        Write-Host "A daemon is already running for this config; not starting the task now. Stop it (awm stop) and run: Start-ScheduledTask -TaskName '$TaskName'"
      } else {
        Start-ScheduledTask -TaskName $TaskName
        Write-Host "Started. Check with: scripts\autostart.ps1 status"
      }
    } else {
      Write-Host "It starts at your next logon. To start it now: Start-ScheduledTask -TaskName '$TaskName'"
    }
  }

  "uninstall" {
    $task = Get-AwmTask
    if (Test-DaemonRunning) {
      Write-Host "Stopping the daemon (awm stop)..."
      Invoke-Awm @("stop") | Out-Null
      $deadline = (Get-Date).AddSeconds(90)
      while ((Test-DaemonRunning) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Seconds 2 }
      if (Test-DaemonRunning) { Write-Warning "The daemon is still running after 90 s (a long turn?). It stops after its running turns finish." }
    }
    if (-not $task) {
      Write-Host "No task named '$TaskName'."
      return
    }
    if ($task.State -eq "Running") { Stop-ScheduledTask -TaskName $TaskName }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed task '$TaskName'. Logs and data are kept."
  }

  "status" {
    $task = Get-AwmTask
    if ($task) {
      $info = Get-ScheduledTaskInfo -TaskName $TaskName
      Write-Host "Task '$TaskName': $($task.State); last run $($info.LastRunTime), result 0x$('{0:X}' -f $info.LastTaskResult)"
    } else {
      Write-Host "No task named '$TaskName' (not installed)."
    }
    Write-Host ""
    Invoke-Awm @("status")
  }
}
