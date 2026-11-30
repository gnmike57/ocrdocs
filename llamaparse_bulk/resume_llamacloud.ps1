<#
resume_llamacloud.ps1 - drive the ENTIRE bulk run through agentic_plus, in page order, no caps,
and keep going across PC shutdowns.

How it survives a shutdown:
  - llamaparse_bulk.py appends one JSON line per finished file and flushes immediately, so progress is
    durable on disk. A hard power-off only loses the few files that were in flight (they re-upload on resume).
  - This script loops: send every pending file (--max-files 0), then re-check how many are still pending;
    if the machine rebooted mid-run, re-running this script (or the scheduled task below) picks up where it left off.
  - -RegisterStartup installs a "on logon" scheduled task so after any reboot, simply logging in resumes the run
    automatically. The API key is persisted in your user environment the first time you pass -Key.

Usage (PowerShell, first time - key is persisted afterwards):
  powershell -NoProfile -ExecutionPolicy Bypass -File resume_llamacloud.ps1 -Key "<your key>" -Region eu -EndpointHost api.cloud.eu.llamaindex.ai -RegisterStartup

  Region/host: eu  -> api.cloud.eu.llamaindex.ai
               us  -> api.cloud.llamaindex.ai
               au  -> needs -BaseUrl "https://<your endpoint>" (host is derived from it)
  Africa gateway is banned and the bulk script will refuse it.

Resume after reboot (task is optional; the command alone resumes too):
  powershell -NoProfile -ExecutionPolicy Bypass -File resume_llamacloud.ps1

Stop the startup task (does not stop an in-progress run):
  powershell -NoProfile -ExecutionPolicy Bypass -File resume_llamacloud.ps1 -UnregisterStartup
#>
param(
  [string]$Key = '',                     # LlamaCloud API key; pass once, it is persisted for later runs
  [string]$Region = '',                  # eu | us | au (default: OCRDOCS_LLAMAPARSE_REGION, else eu)
  [string]$EndpointHost = '',            # the gateway host; required by the anti-Africa rule (leave empty to derive from -Region)
  [string]$BaseUrl = '',                 # only for au: OCRDOCS_LLAMAPARSE_BASE_URL
  [string]$List = 'results\rc_llamacloud_list_by_pages.txt',
  [string]$Out = 'results\rc_extract.jsonl',
  [string]$Tier = 'agentic_plus',
  [int]$Workers = 8,
  [int]$MaxFiles = 0,                    # 0 = every pending file per run (no caps)
  [switch]$RegisterStartup,
  [switch]$UnregisterStartup
)
$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot

function Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Write-Host $line
  Add-Content -Path 'results\resume.log' -Value $line
}

# --- persist settings + key so reboot/startup runs work without typing anything ---
if ($Key) { [Environment]::SetEnvironmentVariable('LLAMA_CLOUD_API_KEY', $Key, 'User'); $env:LLAMA_CLOUD_API_KEY = $Key }
elseif (-not $env:LLAMA_CLOUD_API_KEY) {
  $saved = [Environment]::GetEnvironmentVariable('LLAMA_CLOUD_API_KEY', 'User')
  if ($saved) { $env:LLAMA_CLOUD_API_KEY = $saved } else { Log 'STOP: no LLAMA_CLOUD_API_KEY. Pass -Key "<key>" once (it is then persisted).'; exit 2 }
}

if (-not $Region) {
  $Region = [Environment]::GetEnvironmentVariable('OCRDOCS_LLAMAPARSE_REGION', 'User')
  if (-not $Region) {
    $Region = $env:OCRDOCS_LLAMAPARSE_REGION
    if (-not $Region) { $Region = 'eu' }
  }
}
# The feature is deliberately off by default: sending requires OCRDOCS_LLAMAPARSE=full (verify_fields/runner need it too).
[Environment]::SetEnvironmentVariable('OCRDOCS_LLAMAPARSE', 'full', 'User'); $env:OCRDOCS_LLAMAPARSE = 'full'
[Environment]::SetEnvironmentVariable('OCRDOCS_LLAMAPARSE_REGION', $Region, 'User'); $env:OCRDOCS_LLAMAPARSE_REGION = $Region
[Environment]::SetEnvironmentVariable('OCRDOCS_LLAMAPARSE_TIER', $Tier, 'User'); $env:OCRDOCS_LLAMAPARSE_TIER = $Tier
[Environment]::SetEnvironmentVariable('OCRDOCS_LLAMAPARSE_TIMEOUT_SECONDS', '1800', 'User'); $env:OCRDOCS_LLAMAPARSE_TIMEOUT_SECONDS = '1800'

