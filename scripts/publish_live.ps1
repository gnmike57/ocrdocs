#Requires -Version 5.1
<#
publish_live.ps1 - safe, automatic fast-forward publisher for ocr.local.

Watches the local `main` branch (via a 1-minute Windows scheduled task named
OCRDocsLivePublisher). When local main is ahead of the on-host bare repo
gx10:/home/nick/ocrdocs-push.git, it:
  1. verifies fast-forward safety (remote main must be an ancestor of local main);
  2. runs the fast pre-push gates in a clean detached git worktree (pre-existing
     dirty worktree files are never included or touched): type-check lint,
     deployment contracts, focused Python gate tests. Target p95 <= 25 s, hard
     gate < 60 s; the GX10 host updater remains authoritative for dependency
     install, lint, production build, SQLite backup, strict health gate and
     rollback;
  3. pushes only main with fast-forward semantics (never --force, never other refs).

The host updater path unit watches the bare repo refs/heads and promotes the
commit atomically after its own lint/build/health gates and DB backup.

Options:
  -InstallTask   register the 1-minute scheduled task OCRDocsLivePublisher.
  -RemoveTask    remove that scheduled task.
  -DryRun        run remote check + clean-worktree gates, do not push.
  -Once          normal one-shot run (used by the scheduled task; default action).
  -Repo <path>   repository checkout (default: parent of this script).
  -Remote <url>  deploy remote (default: gx10:/home/nick/ocrdocs-push.git).
#>
param(
  [switch]$InstallTask,
  [switch]$RemoveTask,
  [switch]$DryRun,
  [switch]$Once,
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [string]$Remote = 'gx10:/home/nick/ocrdocs-push.git'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$TaskName = 'OCRDocsLivePublisher'
$Branch = 'main'
$StateDir = Join-Path $env:LOCALAPPDATA 'OCRDocsLivePublisher'
$LogFile = Join-Path $StateDir 'publish.log'
$StatusFile = Join-Path $StateDir 'status.json'
$LockFile = Join-Path $StateDir 'publish.lock'
$MaxLogBytes = 1048576
$script:RunWatch = $null

function Ensure-StateDir {
  if (-not (Test-Path -LiteralPath $StateDir)) {
    New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  }
}

function Write-PublishLog {
  param([string]$Level, [string]$Message)
  Ensure-StateDir
  if (Test-Path -LiteralPath $LogFile) {
    $logItem = Get-Item -LiteralPath $LogFile
    if ($logItem.Length -gt $MaxLogBytes) {
      $rotated = Join-Path $StateDir 'publish.log.1'
      if (Test-Path -LiteralPath $rotated) { Remove-Item -LiteralPath $rotated -Force }
      Move-Item -LiteralPath $LogFile -Destination $rotated -Force
    }
  }
  $line = "{0} [{1}] {2}" -f (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK'), $Level, $Message
  Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  Write-Output $line
}

function Write-Status {
  param([hashtable]$Status)
  if ($null -ne $script:RunWatch) {
    $Status.completedAt = (Get-Date).ToString('o')
    $Status.durationMs = [int]$script:RunWatch.ElapsedMilliseconds
  }
  Ensure-StateDir
  $tmp = "$StatusFile.tmp.$PID"
  ($Status | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $tmp -Encoding UTF8
  Move-Item -LiteralPath $tmp -Destination $StatusFile -Force
}

function Invoke-Git {
  param([string[]]$GitArgs)
  $oldEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & git -C $Repo @GitArgs 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $oldEap
  }
  return @{ Code = $code; Output = ($output | Out-String).Trim() }
}

function Invoke-Gate {
  param([string]$Name, [string]$Exe, [string[]]$GateArgs, [string]$WorkingDirectory)
  $oldLocation = Get-Location
  $oldEap = $ErrorActionPreference
  $gateLog = Join-Path $StateDir ("gate-{0}.log" -f $Name)
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $ErrorActionPreference = 'Continue'
    Set-Location -LiteralPath $WorkingDirectory
    & $Exe @GateArgs *> $gateLog
    $code = $LASTEXITCODE
  } catch {
    $code = 1
    try { ("gate exception: " + $_.Exception.Message) | Add-Content -LiteralPath $gateLog -Encoding UTF8 } catch { }
  } finally {
    $watch.Stop()
    $ErrorActionPreference = $oldEap
    Set-Location -LiteralPath $oldLocation
  }
  return @{ name = $Name; exitCode = $code; durationMs = [int]$watch.ElapsedMilliseconds }
}

if ($InstallTask) {
  Ensure-StateDir
  $scriptPath = (Resolve-Path -LiteralPath $PSCommandPath).Path
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File "{0}" -Once' -f $scriptPath)
  $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1)
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Write-PublishLog INFO ("registered scheduled task {0} (every 1 minute, battery-safe)" -f $TaskName)
  exit 0
}

if ($RemoveTask) {
  $remove = & schtasks.exe /Delete /TN $TaskName /F 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-PublishLog WARN ("could not remove scheduled task: " + ($remove | Out-String).Trim())
    exit 1
  }
  Write-PublishLog INFO ("removed scheduled task {0}" -f $TaskName)
  exit 0
}

