#Requires -Version 5.1
<#
gx10_blackbox_monitor.ps1 - off-host, observe-only black-box health monitor for GX10.

Polls OCRdocs (ocr.local) and Jingwei (hack.local) over HTTP every two minutes,
runs the strict PHI-free OCRdocs health gate against the expected commit when the
remote head is known, checks commit freshness/deploy lag, records Jingwei autonomy
checks, and checks the off-host backup manifest staleness.

Observe-only: this script never changes service state or host configuration.
Sinks: allowlisted alerts.log + status.json in -StateDir, optional Windows Event
Log source GX10HealthMonitor, optional webhook from an untracked user config.
Allowlisted fields only: no PHI, no LLM detail strings, no URLs, no secrets.

Modes:
  -Once          normal one-shot run (scheduled task default)
  -DryRun        collect and print the status snapshot without writing state/logs
  -SelfTest      run built-in synthetic checks in a temporary directory
  -InstallTask   register the 2-minute scheduled task GX10BlackBoxMonitor (and
                 create the Application Event Log source when elevated)
  -RemoveTask    unregister the scheduled task
#>
param(
  [switch]$Once,
  [switch]$DryRun,
  [switch]$SelfTest,
  [switch]$InstallTask,
  [switch]$RemoveTask,
  [string]$OcrHealthUrl = 'http://ocr.local/api/health',
  [string]$JingweiHealthUrl = 'http://hack.local/api/health',
  [string]$JingweiAutonomyUrl = 'http://hack.local/api/health/autonomy',
  [string]$OcrRemote = 'gx10:/home/nick/ocrdocs-push.git',
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [string]$StateDir = (Join-Path $env:LOCALAPPDATA 'GX10HealthMonitor'),
  [int]$FailThreshold = 2,
  [int]$DeployGraceSeconds = 900,
  [int]$PublisherGraceSeconds = 180,
  [int]$JingweiCheckStaleSeconds = 90,
  [string]$PythonPath = $null,
  [string]$WebhookUrl = '',
  [string]$BackupManifestPath = (Join-Path $env:USERPROFILE '.gx10-backups\manifest.json'),
  [int]$BackupStaleHours = 36,
  [string]$HostMetricsCommand = 'cat /var/lib/gx10/metrics.json',
  [int]$HostMetricsMaxAgeSeconds = 600,
  [double]$HostDiskHighPct = 90,
  [double]$HostPsiHigh = 25,
  [switch]$NoHostMetrics
)

$ErrorActionPreference = 'Stop'
$TaskName = 'GX10BlackBoxMonitor'
$EventLogSource = 'GX10HealthMonitor'
$RealertSeconds = 21600
$PythonPathExplicit = $PSBoundParameters.ContainsKey('PythonPath')
$script:SelfTestFailures = 0
$script:MonitorLogEvents = @()

# ---------------------------------------------------------------------------
# Generic helpers
# ---------------------------------------------------------------------------

function Ensure-Directory {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
  }
}

function Write-AtomicText {
  param([string]$Path, [string]$Text)
  Ensure-Directory (Split-Path -Parent $Path)
  $tmp = "$Path.tmp.$PID"
  Set-Content -LiteralPath $tmp -Value $Text -Encoding UTF8
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function ConvertTo-HashtableDeep {
  param($InputObject)
  if ($null -eq $InputObject) { return $null }
  if ($InputObject -is [System.Collections.IDictionary]) {
    $result = @{}
    foreach ($key in @($InputObject.Keys)) {
      $result[[string]$key] = (ConvertTo-HashtableDeep $InputObject[$key])
    }
    return $result
  }
  if ($InputObject -is [System.Management.Automation.PSCustomObject]) {
    $result = @{}
    foreach ($prop in $InputObject.PSObject.Properties) {
      $result[$prop.Name] = (ConvertTo-HashtableDeep $prop.Value)
    }
    return $result
  }
  if ($InputObject -is [System.Collections.IEnumerable] -and -not ($InputObject -is [string])) {
    $list = @()
    foreach ($item in $InputObject) {
      $list += ,(ConvertTo-HashtableDeep $item)
    }
    return ,$list
  }
  return $InputObject
}

function Get-SafeToken {
  param($Value, [int]$MaxLength = 40)
  if ($null -eq $Value) { return '' }
  $text = [string]$Value
  if ($text -match ('^[A-Za-z0-9._:+-]{1,' + $MaxLength + '}$')) { return $text }
  return ''
}

function Get-SafeLabel {
  param($Value, [int]$MaxLength = 40)
  if ($null -eq $Value) { return '' }
  $text = [string]$Value
  if ($text -match ('^[a-z0-9_]{1,' + $MaxLength + '}$')) { return $text }
  return 'invalid'
}

function Invoke-External {
  param([string]$FilePath, [string[]]$Arguments, [int]$TimeoutMs = 20000)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $escaped = @()
  foreach ($arg in $Arguments) {
    if ($arg -match '[\s"]') { $escaped += '"' + ($arg -replace '"', '\"') + '"' } else { $escaped += $arg }
  }
  $psi.Arguments = ($escaped -join ' ')
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  try {
    [void]$proc.Start()
  } catch {
    return @{ exitCode = -1; stdout = ''; stderr = ''; timedOut = $false }
  }
  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()
  $exited = $proc.WaitForExit($TimeoutMs)
  if (-not $exited) {
    try { $proc.Kill() } catch { }
    return @{ exitCode = -1; stdout = ''; stderr = ''; timedOut = $true }
  }
  [void]$outTask.Wait(5000)
  [void]$errTask.Wait(5000)
  $outText = ''
  $errText = ''
  if ($outTask.IsCompleted) { $outText = $outTask.Result }
  if ($errTask.IsCompleted) { $errText = $errTask.Result }
  return @{ exitCode = $proc.ExitCode; stdout = $outText; stderr = $errText; timedOut = $false }
}

function Get-HttpJson {
  param([string]$Url, [int]$TimeoutSec = 8)
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec $TimeoutSec -Headers @{ Accept = 'application/json' }
    if ([int]$response.StatusCode -ne 200) {
      return @{ ok = $false; data = $null; error = 'http_status' }
    }
    try {
      return @{ ok = $true; data = (ConvertTo-HashtableDeep ($response.Content | ConvertFrom-Json)); error = '' }
    } catch {
      return @{ ok = $false; data = $null; error = 'invalid_json' }
    }
  } catch {
    return @{ ok = $false; data = $null; error = 'unreachable' }
  }
}

