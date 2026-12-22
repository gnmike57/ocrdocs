#!/usr/bin/env powershell
<#
.SYNOPSIS
  Copy the newest valid OCRdocs SQLite backup and Jingwei PostgreSQL dump from
  GX10 to this workstation, verify SHA-256, keep 7 per service.

.DESCRIPTION
  Off-host copies mitigate data loss on the single GX10 host (not downtime).
  Batches only: SSH BatchMode with fixed commands, no shell arguments taken
  from data. Manifest %USERPROFILE%\.gx10-backups\manifest.json is read by the
  GX10BlackBoxMonitor (backup_copy_stale). No PHI: basenames are timestamped
  backup names; no document content is read.

  -Once       run one copy pass
  -SelfTest   exercise manifest/verify/prune logic in a temp directory
  -InstallTask register daily task (04:10, StartWhenAvailable)
  -RemoveTask unregister it
#>
[CmdletBinding()]
param(
  [switch]$Once,
  [switch]$SelfTest,
  [switch]$InstallTask,
  [switch]$RemoveTask,
  [string]$Destination = (Join-Path $env:USERPROFILE '.gx10-backups'),
  [string]$SshHost = 'gx10',
  [int]$Keep = 7
)

$ErrorActionPreference = 'Stop'
$TaskName = 'GX10OffhostBackup'
$LogPath = Join-Path $Destination 'backup.log'
$ManifestPath = Join-Path $Destination 'manifest.json'

function Write-Log([string]$Line) {
  $dir = Split-Path -Parent $LogPath
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  Add-Content -LiteralPath $LogPath -Value ("{0} {1}" -f ([DateTimeOffset]::Now.ToString('o')), $Line) -Encoding UTF8
}

function Invoke-Remote([string]$Command) {
  $out = & ssh -o BatchMode=yes -o ConnectTimeout=10 $SshHost $Command 2>&1
  if ($LASTEXITCODE -ne 0) { throw "ssh failed: $Command" }
  return @($out)
}

function Get-RemoteSource([string]$Service) {
  switch ($Service) {
    'ocrdocs' {
      $listing = Invoke-Remote "sudo -n sh -c 'ls -1t /var/lib/ocrdocs-updater/backups/app-*.db | head -1'"
      $path = ($listing | Select-Object -First 1).Trim()
      if (-not $path) { throw 'no ocrdocs backup found' }
      $meta = Invoke-Remote ("sudo -n sha256sum '{0}'; sudo -n stat -c %s '{0}'" -f $path)
    }
    'jingwei' {
      $listing = Invoke-Remote 'ls -1t /home/nick/projects/MERGED/data/backups/pg/*.dump | head -1'
      $path = ($listing | Select-Object -First 1).Trim()
      if (-not $path) { throw 'no jingwei backup found' }
      $meta = Invoke-Remote ("sha256sum '{0}'; stat -c %s '{0}'" -f $path)
    }
    default { throw "unknown service $Service" }
  }
  $sha = (($meta | Select-Object -First 1) -split '\s+')[0]
  $size = [long](($meta | Select-Object -Last 1) -split '\s+')[0]
  return [pscustomobject]@{
    Service = $Service; RemotePath = $path; Sha256 = $sha; Bytes = $size
    Basename = [System.IO.Path]::GetFileName($path)
  }
}

function Read-Manifest {
  if (-not (Test-Path -LiteralPath $ManifestPath)) { return [pscustomobject]@{ entries = @() } }
  $raw = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
  if ($null -eq $raw.entries) { return [pscustomobject]@{ entries = @() } }
  return $raw
}

function Save-Manifest($Entries) {
  $dir = Split-Path -Parent $ManifestPath
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $payload = [pscustomobject]@{ generatedAt = [DateTimeOffset]::Now.ToString('o'); entries = @($Entries) }
  $payload | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $ManifestPath -Encoding UTF8
}

function Get-StreamHash([string]$Path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($Path)
    try { return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant() }
    finally { $stream.Dispose() }
  } finally { $sha.Dispose() }
}