Ensure-StateDir
$startedAt = (Get-Date).ToString('o')
$script:RunWatch = [System.Diagnostics.Stopwatch]::StartNew()
$status = @{
  startedAt = $startedAt
  completedAt = $null
  durationMs = $null
  checkedAt = $startedAt
  head = $null
  remoteBefore = $null
  pushed = $false
  dryRun = [bool]$DryRun
  gates = @()
  exitCode = 0
  message = ''
}

$lockStream = $null
try {
  try {
    $lockStream = [System.IO.File]::Open($LockFile, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  } catch {
    Write-Output ("{0} [INFO] publisher already running; skipping" -f (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK'))
    exit 0
  }

  if (-not (Test-Path -LiteralPath (Join-Path $Repo '.git'))) {
    throw "repository not found: $Repo"
  }
  $branchResult = Invoke-Git @('rev-parse', '--abbrev-ref', 'HEAD')
  if ($branchResult.Code -ne 0) { throw "cannot read current branch" }
  if ($branchResult.Output -ne $Branch) {
    $status.message = "not on main; skipping"
    Write-PublishLog INFO $status.message
    Write-Status $status
    exit 0
  }
  $headResult = Invoke-Git @('rev-parse', $Branch)
  if ($headResult.Code -ne 0 -or $headResult.Output -notmatch '^[0-9a-f]{40}$') { throw "cannot resolve main" }
  $head = $headResult.Output
  $status.head = $head

  $remoteResult = Invoke-Git @('ls-remote', $Remote, "refs/heads/$Branch")
  if ($remoteResult.Code -ne 0) { throw "cannot query deploy remote" }
  $remoteBefore = $null
  if ($remoteResult.Output -match '^([0-9a-f]{40})\s+refs/heads/main') { $remoteBefore = $Matches[1] }
  $status.remoteBefore = $remoteBefore

  if ($remoteBefore -eq $head) {
    $status.message = "already current at $head"
    Write-PublishLog INFO $status.message
    Write-Status $status
    exit 0
  }

  if ($remoteBefore) {
    $ancestor = Invoke-Git @('merge-base', '--is-ancestor', $remoteBefore, $head)
    if ($ancestor.Code -ne 0) {
      throw "remote main is not an ancestor of local main; refusing non-fast-forward publish"
    }
  }

  $nodeModules = Join-Path $Repo 'node_modules'
  if (-not (Test-Path -LiteralPath $nodeModules)) { throw "node_modules missing in checkout" }

  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("ocrdocs-publish-" + [Guid]::NewGuid().ToString('N'))
  $worktreeAdded = $false
  $gates = @()
  try {
    $add = Invoke-Git @('worktree', 'add', '--detach', $tmp, $head)
    if ($add.Code -ne 0) { throw "could not create clean worktree" }
    $worktreeAdded = $true
    New-Item -ItemType Junction -Path (Join-Path $tmp 'node_modules') -Target $nodeModules | Out-Null

    $gates += Invoke-Gate 'lint' 'npm' @('--prefix', $tmp, 'run', 'lint') $tmp
    $gates += Invoke-Gate 'test_deployment' 'npm' @('--prefix', $tmp, 'run', 'test:deployment') $tmp
    $pytestBase = Join-Path $tmp '.pytest-basetemp'
    $gates += Invoke-Gate 'python_tests' 'python' @('-m', 'pytest', 'tests/python/test_critical_field_rules.py', 'tests/python/test_ocrdocs_health_gate.py', 'tests/python/test_au_field_extractor_isolation.py', 'tests/python/test_ocrdocs_restore_drill.py', 'tests/python/test_gx10_inventory.py', '-q', '--basetemp', $pytestBase) $tmp
  } finally {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      if ($worktreeAdded) {
        & git -C $Repo worktree remove --force $tmp *> $null
      }
      if (Test-Path -LiteralPath $tmp) {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
      }
      & git -C $Repo worktree prune *> $null
    } finally {
      $ErrorActionPreference = $oldEap
    }
  }
  $status.gates = $gates
  $failed = @($gates | Where-Object { $_.exitCode -ne 0 })
  if ($failed.Count -gt 0) {
    $names = ($failed | ForEach-Object { $_.name }) -join ', '
    throw "local release gates failed: $names"
  }

  if ($DryRun) {
    $status.message = "gates passed; dry-run would push $head"
    Write-PublishLog INFO $status.message
    Write-Status $status
    exit 0
  }

  $push = Invoke-Git @('push', $Remote, "${head}:refs/heads/$Branch")
  if ($push.Code -ne 0) { throw "git push failed" }
  $status.pushed = $true
  $status.message = "pushed fast-forward main $head"
  Write-PublishLog INFO $status.message
  Write-Status $status
  exit 0
} catch {
  $msg = $_.Exception.Message
  $status.message = $msg
  $status.exitCode = 1
  Write-PublishLog ERROR $msg
  try { Write-Status $status } catch { }
  exit 1
} finally {
  if ($lockStream) {
    $lockStream.Dispose()
  }
}