function Resolve-PythonInvocation {
  param([bool]$ExplicitSet, [string]$Explicit)
  if ($ExplicitSet) {
    if ([string]::IsNullOrWhiteSpace($Explicit)) { return $null }
    if (Test-Path -LiteralPath $Explicit) { return @{ exe = $Explicit; args = @() } }
    $explicitCmd = Get-Command $Explicit -ErrorAction SilentlyContinue
    if ($explicitCmd) { return @{ exe = $explicitCmd.Source; args = @() } }
    return $null
  }
  $python = Get-Command 'python' -ErrorAction SilentlyContinue
  if ($python) { return @{ exe = $python.Source; args = @() } }
  $pyLauncher = Get-Command 'py' -ErrorAction SilentlyContinue
  if ($pyLauncher) { return @{ exe = $pyLauncher.Source; args = @('-3') } }
  $python3 = Get-Command 'python3' -ErrorAction SilentlyContinue
  if ($python3) { return @{ exe = $python3.Source; args = @() } }
  return $null
}

function Get-CommitAgeSeconds {
  param([string]$RepoDir, [string]$Ref, [DateTimeOffset]$Now = [DateTimeOffset]::Now)
  if ([string]::IsNullOrWhiteSpace($Ref)) { return $null }
  $run = Invoke-External -FilePath 'git' -Arguments @('-C', $RepoDir, 'log', '-1', '--format=%cI', $Ref) -TimeoutMs 8000
  if ($run.exitCode -ne 0) { return $null }
  $text = $run.stdout.Trim()
  if (-not $text) { return $null }
  try {
    $stamp = [DateTimeOffset]::Parse($text, [System.Globalization.CultureInfo]::InvariantCulture)
    $age = ($Now - $stamp).TotalSeconds
    if ($age -lt 0) { $age = 0 }
    return [double]$age
  } catch {
    return $null
  }
}

# ---------------------------------------------------------------------------
# OCRdocs observation
# ---------------------------------------------------------------------------

function Invoke-OcrGate {
  param($Python, [string]$GateScript, [string]$Url, [string]$ExpectedCommit, [int]$TimeoutSec = 25)
  if ($null -eq $Python) { return @{ ran = $false; ok = $false; errors = @('monitor_python_missing') } }
  if (-not (Test-Path -LiteralPath $GateScript)) { return @{ ran = $false; ok = $false; errors = @('health_gate_missing') } }
  $gateArgs = @()
  if ($Python.args) { $gateArgs += $Python.args }
  $gateArgs += @($GateScript, '--url', $Url, '--expected-commit', $ExpectedCommit, '--mode', 'deploy', '--timeout', '6')
  $run = Invoke-External -FilePath $Python.exe -Arguments $gateArgs -TimeoutMs ($TimeoutSec * 1000)
  if ($run.timedOut) { return @{ ran = $true; ok = $false; errors = @('health_gate_timeout') } }
  $ok = $false
  $errors = @()
  try {
    $verdict = ConvertTo-HashtableDeep ($run.stdout | ConvertFrom-Json)
    if ($verdict.ok -is [bool]) { $ok = [bool]$verdict.ok }
    if ($verdict.errors -is [System.Collections.IEnumerable] -and -not ($verdict.errors -is [string])) {
      foreach ($entry in $verdict.errors) {
        $label = Get-SafeLabel $entry 40
        if ($label -and $label -ne 'invalid') { $errors += $label }
      }
    }
  } catch {
    $ok = $false
    $errors = @('health_gate_output_invalid')
  }
  if ($run.exitCode -ne 0) { $ok = $false }
  if (-not $ok -and $errors.Count -eq 0) { $errors = @('health_gate_failed') }
  return @{ ran = $true; ok = $ok; errors = @($errors | Select-Object -Unique) }
}

function Get-OcrCommitPlan {
  param([string]$LiveCommit, [string]$BareHead, $BareAgeSeconds, [int]$DeployGraceSeconds = 900)
  $liveOk = ($LiveCommit -match '^[0-9a-f]{40}$')
  $bareOk = ($BareHead -match '^[0-9a-f]{40}$')
  if (-not $liveOk) { return @{ expectedCommit = ''; deployPending = $false; deployLag = $false } }
  if (-not $bareOk) { return @{ expectedCommit = $LiveCommit; deployPending = $false; deployLag = $false } }
  if ($LiveCommit -eq $BareHead) { return @{ expectedCommit = $BareHead; deployPending = $false; deployLag = $false } }
  $pastGrace = $false
  if ($null -ne $BareAgeSeconds -and [double]$BareAgeSeconds -gt [double]$DeployGraceSeconds) { $pastGrace = $true }
  return @{ expectedCommit = $LiveCommit; deployPending = (-not $pastGrace); deployLag = $pastGrace }
}

