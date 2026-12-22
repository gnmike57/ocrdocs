/**
 * Publisher safety contract test for scripts/publish_live.ps1.
 * Ensures the auto-publish path is fast-forward-only, main-only, runs gates in
 * a clean detached worktree, and never force-pushes. Also parses the script
 * with PowerShell when available.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scriptPath = path.join(project, 'scripts', 'publish_live.ps1');

test('publish_live.ps1 enforces fast-forward main-only clean-worktree gates', async () => {
  const script = await fs.promises.readFile(scriptPath, 'utf8');
  assert.match(script, /-DryRun/);
  assert.match(script, /-InstallTask/);
  assert.match(script, /OCRDocsLivePublisher/);
  assert.match(script, /worktree', 'add', '--detach'/);
  assert.match(script, /-ItemType Junction/);
  assert.match(script, /run', 'lint'/);
  assert.doesNotMatch(script, /run', 'build'/);
  assert.match(script, /run', 'test:deployment'/);
  assert.match(script, /test_ocrdocs_health_gate\.py/);
  assert.match(script, /durationMs/);
  assert.match(script, /Stopwatch/);
  assert.match(script, /startedAt/);
  assert.match(script, /completedAt/);
  assert.match(script, /1048576/);
  assert.match(script, /publish\.log\.1/);
  assert.doesNotMatch(script, /test_queue_image_cleanup\.py/);
  assert.match(script, /--basetemp/);
  assert.match(script, /Join-Path \$tmp '\.pytest-basetemp'/);
  assert.match(script, /gate-\{0\}\.log/);
  assert.match(script, /ls-remote/);
  assert.match(script, /merge-base', '--is-ancestor'/);
  assert.match(script, /@\('push', \$Remote, "\$\{head\}:refs\/heads\/\$Branch"\)/);
  assert.match(script, /refs\/heads\/\$Branch/);
  assert.doesNotMatch(script, /@\('push'[^\n]*--force/);
  assert.doesNotMatch(script, /git push .*--force/);
  assert.match(script, /OCRDocsLivePublisher/);

  const which = spawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (which.status === 0) {
    const escaped = scriptPath.replace(/'/g, "''");
    const parse = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$tokens=$null; $errors=$null; [System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors) | Out-Null; if ($errors) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 } else { Write-Output 'PARSE_OK' }`,
      ],
      { encoding: 'utf8', timeout: 20000 },
    );
    assert.equal(parse.status, 0, parse.stdout + parse.stderr);
    assert.match(parse.stdout, /PARSE_OK/);
  }
});

test('test:deployment wires the publisher contract; host updater keeps the build gate', async () => {
  const packageJson = JSON.parse(await fs.promises.readFile(path.join(project, 'package.json'), 'utf8'));
  assert.match(packageJson.scripts['test:deployment'], /tests\/deployment\/publishLiveContract\.test\.mjs/);
  const updater = await fs.promises.readFile(path.join(project, 'scripts', 'ocrdocs-auto-update.sh'), 'utf8');
  assert.match(updater, /npm --prefix .* run build/);
  assert.match(updater, /npm --prefix .* run lint/);
});
