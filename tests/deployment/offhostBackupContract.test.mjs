/**
 * Off-host backup contract: daily task copies newest OCR + Jingwei backups,
 * verifies SHA-256, keeps 7, and feeds the monitor's manifest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = fs.readFileSync(path.join(root, 'scripts/gx10_offhost_backup.ps1'), 'utf8');

test('copies only SSH BatchMode with fixed commands', () => {
  assert.match(script, /ssh -o BatchMode=yes/);
  assert.match(script, /app-\*\.db/);
  assert.match(script, /data\/backups\/pg\/\*\.dump/);
});

test('verifies SHA-256 and keeps seven per service', () => {
  assert.match(script, /Get-StreamHash/);
  assert.match(script, /sha mismatch/);
  assert.match(script, /Select-Object -First \$KeepCount/);
  assert.match(script, /-Daily -At 4:10am/);
});

test('manifest matches the monitor contract and stays PHI-free', () => {
  assert.match(script, /\.gx10-backups/);
  assert.match(script, /manifest\.json/);
  assert.match(script, /entries = @\(\$Entries\)/);
  assert.match(script, /basename/);
  assert.doesNotMatch(script, /\b(?:patient|medicare|dateOfBirth)\b/i);
});