function Get-OcrObservation {
  param(
    [hashtable]$Http,
    [hashtable]$Plan,
    [hashtable]$Gate,
    [string]$BareHead,
    [string]$LocalHead,
    $LocalAgeSeconds,
    [bool]$PythonMissing,
    [int]$PublisherGraceSeconds = 180
  )
  $healthErrors = @()
  $status = 'invalid'
  $liveCommit = ''
  if ($Http -and $Http.ok -and ($Http.data -is [hashtable])) {
    $rawStatus = [string]$Http.data['status']
    if ($rawStatus -eq 'ok' -or $rawStatus -eq 'degraded') { $status = $rawStatus }
    $token = Get-SafeToken ([string]$Http.data['build_commit']) 40
    if ($token -match '^[0-9a-f]{40}$') { $liveCommit = $token }
    if ($status -eq 'invalid' -or -not $liveCommit) { $healthErrors += 'ocr_payload_invalid' }
  } else {
    $label = 'unreachable'
    if ($Http -and $Http.error) { $label = Get-SafeLabel $Http.error 24 }
    if (-not $label -or $label -eq 'invalid') { $label = 'unreachable' }
    $healthErrors += ('ocr_' + $label)
  }
  if ($PythonMissing) { $healthErrors += 'monitor_python_missing' }
  $gateOk = $false
  $gateErrors = @()
  if ($Gate) {
    $gateOk = [bool]$Gate.ok
    foreach ($entry in @($Gate.errors)) {
      if ($entry) {
        $label = Get-SafeLabel $entry 40
        if ($label -and $label -ne 'invalid') { $gateErrors += $label }
      }
    }
    if (-not $gateOk) { $healthErrors += @($gateErrors) }
  } elseif (-not $PythonMissing -and $Http -and $Http.ok) {
    $healthErrors += 'health_gate_not_run'
  }
  $healthErrors = @($healthErrors | Where-Object { $_ } | Select-Object -Unique)

  $remoteOk = ($BareHead -match '^[0-9a-f]{40}$')
  $publisherLag = $false
  if ($remoteOk -and ($LocalHead -match '^[0-9a-f]{40}$') -and ($LocalHead -ne $BareHead) -and ($null -ne $LocalAgeSeconds) -and ([double]$LocalAgeSeconds -gt [double]$PublisherGraceSeconds)) {
    $publisherLag = $true
  }
  $deployLag = [bool]$Plan['deployLag']

  return @{
    signals = @{
      ocr_health = @{ ok = ($healthErrors.Count -eq 0); errors = @($healthErrors) }
      ocr_deploy_lag = @{ ok = (-not $deployLag); errors = $(if ($deployLag) { @('ocr_deploy_lag') } else { @() }) }
      ocr_publisher_lag = @{ ok = (-not $publisherLag); errors = $(if ($publisherLag) { @('ocr_publisher_lag') } else { @() }) }
      ocr_remote_unreachable = @{ ok = $remoteOk; errors = $(if ($remoteOk) { @() } else { @('ocr_remote_unreachable') }) }
    }
    status = @{
      reachable = [bool]($Http -and $Http.ok)
      status = $status
      buildCommit = $liveCommit
      bareHead = $(if ($remoteOk) { $BareHead } else { '' })
      expectedCommit = $(if ($Plan['expectedCommit']) { [string]$Plan['expectedCommit'] } else { '' })
      deployPending = [bool]$Plan['deployPending']
      gateOk = $gateOk
      gateErrors = @($gateErrors | Select-Object -First 12)
      python = (-not $PythonMissing)
    }
  }
}

# ---------------------------------------------------------------------------
# Jingwei observation (allowlisted checks only; never LLM detail strings)
# ---------------------------------------------------------------------------

function Get-JingweiObservation {
  param([hashtable]$Health, [hashtable]$Autonomy, [DateTimeOffset]$Now, [int]$CheckStaleSeconds = 90)
  $errors = @()
  $version = ''
  $healthOk = $false
  if ($Health -and $Health.ok -and ($Health.data -is [hashtable])) {
    $data = $Health.data
    $token = Get-SafeToken ([string]$data['version']) 24
    if ($token) { $version = $token }
    if ($data['ok'] -eq $true -and ([string]$data['service']) -eq 'jingwei' -and $version) { $healthOk = $true }
  }
  if (-not $healthOk) { $errors += 'jingwei_health_unreachable' }

  $checks = @{}
  $faults = @()
  $state = 'unknown'
  $enabled = $false
  $autonomyOk = $false
  if ($Autonomy -and $Autonomy.ok -and ($Autonomy.data -is [hashtable])) {
    $auto = $Autonomy.data
    $enabled = ($auto['enabled'] -eq $true)
    $stateToken = Get-SafeLabel ([string]$auto['state']) 24
    if ($stateToken -and $stateToken -ne 'invalid') { $state = $stateToken }
    if ($auto['faults'] -is [System.Collections.IEnumerable] -and -not ($auto['faults'] -is [string])) {
      foreach ($fault in $auto['faults']) {
        $label = Get-SafeLabel $fault 32
        if ($label -and $label -ne 'invalid' -and $faults.Count -lt 12) { $faults += $label }
      }
    }
    $rawChecks = $auto['checks']
    $autonomyOk = $true
    if (-not ($rawChecks -is [hashtable])) {
      $autonomyOk = $false
    } else {
      foreach ($name in @('db', 'http', 'disk', 'llm')) {
        $entry = $rawChecks[$name]
        $checkOk = $false
        $ageSeconds = $null
        if ($entry -is [hashtable]) {
          $checkOk = ($entry['ok'] -eq $true)
          $atText = [string]$entry['at']
          if ($atText) {
            try {
              $at = [DateTimeOffset]::Parse($atText, [System.Globalization.CultureInfo]::InvariantCulture)
              $age = ($Now - $at).TotalSeconds
              if ($age -lt 0) { $age = 0 }
              $ageSeconds = [int][math]::Round($age)
            } catch {
              $ageSeconds = $null
            }
          }
        }
        $checks[$name] = @{ ok = $checkOk; ageSeconds = $ageSeconds }
      }
      foreach ($name in @('db', 'http', 'disk')) {
        if (-not $checks[$name]['ok']) { $autonomyOk = $false; $errors += ('jingwei_' + $name + '_failed') }
        if ($null -eq $checks[$name]['ageSeconds'] -or [int]$checks[$name]['ageSeconds'] -gt $CheckStaleSeconds) { $autonomyOk = $false; $errors += ('jingwei_' + $name + '_stale') }
      }
    }
    if (-not $enabled) { $errors += 'jingwei_autonomy_disabled' }
    if (-not $autonomyOk) { $errors += 'jingwei_autonomy_unhealthy' }
  } else {
    $errors += 'jingwei_autonomy_unreachable'
  }
  $llmOk = $false
  if ($checks.ContainsKey('llm')) { $llmOk = [bool]$checks['llm']['ok'] }
  $errors = @($errors | Where-Object { $_ } | Select-Object -Unique)

  return @{
    signals = @{
      jingwei_health = @{ ok = ($healthOk -and $autonomyOk -and $enabled); errors = @($errors) }
      jingwei_llm_degraded = @{ ok = $llmOk; errors = $(if ($llmOk) { @() } else { @('jingwei_llm_degraded') }) }
    }
    status = @{
      reachable = [bool]($Health -and $Health.ok)
      version = $version
      autonomyState = $state
      enabled = $enabled
      faults = @($faults)
      checks = $checks
      llmOk = $llmOk
    }
  }
}