if (-not $EndpointHost) {
  switch ($Region.ToLower()) {
    'eu' { $EndpointHost = 'api.cloud.eu.llamaindex.ai' }
    'us' { $EndpointHost = 'api.cloud.llamaindex.ai' }
    'usa' { $EndpointHost = 'api.cloud.llamaindex.ai' }
    'na' { $EndpointHost = 'api.cloud.llamaindex.ai' }
    'au' { if (-not $BaseUrl) { Log 'STOP: region au needs -BaseUrl "https://<your endpoint>"'; exit 2 }
           $EndpointHost = ([uri]$BaseUrl).Host }
    default { Log "STOP: unknown region '$Region'" ; exit 2 }
  }
}
if ($BaseUrl) { [Environment]::SetEnvironmentVariable('OCRDOCS_LLAMAPARSE_BASE_URL', $BaseUrl, 'User'); $env:OCRDOCS_LLAMAPARSE_BASE_URL = $BaseUrl }

# --- scheduled task so a reboot + logon resumes automatically ---
$TaskName = 'ocrdocs_llamacloud_resume'
if ($UnregisterStartup) {
  schtasks /Delete /TN $TaskName /F | Out-Null
  Log "removed startup task '$TaskName'"
  exit 0
}
if ($RegisterStartup) {
  $cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'resume_llamacloud.ps1') + '"'
  schtasks /Create /TN $TaskName /TR $cmd /SC ONLOGON /F | Out-Null
  Log "startup task '$TaskName' installed: after any reboot, log in and the run resumes automatically"
}

Log "region=$Region host=$EndpointHost tier=$Tier workers=$Workers max-files=$MaxFiles list=$List out=$Out"

$dryArgs = @('llamaparse_bulk.py', '--list', $List, '--out', $Out, '--region', $Region, '--endpoint-host', $EndpointHost, '--tier', $Tier)
$runArgs = @('llamaparse_bulk.py', '--list', $List, '--out', $Out, '--run', '--region', $Region, '--endpoint-host', $EndpointHost, '--tier', $Tier, '--workers', "$Workers", '--max-files', "$MaxFiles")

$round = 0
$lastPending = -1
$noProgress = 0
while ($true) {
  $round++
  Log "round $round : submitting all pending files (tier=$Tier, workers=$Workers, no caps)"
  & python @runArgs | Tee-Object -Variable runOut
  if ($LASTEXITCODE -ne 0) { Log "  run exited $LASTEXITCODE (failed files were recorded and are retried)" }
  $d = (& python @dryArgs 2>&1 | Out-String)
  if ($d -match '(\d+) pending') {
    $pending = [int]$Matches[1]
  } else {
    Log "STOP: could not read pending count. Is the key still valid? Output was: $d"
    exit 3
  }
  Log "round $round : $pending files still pending"
  if ($pending -le 0) {
    Log 'ALL DONE: every file extracted. Verify with:  python verify_fields.py --in results\rc_extract.jsonl --out results\rc_extract_verified.jsonl'
    exit 0
  }
  if ($pending -eq $lastPending) { $noProgress++ } else { $noProgress = 0 }
  $lastPending = $pending
  if ($noProgress -ge 3) {
    Log "  no progress for $noProgress rounds - the same $pending files keep failing; waiting 10 min between retries (see results\rc_extract.jsonl for their errors)"
    Start-Sleep -Seconds 600
  } else {
    Start-Sleep -Seconds 5
  }
}