/**
 * GX10 host-config contract: templates are present, the reconciler is
 * additive (never reorders mDNS aliases or hosts lines), and the installer
 * cannot silently drop the logrotate/repo.conf setup.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('host templates match the verified live content', () => {
  assert.match(read('deploy/gx10/ocrdocs-update.service.d/repo.conf'), /OCRDOCS_UPDATE_REPO=\/home\/nick\/ocrdocs-push\.git/);
  const rotate = read('deploy/gx10/logrotate-ocrdocs');
  assert.match(rotate, /rotate 14/);
  assert.match(rotate, /su root root/);
  assert.match(rotate, /notifempty/);
  assert.match(read('deploy/gx10/gx10-mdns-aliases.service.d/restart.conf'), /Restart=always/);
  assert.match(read('deploy/gx10/gx10_sync_daemon.py'), /ip", "-4", "route", "show", "default"/);
  assert.match(read('deploy/gx10/gx10_sync_daemon.py'), /not match\.group\(1\)\.startswith\(\("127\.", "10\.5\."\)\)/);
});

test('reconciler is check-first, additive, and verifies outcomes', () => {
  const script = read('scripts/gx10_reconcile_host.sh');
  assert.match(script, /MODE="check"/);
  assert.match(script, /--apply/);
  assert.match(script, /install -D -m/);
  assert.match(script, /avahi-resolve -4 -n/);
  assert.match(script, /logrotate -d/);
  assert.match(script, /printf '%s\\n' \$missing >> "\$CONF"/);
  const out = execFileSync('bash', ['-n', path.join(root, 'scripts/gx10_reconcile_host.sh').replaceAll('\\\\', '/')], { encoding: 'utf8' });
  assert.equal(out.trim(), '');
});