# ---------------------------------------------------------------------------
# Off-host backup manifest staleness
# ---------------------------------------------------------------------------

function Get-BackupObservation {
  param([string]$ManifestPath, [int]$StaleHours = 36, [DateTimeOffset]$Now = [DateTimeOffset]::Now)
  if ([string]::IsNullOrWhiteSpace($ManifestPath) -or -not (Test-Path -LiteralPath $ManifestPath)) {
    return @{
      signal = @{ ok = $true; errors = @(); pending = $true }
      status = @{ manifest = 'absent'; newestAgeHours = $null }
    }
  }
  try {
    $raw = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
    $manifest = ConvertTo-HashtableDeep $raw
    $newest = $null
    if ($manifest -is [hashtable] -and $manifest['entries'] -is [System.Collections.IEnumerable] -and -not ($manifest['entries'] -is [string])) {
      foreach ($entry in @($manifest['entries'])) {
        if ($entry -is [hashtable] -and $entry['copiedAt']) {
          try {
            $stamp = [DateTimeOffset]::Parse([string]$entry['copiedAt'], [System.Globalization.CultureInfo]::InvariantCulture)
            if ($null -eq $newest -or $stamp -gt $newest) { $newest = $stamp }
          } catch { }
        }
      }
    }
    if ($null -eq $newest) {
      return @{
        signal = @{ ok = $false; errors = @('backup_manifest_invalid'); pending = $false }
        status = @{ manifest = 'invalid'; newestAgeHours = $null }
      }
    }
    $ageHours = ($Now - $newest).TotalHours
    if ($ageHours -lt 0) { $ageHours = 0 }
    $ageHours = [math]::Round($ageHours, 2)
    $ok = ($ageHours -le $StaleHours)
    return @{
      signal = @{ ok = $ok; errors = $(if ($ok) { @() } else { @('backup_copy_stale') }); pending = $false }
      status = @{ manifest = $(if ($ok) { 'ok' } else { 'stale' }); newestAgeHours = $ageHours }
    }
  } catch {
    return @{
      signal = @{ ok = $false; errors = @('backup_manifest_invalid'); pending = $false }
      status = @{ manifest = 'invalid'; newestAgeHours = $null }
    }
  }
}

# ---------------------------------------------------------------------------
# Debounce state
# ---------------------------------------------------------------------------

function Get-EmptyState {
  return @{
    signals = @{}
    bareHead = ''
    bareHeadFirstSeenAt = ''
    eventlogUnavailableDate = ''
    updatedAt = ''
  }
}

function Read-MonitorState {
  param([string]$Path)
  $script:MonitorLogEvents = @()
  if (Test-Path -LiteralPath $Path) {
    try {
      $raw = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
      $loaded = ConvertTo-HashtableDeep $raw
      if (($loaded -is [hashtable]) -and ($loaded['signals'] -is [hashtable])) {
        foreach ($key in @('bareHead', 'bareHeadFirstSeenAt', 'eventlogUnavailableDate', 'updatedAt')) {
          if (-not $loaded.ContainsKey($key)) { $loaded[$key] = '' }
        }
        return $loaded
      }
      throw 'shape'
    } catch {
      $script:MonitorLogEvents += 'state_reset'
    }
  }
  return (Get-EmptyState)
}

function Get-SignalState {
  param([hashtable]$State, [string]$Code)
  if (-not ($State['signals'] -is [hashtable])) { $State['signals'] = @{} }
  if (-not $State['signals'].ContainsKey($Code) -or -not ($State['signals'][$Code] -is [hashtable])) {
    $State['signals'][$Code] = @{ consecutiveFail = 0; consecutiveOk = 0; active = $false; lastAlertAt = '' }
  }
  $sig = $State['signals'][$Code]
  if (-not $sig.ContainsKey('consecutiveFail')) { $sig['consecutiveFail'] = 0 }
  if (-not $sig.ContainsKey('consecutiveOk')) { $sig['consecutiveOk'] = 0 }
  if (-not $sig.ContainsKey('active')) { $sig['active'] = $false }
  if (-not $sig.ContainsKey('lastAlertAt')) { $sig['lastAlertAt'] = '' }
  return $sig
}

function Update-SignalEvaluation {
  param(
    [hashtable]$State,
    [string]$Code,
    [bool]$Ok,
    [string]$Summary = '',
    [int]$Threshold = 2,
    [int]$RealertSeconds = 21600,
    [DateTimeOffset]$Now = [DateTimeOffset]::Now
  )
  $emissions = @()
  $sig = Get-SignalState -State $State -Code $Code
  if (-not $Ok) {
    $sig['consecutiveFail'] = [int]$sig['consecutiveFail'] + 1
    $sig['consecutiveOk'] = 0
    if ([int]$sig['consecutiveFail'] -ge [math]::Max(1, $Threshold)) {
      $shouldEmit = $false
      if (-not [bool]$sig['active']) {
        $shouldEmit = $true
      } else {
        try {
          $last = [DateTimeOffset]::Parse([string]$sig['lastAlertAt'], [System.Globalization.CultureInfo]::InvariantCulture)
          if (($Now - $last).TotalSeconds -ge $RealertSeconds) { $shouldEmit = $true }
        } catch {
          $shouldEmit = $true
        }
      }
      if ($shouldEmit) {
        $sig['active'] = $true
        $sig['lastAlertAt'] = $Now.ToString('o')
        $emissions += @{ event = 'alert'; code = $Code; summary = $Summary }
      }
    }
  } else {
    $sig['consecutiveOk'] = [int]$sig['consecutiveOk'] + 1
    $sig['consecutiveFail'] = 0
    if ([bool]$sig['active'] -and [int]$sig['consecutiveOk'] -ge 2) {
      $sig['active'] = $false
      $sig['lastAlertAt'] = ''
      $emissions += @{ event = 'recovery'; code = $Code; summary = '' }
    }
  }
  return ,$emissions
}

# ---------------------------------------------------------------------------
# Sinks (local allowlisted log, Event Log, optional webhook)
# ---------------------------------------------------------------------------