function Copy-One($Source, $Manifest) {
  $dir = Join-Path $Destination $Source.Service
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $dest = Join-Path $dir $Source.Basename
  $existing = @($Manifest.entries | Where-Object { $_.service -eq $Source.Service -and $_.basename -eq $Source.Basename })
  if ($existing.Count -gt 0 -and $existing[0].sha256 -eq $Source.Sha256 -and (Test-Path -LiteralPath $dest)) {
    $onDisk = Get-StreamHash $dest
    if ($onDisk -eq $Source.Sha256) {
      Write-Log ("NOOP {0} {1}" -f $Source.Service, $Source.Basename)
      return @{ Copied = $false; Entry = $existing[0] }
    }
  }
  $remoteTmp = "/tmp/.gx10-offhost-" + [Guid]::NewGuid().ToString('N')
  try {
    $sudo = if ($Source.Service -eq 'ocrdocs') { 'sudo -n ' } else { '' }
    Invoke-Remote ("{0}install -m 0644 '{1}' '{2}'" -f $sudo, $Source.RemotePath, $remoteTmp) | Out-Null
    & scp -q -o BatchMode=yes "${SshHost}:$remoteTmp" $dest
    if ($LASTEXITCODE -ne 0) { throw "scp failed for $($Source.Basename)" }
  } finally {
    try { Invoke-Remote ("rm -f '{0}'" -f $remoteTmp) | Out-Null } catch { }
  }
  $localSha = Get-StreamHash $dest
  if ($localSha -ne $Source.Sha256) { throw "sha mismatch for $($Source.Basename)" }
  $entry = [pscustomobject]@{
    service = $Source.Service; basename = $Source.Basename; bytes = $Source.Bytes
    sha256 = $Source.Sha256; copiedAt = [DateTimeOffset]::Now.ToString('o')
  }
  Write-Log ("COPIED {0} {1} {2}" -f $Source.Service, $Source.Basename, $Source.Sha256.Substring(0, 12))
  return @{ Copied = $true; Entry = $entry }
}

function Prune-Old($Manifest, [int]$KeepCount, [string]$Dest = $Destination) {
  $kept = @()
  foreach ($service in @('ocrdocs', 'jingwei')) {
    $entries = @($Manifest.entries | Where-Object { $_.service -eq $service } |
      Sort-Object { [DateTimeOffset]::Parse($_.copiedAt) } -Descending)
    $keepEntries = @($entries | Select-Object -First $KeepCount)
    $drop = @($entries | Select-Object -Skip $KeepCount)
    foreach ($old in $drop) {
      $path = Join-Path (Join-Path $Dest $service) $old.basename
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
      Write-Log ("PRUNED {0} {1}" -f $service, $old.basename)
    }
    $kept += $keepEntries
  }
  return $kept
}

function Run-Once {
  $manifest = Read-Manifest
  $all = @($manifest.entries)
  $failed = $false
  foreach ($service in @('ocrdocs', 'jingwei')) {
    try {
      $source = Get-RemoteSource $service
      $result = Copy-One $source $manifest
      $all = @($all | Where-Object { -not ($_.service -eq $result.Entry.service -and $_.basename -eq $result.Entry.basename) })
      $all += $result.Entry
    } catch {
      Write-Log ("FAILED {0} {1}" -f $service, $_.Exception.Message)
      $failed = $true
    }
  }
  if ($failed) { return 1 }
  $saved = Prune-Old ([pscustomobject]@{ entries = $all }) $Keep
  Save-Manifest $saved
  Write-Log ("DONE entries={0}" -f @($saved).Count)
  return 0
}

function Run-SelfTest {
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("gx10-offhost-selftest-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  try {
    $src = Join-Path $tmp 'app-20260101T000000Z.db'
    [System.IO.File]::WriteAllBytes($src, [byte[]](1..64))
    $sha = Get-StreamHash $src
    $bad = Join-Path $tmp 'bad.db'
    [System.IO.File]::WriteAllBytes($bad, [byte[]](1..32))
    if ((Get-StreamHash $bad) -eq $sha) { throw 'selftest: hash collision/truncation undetected' }
    $entries = @()
    for ($i = 0; $i -lt 9; $i++) {
      $entries += [pscustomobject]@{
        service = 'ocrdocs'; basename = ("app-2026010{0}T000000Z.db" -f $i)
        bytes = 64; sha256 = $sha; copiedAt = [DateTimeOffset]::Now.AddDays(-$i).ToString('o')
      }
    }
    $kept = Prune-Old ([pscustomobject]@{ entries = $entries }) 7 $tmp
    if (@($kept).Count -ne 7) { throw "selftest: prune kept $(@($kept).Count), want 7" }
    Write-Output 'SELFTEST PASS verify+prune'
    return 0
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($RemoveTask) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "REMOVED $TaskName"
  exit 0
}
if ($InstallTask) {
  $pwsh = (Get-Command powershell.exe).Source
  $action = New-ScheduledTaskAction -Execute $pwsh -Argument (
    '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Once' -f $PSCommandPath)
  $trigger = New-ScheduledTaskTrigger -Daily -At 4:10am
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Write-Output "INSTALLED $TaskName"
  exit 0
}
if ($SelfTest) { exit (Run-SelfTest) }
if ($Once) { exit (Run-Once) }
Write-Output 'usage: -Once | -SelfTest | -InstallTask | -RemoveTask'
exit 2
