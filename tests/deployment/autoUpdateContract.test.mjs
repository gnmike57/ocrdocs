import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

test('automatic GX10 updates are atomic, locked, and fail closed', async () => {
  const updater = await read('scripts/ocrdocs-auto-update.sh');
  assert.match(updater, /flock -n/);
  assert.match(updater, /BUILD_USER/);
  assert.match(updater, /run_as_builder/);
  assert.match(updater, /git archive/);
  assert.match(updater, /npm --prefix .* ci/);
  assert.match(updater, /npm --prefix .* run lint/);
  assert.match(updater, /npm --prefix .* run build/);
  assert.match(updater, /wait_for_health/);
  assert.match(updater, /restoring previous release/);
  assert.match(updater, /refresh_control_plane/);
  assert.match(updater, /bash -n/);
  assert.match(updater, /processing_jobs/);
  assert.match(updater, /refresh_lite_workers/);
  assert.match(updater, /database_backup/);
  assert.match(updater, /PREVIOUS_LINK/);
  assert.match(updater, /LAST_GOOD_LINK/);
  assert.match(updater, /last-failure\.json/);
  assert.match(updater, /current-run\.json/);
  assert.match(updater, /set_stage/);
  assert.match(updater, /write_failure/);
  assert.match(updater, /runStartedAt/);
  assert.match(updater, /exitCode/);
  assert.match(updater, /control-plane/);
  assert.match(updater, /-wal/);
  assert.match(updater, /-shm/);
  assert.match(updater, /0o600/);
  assert.match(updater, /DATA_ROOT\/\.env/);
  assert.doesNotMatch(updater, /DGX_WORKER_TOKEN\s*=\s*['"][^'"]+['"]/);
  const reconciler = await read('scripts/reconcile_verified_corpus.py');
  assert.match(reconciler, /integrity_check/);
  assert.match(reconciler, /--backup/);
  assert.match(reconciler, /verif/);
  assert.match(reconciler, /latest_extraction_id/);
  const liveAudit = await read('scripts/live_dom_audit.mjs');
  assert.match(liveAudit, /unassigned/);
  assert.match(liveAudit, /\/api\/medicare\/summary/);
  assert.match(liveAudit, /process\.exitCode/);
  const criticalAudit = await read('scripts/audit_critical_fields.py');
  assert.match(criticalAudit, /critical_field_audit/);
  assert.match(criticalAudit, /integrity_check/);
  assert.match(criticalAudit, /--backup/);
});

test('systemd timer, path unit, health gate, and installer use the release symlink', async () => {
  const [service, timer, pathUnit, installer, updater, healthGate] = await Promise.all([
    read('deploy/ocrdocs-update.service'),
    read('deploy/ocrdocs-update.timer'),
    read('deploy/ocrdocs-update.path'),
    read('scripts/install_ocrdocs_auto_update.sh'),
    read('scripts/ocrdocs-auto-update.sh'),
    read('scripts/ocrdocs_health_gate.py'),
  ]);
  assert.match(service, /ExecStart=\/usr\/local\/sbin\/ocrdocs-auto-update/);
  assert.match(timer, /OnUnitActiveSec=3min/);
  assert.match(timer, /RandomizedDelaySec=15s/);
  assert.match(timer, /AccuracySec=5s/);
  assert.match(timer, /Persistent=true/);
  assert.match(pathUnit, /PathChanged=\/home\/nick\/ocrdocs-push\.git\/refs\/heads/);
  assert.match(pathUnit, /Unit=ocrdocs-update\.service/);
  assert.match(installer, /ocrdocs-current/);
  assert.match(installer, /OCRDOCS_BUILD_USER/);
  assert.match(installer, /\/usr\/local\/sbin\/ocrdocs-health-gate/);
  assert.match(installer, /ocrdocs-update\.path/);
  assert.match(installer, /OCRDOCS_HEALTH_GATE_SCRIPT/);
  assert.match(installer, /\/etc\/logrotate\.d\/ocrdocs/);
  assert.match(installer, /systemctl enable --now ocrdocs-update\.timer ocrdocs-update\.path/);
  assert.doesNotMatch(installer, /Environment=OCRDOCS_QUEUE_WATCH=true/);
  assert.doesNotMatch(installer, /Environment=OCRDOCS_PURGE_UNVERIFIED=true/);
  assert.doesNotMatch(installer, /DGX_WORKER_TOKEN\s*=\s*['"][^'"]+['"]/);
  assert.match(updater, /HEALTH_GATE_SCRIPT/);
  assert.match(updater, /\/usr\/local\/sbin\/ocrdocs-health-gate/);
  assert.match(updater, /--mode deploy/);
  assert.match(updater, /refusing to rebuild the same commit/);
  assert.doesNotMatch(updater, /ocrdocs-watchdog/);
  assert.match(healthGate, /def evaluate_health/);
  assert.match(healthGate, /--expected-commit/);
});