function Add-MonitorLog {
  param([string]$StateDir, [string]$Line)
  Ensure-Directory $StateDir
  Add-Content -LiteralPath (Join-Path $StateDir 'alerts.log') -Value $Line -Encoding UTF8
}

function Send-Webhook {
  param([string]$Url, [hashtable]$Payload, [int]$TimeoutSec = 8)
  if (-not $Url) { return $false }
  try {
    $body = ($Payload | ConvertTo-Json -Depth 4 -Compress)
    Invoke-RestMethod -Method Post -Uri $Url -ContentType 'application/json' -Body $body -TimeoutSec $TimeoutSec | Out-Null
    return $true
  } catch {
    return $false
  }
}

function Write-MonitorAlert {
  param(
    [string]$StateDir,
    [hashtable]$Emission,
    [DateTimeOffset]$Now,
    [string]$WebhookUrl = '',
    [hashtable]$State = $null,
    [string]$EventLogSource = 'GX10HealthMonitor'
  )
  $eventName = [string]$Emission['event']
  $code = Get-SafeLabel ([string]$Emission['code']) 48
  if (-not $code -or $code -eq 'invalid') { return }
  $summary = ''
  if ($Emission.ContainsKey('summary') -and $Emission['summary']) {
    $parts = @()
    foreach ($piece in ([string]$Emission['summary'] -split ',')) {
      $label = Get-SafeLabel $piece 48
      if ($label -and $label -ne 'invalid') { $parts += $label }
      if ($parts.Count -ge 12) { break }
    }
    $summary = ($parts -join ',')
  }
  $level = 'ALERT'
  if ($eventName -eq 'recovery') { $level = 'RECOVERED' }
  $line = "{0} {1} {2}" -f $Now.ToString('o'), $level, $code
  if ($summary) { $line += ' ' + $summary }
  Add-MonitorLog -StateDir $StateDir -Line $line
  if (Get-Command Write-EventLog -ErrorAction SilentlyContinue) {
    try {
      $entryType = 'Warning'
      $eventId = 5001
      if ($eventName -eq 'recovery') { $entryType = 'Information'; $eventId = 5002 }
      Write-EventLog -LogName Application -Source $EventLogSource -EntryType $entryType -EventId $eventId -Message $line -ErrorAction Stop
    } catch {
      if ($State -is [hashtable]) {
        $today = $Now.ToString('yyyy-MM-dd')
        if ([string]$State['eventlogUnavailableDate'] -ne $today) {
          $State['eventlogUnavailableDate'] = $today
          Add-MonitorLog -StateDir $StateDir -Line ("{0} INFO eventlog_unavailable" -f $Now.ToString('o'))
        }
      }
    }
  }
  if ($WebhookUrl) {
    $payload = @{
      source = 'gx10-blackbox-monitor'
      event = $eventName
      code = $code
      at = $Now.ToString('o')
      summary = $summary
    }
    [void](Send-Webhook -Url $WebhookUrl -Payload $payload)
  }
}

function Protect-UserFile {
  param([string]$Path)
  try {
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
  } catch { }
}

function Read-MonitorConfig {
  param([string]$StateDir)
  $result = @{ webhookUrl = '' }
  $path = Join-Path $StateDir 'config.json'
  if (-not (Test-Path -LiteralPath $path)) { return $result }
  try { Protect-UserFile -Path $path } catch { }
  try {
    $raw = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $config = ConvertTo-HashtableDeep $raw
    if ($config -is [hashtable] -and $config['webhookUrl'] -is [string]) {
      $candidate = [string]$config['webhookUrl']
      if ($candidate -match '^https?://[^\s]+$') { $result.webhookUrl = $candidate }
    }
  } catch { }
  return $result
}

# ---------------------------------------------------------------------------
# Self-test (synthetic payloads, closed port, recovery, mock webhook, no python)
# ---------------------------------------------------------------------------

function Add-SelfTestResult {
  param([string]$Name, [bool]$Passed, [string]$Note = '')
  if ($Passed) {
    Write-Output ("SELFTEST PASS {0}" -f $Name)
  } else {
    Write-Output ("SELFTEST FAIL {0} {1}" -f $Name, $Note)
    $script:SelfTestFailures = [int]$script:SelfTestFailures + 1
  }
}

