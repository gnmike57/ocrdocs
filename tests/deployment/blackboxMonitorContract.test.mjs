/**
 * Off-host black-box monitor contract test for scripts/gx10_blackbox_monitor.ps1.
 * Ensures the monitor stays observe-only, stores allowlisted fields only, uses
 * Windows scheduled-task primitives, and (when PowerShell is available) parses
 * and passes its built-in SelfTest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scriptPath = path.join(project, 'scripts', 'gx10_blackbox_monitor.ps1');

test('black-box monitor is observe-only, allowlisted, and debounced', async () => {
  const script = await fs.promises.readFile(scriptPath, 'utf8');
  assert.match(script, /GX10HealthMonitor/);
  assert.match(script, /GX10BlackBoxMonitor/);
  assert.match(script, /FailThreshold/);
  assert.match(script, /RealertSeconds/);
  assert.match(script, /webhookConfigured/);
  assert.match(script, /Register-ScheduledTask/);
  assert.match(script, /StartWhenAvailable/);
  assert.match(script, /MultipleInstances\s+IgnoreNew/);
  assert.match(script, /Write-EventLog/);
  assert.match(script, /state_reset/);
  assert.match(script, /monitor_python_missing/);
  assert.match(script, /ocr_deploy_lag/);
  assert.match(script, /ocr_publisher_lag/);
  assert.match(script, /backup_copy_stale/);
  assert.match(script, /jingwei_llm_degraded/);
  assert.match(script, /SelfTest/);

  // Observe-only: never restarts, stops, or reconfigures anything on the host.
  assert.doesNotMatch(script, /Restart-Service|Start-Service|Stop-Service|Set-Service/i);
  assert.doesNotMatch(script, /systemctl\s+(restart|start|stop|enable|disable)/i);
  assert.doesNotMatch(script, /(shutdown\.exe|reboot\.exe|Restart-Computer)/i);
  // LLM detail strings are never read into the status snapshot.
  assert.doesNotMatch(script, /\['detail'\]|\.detail\b/);
  // Webhook URLs are never written to logs or status.
  assert.doesNotMatch(script, /Write-Output[^\n]*WebhookUrl|Out-File[^\n]*WebhookUrl/i);
});

test('black-box monitor parses and passes SelfTest when PowerShell is present', () => {
  const which = spawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (which.status !== 0) {
    return;
  }
  const escaped = scriptPath.replace(/'/g, "''");
  const parse = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `$t=$null; $e=$null; [System.Management.Automation.Language.Parser]::ParseFile('${escaped}',[ref]$t,[ref]$e) | Out-Null; if ($e) { $e | ForEach-Object { Write-Output $_.Message }; exit 1 } else { Write-Output 'PARSE_OK' }`,
    ],
    { encoding: 'utf8', timeout: 20000 },
  );
  assert.equal(parse.status, 0, parse.stdout + parse.stderr);
  assert.match(parse.stdout, /PARSE_OK/);

  const selfTest = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-SelfTest'],
    { encoding: 'utf8', timeout: 90000 },
  );
  assert.equal(selfTest.status, 0, selfTest.stdout + selfTest.stderr);
  assert.match(selfTest.stdout, /SELFTEST OK/);
  assert.doesNotMatch(selfTest.stdout, /SELFTEST FAIL/);
});