function Invoke-SelfTest {
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('gx10-monitor-selftest-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  try {
    $now = [DateTimeOffset]::Now
    $state = Get-EmptyState
    $sentinel = 'SENTINEL_PHI_ABC123'
    $fakeCommit = ('a' * 40)

    $ocrHttp = @{ ok = $true; error = ''; data = @{
      status = 'ok'
      build_commit = $fakeCommit
      notes = $sentinel
      data = @{ status = 'ok'; warnings = @($sentinel); patient_name = $sentinel }
    } }
    $plan = @{ expectedCommit = $fakeCommit; deployPending = $false; deployLag = $false }
    $gate = @{ ran = $true; ok = $true; errors = @() }
    $ocrObs = Get-OcrObservation -Http $ocrHttp -Plan $plan -Gate $gate -BareHead $fakeCommit -LocalHead $fakeCommit -LocalAgeSeconds 0 -PythonMissing $false
    $ocrJson = $ocrObs.status | ConvertTo-Json -Depth 8
    Add-SelfTestResult 'ocr_allowlist' (-not ($ocrJson -match 'SENTINEL'))

    $jwHealth = @{ ok = $true; error = ''; data = @{ ok = $true; service = 'jingwei'; version = '2.2.7'; detail = $sentinel } }
    $jwAutonomy = @{ ok = $true; error = ''; data = @{
      enabled = $true
      state = 'degraded'
      faults = @('llm_degraded')
      checks = @{
        db = @{ ok = $true; at = $now.AddSeconds(-10).ToString('o'); detail = $sentinel }
        http = @{ ok = $true; at = $now.AddSeconds(-12).ToString('o') }
        disk = @{ ok = $true; at = $now.AddSeconds(-14).ToString('o') }
        llm = @{ ok = $false; at = $now.AddSeconds(-100).ToString('o'); detail = $sentinel }
      }
    } }
    $jwObs = Get-JingweiObservation -Health $jwHealth -Autonomy $jwAutonomy -Now $now -CheckStaleSeconds 90
    $jwJson = ($jwObs.status | ConvertTo-Json -Depth 8) + ($jwObs.signals | ConvertTo-Json -Depth 8)
    Add-SelfTestResult 'jingwei_allowlist' (-not ($jwJson -match 'SENTINEL'))
    Add-SelfTestResult 'jingwei_llm_signal' (($jwObs.signals.jingwei_llm_degraded.ok -eq $false) -and ($jwObs.signals.jingwei_health.ok -eq $true))

    $closed = Get-HttpJson -Url 'http://127.0.0.1:9/api/health' -TimeoutSec 2
    Add-SelfTestResult 'closed_port_unreachable' (-not $closed.ok)
    $closedPlan = Get-OcrCommitPlan -LiveCommit '' -BareHead '' -BareAgeSeconds $null -DeployGraceSeconds 900
    $closedObs = Get-OcrObservation -Http $closed -Plan $closedPlan -Gate $null -BareHead '' -LocalHead '' -LocalAgeSeconds $null -PythonMissing $false
    $em = Update-SignalEvaluation -State $state -Code 'ocr_health' -Ok ([bool]$closedObs.signals.ocr_health.ok) -Summary 'ocr_unreachable' -Threshold 1 -Now $now
    Add-SelfTestResult 'closed_port_alert' (($em.Count -eq 1) -and ($em[0].event -eq 'alert') -and ($em[0].code -eq 'ocr_health'))
    $emOk1 = Update-SignalEvaluation -State $state -Code 'ocr_health' -Ok $true -Threshold 1 -Now $now.AddSeconds(10)
    $emOk2 = Update-SignalEvaluation -State $state -Code 'ocr_health' -Ok $true -Threshold 1 -Now $now.AddSeconds(20)
    Add-SelfTestResult 'recovery_after_two_ok' (($emOk1.Count -eq 0) -and ($emOk2.Count -eq 1) -and ($emOk2[0].event -eq 'recovery'))
    foreach ($emission in @($em + $emOk2)) {
      Write-MonitorAlert -StateDir $tmp -Emission $emission -Now $now -WebhookUrl '' -State $state -EventLogSource $EventLogSource
    }
    $alertText = Get-Content -LiteralPath (Join-Path $tmp 'alerts.log') -Raw
    Add-SelfTestResult 'alert_log_written' (($alertText -match 'ALERT ocr_health') -and ($alertText -match 'RECOVERED ocr_health'))

    $pythonMissing = Resolve-PythonInvocation -ExplicitSet $true -Explicit ''
    Add-SelfTestResult 'python_missing_resolution' ($null -eq $pythonMissing)
    $pyObs = Get-OcrObservation -Http $ocrHttp -Plan $plan -Gate $null -BareHead $fakeCommit -LocalHead $fakeCommit -LocalAgeSeconds 0 -PythonMissing $true
    Add-SelfTestResult 'python_missing_signal' (($pyObs.signals.ocr_health.ok -eq $false) -and (@($pyObs.signals.ocr_health.errors) -contains 'monitor_python_missing'))

    $probe = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
    $probe.Start()
    $port = $probe.LocalEndpoint.Port
    $probe.Stop()
    $capture = Join-Path $tmp 'webhook-capture.txt'
    $job = Start-Job -ScriptBlock {
      param($Port, $Capture)
      $tcp = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
      $tcp.Start()
      try {
        $client = $tcp.AcceptTcpClient()
        $stream = $client.GetStream()
        $reader = New-Object System.IO.StreamReader($stream)
        $requestLine = $reader.ReadLine()
        $headers = @()
        while ($true) {
          $line = $reader.ReadLine()
          if ([string]::IsNullOrEmpty($line)) { break }
          $headers += $line
        }
        $length = 0
        foreach ($header in $headers) {
          if ($header -match '^Content-Length:\s*(\d+)') { $length = [int]$Matches[1] }
        }
        $body = ''
        if ($length -gt 0) {
          $buffer = New-Object char[] $length
          $read = 0
          while ($read -lt $length) {
            $n = $reader.Read($buffer, $read, $length - $read)
            if ($n -le 0) { break }
            $read += $n
          }
          if ($read -gt 0) { $body = -join $buffer[0..($read - 1)] }
        }
        Set-Content -LiteralPath $Capture -Value ($requestLine + "`n" + $body) -Encoding UTF8
        $reply = "HTTP/1.1 200 OK`r`nContent-Length: 2`r`nConnection: close`r`n`r`nOK"
        $bytes = [System.Text.Encoding]::ASCII.GetBytes($reply)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
        $client.Close()
      } finally {
        $tcp.Stop()
      }
    } -ArgumentList $port, $capture
    Start-Sleep -Milliseconds 900
    $payload = @{ source = 'gx10-blackbox-monitor'; event = 'alert'; code = 'selftest_webhook'; at = $now.ToString('o') }
    $posted = Send-Webhook -Url ("http://127.0.0.1:{0}/hook" -f $port) -Payload $payload
    Wait-Job -Job $job -Timeout 10 | Out-Null
    Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
    $captured = ''
    if (Test-Path -LiteralPath $capture) { $captured = Get-Content -LiteralPath $capture -Raw }
    Add-SelfTestResult 'webhook_post' ($posted -and ($captured -match 'selftest_webhook') -and ($captured -match 'POST /hook'))

    $absent = Get-BackupObservation -ManifestPath (Join-Path $tmp 'missing\manifest.json') -StaleHours 36 -Now $now
    Add-SelfTestResult 'backup_absent_pending' (($absent.signal.ok -eq $true) -and ($absent.signal.pending -eq $true))
    $manifestPath = Join-Path $tmp 'manifest.json'
    @{ entries = @(@{ service = 'ocrdocs'; copiedAt = $now.AddHours(-40).ToString('o') }) } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
    $stale = Get-BackupObservation -ManifestPath $manifestPath -StaleHours 36 -Now $now
    Add-SelfTestResult 'backup_stale_signal' (($stale.signal.ok -eq $false) -and (@($stale.signal.errors) -contains 'backup_copy_stale'))
  $hostOk = Get-HostMetricsObservation -Metrics @{ at = $now.ToString('o'); diskUsedPct = 50; memPsiAvg10 = 1; failedCriticalUnits = @() } -Now $now
  $hostBad = Get-HostMetricsObservation -Metrics @{ at = $now.ToString('o'); diskUsedPct = 95; memPsiAvg10 = 40; failedCriticalUnits = @('x.service') } -Now $now
  $hostStale = Get-HostMetricsObservation -Metrics @{ at = $now.AddHours(-2).ToString('o'); diskUsedPct = 10; memPsiAvg10 = 0; failedCriticalUnits = @() } -Now $now
  Add-SelfTestResult 'host_metrics_ok' ($hostOk.signal.ok -eq $true)
  Add-SelfTestResult 'host_metrics_alerts' (($hostBad.signal.ok -eq $false) -and (@($hostBad.signal.errors) -contains 'host_disk_high') -and (@($hostBad.signal.errors) -contains 'host_mem_psi_high') -and (@($hostBad.signal.errors) -contains 'host_failed_units'))
  Add-SelfTestResult 'host_metrics_stale' (($hostStale.signal.ok -eq $false) -and (@($hostStale.signal.errors) -contains 'host_metrics_stale'))

    $statePath = Join-Path $tmp 'state.json'
    Set-Content -LiteralPath $statePath -Value 'not-json{{' -Encoding UTF8
    $loaded = Read-MonitorState -Path $statePath
    Add-SelfTestResult 'corrupt_state_reset' (($loaded -is [hashtable]) -and ($script:MonitorLogEvents -contains 'state_reset'))
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($script:SelfTestFailures -eq 0) {
    Write-Output 'SELFTEST OK'
  } else {
    Write-Output ("SELFTEST FAILURES={0}" -f $script:SelfTestFailures)
  }
}

# ---------------------------------------------------------------------------
# Host metrics (T11, observe-only): one fixed SSH read of an allowlisted file.
# ---------------------------------------------------------------------------

function Get-HostMetricsObservation {
  param($Metrics, [DateTimeOffset]$Now = [DateTimeOffset]::Now, [int]$MaxAgeSeconds = 600, [double]$DiskHighPct = 90, [double]$PsiHigh = 25)
  if ($null -eq $Metrics) {
    return @{ signal = @{ ok = $true; errors = @(); pending = $true }; status = @{ metrics = 'absent' } }
  }
  $errors = @()
  try {
    $stamp = [DateTimeOffset]::Parse([string]$Metrics['at'], [System.Globalization.CultureInfo]::InvariantCulture)
    $age = ($Now - $stamp).TotalSeconds
    if ($age -gt $MaxAgeSeconds -or $age -lt -120) { $errors += 'host_metrics_stale' }
  } catch {
    $errors += 'host_metrics_invalid'
  }
  try {
    if ([double]$Metrics['diskUsedPct'] -ge $DiskHighPct) { $errors += 'host_disk_high' }
    if ($null -ne $Metrics['memPsiAvg10'] -and [double]$Metrics['memPsiAvg10'] -ge $PsiHigh) { $errors += 'host_mem_psi_high' }
    if (@($Metrics['failedCriticalUnits']).Count -gt 0) { $errors += 'host_failed_units' }
  } catch {
    $errors += 'host_metrics_invalid'
  }
  return @{
    signal = @{ ok = ($errors.Count -eq 0); errors = @($errors); pending = $false }
    status = @{ metrics = $(if ($errors.Count -eq 0) { 'ok' } else { 'alert' }); diskUsedPct = $Metrics['diskUsedPct']; memPsiAvg10 = $Metrics['memPsiAvg10'] }
  }
}



# ---------------------------------------------------------------------------
# Task management
# ---------------------------------------------------------------------------

if ($InstallTask) {
  Ensure-Directory $StateDir
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File "{0}" -Once' -f $PSCommandPath)
  $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 2)
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  $eventlogStatus = 'unavailable'
  try {
    if ([System.Diagnostics.EventLog]::SourceExists($EventLogSource)) {
      $eventlogStatus = 'present'
    } else {
      New-EventLog -LogName Application -Source $EventLogSource -ErrorAction Stop
      $eventlogStatus = 'created'
    }
  } catch {
    $eventlogStatus = 'unavailable'
  }
  Write-Output ("registered scheduled task {0} (every 2 minutes); eventlog_source={1}" -f $TaskName, $eventlogStatus)
  exit 0
}

if ($RemoveTask) {
  try {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
    Write-Output ("removed scheduled task {0}" -f $TaskName)
    exit 0
  } catch {
    Write-Output ("could not remove scheduled task: " + $_.Exception.Message)
    exit 1
  }
}

if ($SelfTest) {
  Invoke-SelfTest
  if ($script:SelfTestFailures -eq 0) { exit 0 }
  exit 1
}

# ---------------------------------------------------------------------------
# Normal one-shot run (-Once default / -DryRun)
# ---------------------------------------------------------------------------

$now = [DateTimeOffset]::Now
$statePath = Join-Path $StateDir 'state.json'
$statusPath = Join-Path $StateDir 'status.json'
$state = Read-MonitorState -Path $statePath
if (-not $DryRun) { Ensure-Directory $StateDir }
if (-not $DryRun -and ($script:MonitorLogEvents -contains 'state_reset')) {
  Add-MonitorLog -StateDir $StateDir -Line ("{0} INFO state_reset" -f $now.ToString('o'))
}

# OCR remote / local commit heads and ages
$bareHead = ''
$bareAge = $null
$remoteRun = Invoke-External -FilePath 'git' -Arguments @('ls-remote', $OcrRemote, 'refs/heads/main') -TimeoutMs 15000
if ($remoteRun.exitCode -eq 0 -and $remoteRun.stdout -match '(?m)^([0-9a-f]{40})\s+refs/heads/main') {
  $bareHead = $Matches[1]
}
$localHead = ''
$localRun = Invoke-External -FilePath 'git' -Arguments @('-C', $Repo, 'rev-parse', 'main') -TimeoutMs 8000
if ($localRun.exitCode -eq 0) {
  $candidate = $localRun.stdout.Trim()
  if ($candidate -match '^[0-9a-f]{40}$') { $localHead = $candidate }
}
$localAge = Get-CommitAgeSeconds -RepoDir $Repo -Ref $localHead -Now $now

if ($bareHead) {
  if ([string]$state['bareHead'] -ne $bareHead) {
    $state['bareHead'] = $bareHead
    $state['bareHeadFirstSeenAt'] = $now.ToString('o')
  }
  $fetchRun = Invoke-External -FilePath 'git' -Arguments @('-C', $Repo, 'fetch', '--no-tags', '--quiet', $OcrRemote, 'main') -TimeoutMs 30000
  $bareAge = Get-CommitAgeSeconds -RepoDir $Repo -Ref $bareHead -Now $now
  if ($null -eq $bareAge -and [string]$state['bareHeadFirstSeenAt']) {
    try {
      $firstSeen = [DateTimeOffset]::Parse([string]$state['bareHeadFirstSeenAt'], [System.Globalization.CultureInfo]::InvariantCulture)
      $bareAge = [double][math]::Max(0, ($now - $firstSeen).TotalSeconds)
    } catch { $bareAge = $null }
  }
}

$ocrHttp = Get-HttpJson -Url $OcrHealthUrl -TimeoutSec 8
$liveCommit = ''
if ($ocrHttp.ok -and ($ocrHttp.data -is [hashtable])) {
  $token = Get-SafeToken ([string]$ocrHttp.data['build_commit']) 40
  if ($token -match '^[0-9a-f]{40}$') { $liveCommit = $token }
}
$plan = Get-OcrCommitPlan -LiveCommit $liveCommit -BareHead $bareHead -BareAgeSeconds $bareAge -DeployGraceSeconds $DeployGraceSeconds
$python = Resolve-PythonInvocation -ExplicitSet $PythonPathExplicit -Explicit $PythonPath
$pythonMissing = ($null -eq $python)
$gate = $null
if (-not $pythonMissing -and $ocrHttp.ok -and $plan['expectedCommit']) {
  $gateScript = Join-Path $Repo 'scripts\ocrdocs_health_gate.py'
  $gate = Invoke-OcrGate -Python $python -GateScript $gateScript -Url $OcrHealthUrl -ExpectedCommit ([string]$plan['expectedCommit']) -TimeoutSec 25
}
$ocrObs = Get-OcrObservation -Http $ocrHttp -Plan $plan -Gate $gate -BareHead $bareHead -LocalHead $localHead -LocalAgeSeconds $localAge -PythonMissing $pythonMissing -PublisherGraceSeconds $PublisherGraceSeconds

$jwHealth = Get-HttpJson -Url $JingweiHealthUrl -TimeoutSec 8
$jwAutonomy = Get-HttpJson -Url $JingweiAutonomyUrl -TimeoutSec 8
$jwObs = Get-JingweiObservation -Health $jwHealth -Autonomy $jwAutonomy -Now $now -CheckStaleSeconds $JingweiCheckStaleSeconds

$backupObs = Get-BackupObservation -ManifestPath $BackupManifestPath -StaleHours $BackupStaleHours -Now $now

$hostMetrics = $null
if (-not $NoHostMetrics) {
  $hostRun = Invoke-External -FilePath 'ssh' -Arguments @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'gx10', $HostMetricsCommand) -TimeoutMs 12000
  if ($hostRun.exitCode -eq 0 -and $hostRun.stdout.Trim()) {
    try { $hostMetrics = ConvertTo-HashtableDeep ($hostRun.stdout | ConvertFrom-Json) } catch { $hostMetrics = $null }
  }
}
$hostObs = Get-HostMetricsObservation -Metrics $hostMetrics -Now $now -MaxAgeSeconds $HostMetricsMaxAgeSeconds -DiskHighPct $HostDiskHighPct -PsiHigh $HostPsiHigh

$signals = @{}
foreach ($key in $ocrObs.signals.Keys) { $signals[$key] = $ocrObs.signals[$key] }
foreach ($key in $jwObs.signals.Keys) { $signals[$key] = $jwObs.signals[$key] }
$signals['backup_copy_stale'] = $backupObs.signal
$signals['host_metrics'] = $hostObs.signal

$config = Read-MonitorConfig -StateDir $StateDir
$effectiveWebhook = ''
if ($WebhookUrl) { $effectiveWebhook = $WebhookUrl } elseif ($config['webhookUrl']) { $effectiveWebhook = [string]$config['webhookUrl'] }
$webhookConfigured = [bool]$effectiveWebhook

$emissions = @()
if (-not $DryRun) {
  foreach ($code in ($signals.Keys | Sort-Object)) {
    $signal = $signals[$code]
    $summary = ''
    if ($signal.ContainsKey('errors') -and @($signal['errors']).Count -gt 0) { $summary = (@($signal['errors']) -join ',') }
    $result = Update-SignalEvaluation -State $state -Code $code -Ok ([bool]$signal['ok']) -Summary $summary -Threshold $FailThreshold -RealertSeconds $RealertSeconds -Now $now
    $emissions += $result
  }
  foreach ($emission in $emissions) {
    Write-MonitorAlert -StateDir $StateDir -Emission $emission -Now $now -WebhookUrl $effectiveWebhook -State $state -EventLogSource $EventLogSource
  }
}

$status = @{
  checkedAt = $now.ToString('o')
  mode = $(if ($DryRun) { 'dry-run' } else { 'once' })
  ocr = $ocrObs.status
  jingwei = $jwObs.status
  backup = $backupObs.status
  signals = @{}
  webhookConfigured = $webhookConfigured
  failThreshold = $FailThreshold
}
foreach ($code in ($signals.Keys | Sort-Object)) {
  $stateSignal = $null
  if ($state['signals'] -is [hashtable] -and $state['signals'].ContainsKey($code)) { $stateSignal = $state['signals'][$code] }
  $status['signals'][$code] = @{
    ok = [bool]$signals[$code]['ok']
    active = [bool]($stateSignal -and $stateSignal['active'])
    consecutiveFail = [int]$(if ($stateSignal) { $stateSignal['consecutiveFail'] } else { 0 })
  }
}

if (-not $DryRun) {
  $state['updatedAt'] = $now.ToString('o')
  Write-AtomicText -Path $statePath -Text ($state | ConvertTo-Json -Depth 8)
  Write-AtomicText -Path $statusPath -Text ($status | ConvertTo-Json -Depth 8)
}

Write-Output ($status | ConvertTo-Json -Depth 8)
