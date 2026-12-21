/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Resilience ladder logic tests (server/services/ocrFallbackDirector.ts).
 *
 * The director is pure by design, so these tests need no server, no worker, no
 * GPU and no network: they feed it snapshots and assert the escalation it
 * chooses. The guarantee under test is the one that fixes the measured
 * "queued forever" failure (STATE.md 2026-09-24): with no worker polling, a job
 * is never left without an action — it is escalated, or it ends as a visible
 * review item.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'fallback-director-tests');

async function loadDirector() {
  fs.mkdirSync(tempDir, { recursive: true });
  const outfile = path.join(tempDir, 'ocrFallbackDirector.mjs');
  await esbuild.build({
    entryPoints: [path.join(project, 'server', 'services', 'ocrFallbackDirector.ts')],
    bundle: true,
    write: true,
    outfile,
    format: 'esm',
    platform: 'node',
    packages: 'external',
  });
  return import(pathToFileURL(outfile).href);
}

const CONFIG = {
  enabled: true,
  workerSilenceSeconds: 90,
  localAfterSeconds: 20,
  cloudAfterSeconds: 600,
  reviewAfterSeconds: 1800,
  maxJobsPerCycle: 3,
  breakerThreshold: 3,
  breakerCooldownSeconds: 600,
};

const NOW = 1_700_000_000_000;
const job = (id, ageSeconds) => ({ id, documentId: `doc-${id}`, ageSeconds, attempts: 0 });
const snapshot = (overrides = {}) => ({
  now: NOW,
  workerPollAgeSeconds: 5,
  queuedJobs: [],
  cloudConfigured: false,
  ...overrides,
});
const kinds = (actions) => actions.map((a) => a.kind);

test('resilience ladder: escalation decisions', async (t) => {
  const { createOcrFallbackDirector } = await loadDirector();

  await t.test('a healthy worker or an empty queue needs no steering', () => {
    const director = createOcrFallbackDirector(CONFIG);
    assert.deepEqual(director.decide(snapshot({ queuedJobs: [job('a', 5000)] })), []);
    assert.deepEqual(director.decide(snapshot({ workerPollAgeSeconds: null, queuedJobs: [] })), []);
  });

  await t.test('a silent worker with queued jobs escalates to ensure-worker first', () => {
    const director = createOcrFallbackDirector(CONFIG);
    const actions = director.decide(snapshot({ workerPollAgeSeconds: null, queuedJobs: [job('a', 60)] }));
    assert.deepEqual(kinds(actions), ['ensure-worker']);
    // Too young for cloud or review: the job waits, but the worker is chased.
    assert.match(actions[0].reason, /no worker poll has ever been seen/);
  });

  await t.test('cloud is used only past its threshold, and only when configured', () => {
    const young = createOcrFallbackDirector(CONFIG);
    assert.deepEqual(
      kinds(young.decide(snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 300)], cloudConfigured: true }))),
      ['ensure-worker'],
    );

    const oldEnough = createOcrFallbackDirector(CONFIG);
    assert.deepEqual(
      kinds(
        oldEnough.decide(snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 700)], cloudConfigured: true })),
      ),
      ['ensure-worker', 'cloud-rescue'],
    );

    const notConfigured = createOcrFallbackDirector(CONFIG);
    assert.deepEqual(
      kinds(notConfigured.decide(snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 700)] }))),
      ['ensure-worker'],
    );
  });

  await t.test('local-ocr fallback is selected before cloud rescue when configured', () => {
    const director = createOcrFallbackDirector(CONFIG);
    const young = director.decide(
      snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 5)], localConfigured: true }),
    );
    assert.deepEqual(kinds(young), ['ensure-worker'], 'young job waits for the local-after threshold');

    const ready = director.decide(
      snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 60)], localConfigured: true }),
    );
    assert.deepEqual(kinds(ready), ['ensure-worker', 'local-ocr'], 'local fallback runs before cloud');

    const oldEnoughForCloud = createOcrFallbackDirector(CONFIG);
    const both = oldEnoughForCloud.decide(
      snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 700)], cloudConfigured: true, localConfigured: true }),
    );
    assert.deepEqual(kinds(both), ['ensure-worker', 'local-ocr', 'cloud-rescue']);
    assert.equal(both[1].documentId, 'doc-a');

    const disabledLocal = createOcrFallbackDirector(CONFIG);
    assert.deepEqual(
      kinds(disabledLocal.decide(snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 60)] }))),
      ['ensure-worker'],
      'without localConfigured the local rung is never selected',
    );
  });

  await t.test('local-ocr circuit breaker opens after repeated failures and recovers', () => {
    const director = createOcrFallbackDirector(CONFIG);
    const failing = snapshot({ workerPollAgeSeconds: 999, queuedJobs: [job('a', 60)], localConfigured: true });
    for (let i = 0; i < CONFIG.breakerThreshold; i += 1) director.recordOutcome('local-ocr', false);
    assert.deepEqual(kinds(director.decide(failing)), ['ensure-worker'], 'open breaker skips local-ocr');
    director.recordOutcome('local-ocr', true);
    assert.deepEqual(kinds(director.decide(failing)), ['ensure-worker', 'local-ocr']);
  });

  await t.test('the guarantee: a job past the review ceiling always becomes a terminal action', () => {
    const director = createOcrFallbackDirector(CONFIG);
    const actions = director.decide(snapshot({ workerPollAgeSeconds: null, queuedJobs: [job('a', 5000)] }));
    assert.deepEqual(kinds(actions), ['ensure-worker', 'mark-review']);
    const review = actions.find((a) => a.kind === 'mark-review');
    assert.equal(review.jobId, 'a');
    assert.equal(review.documentId, 'doc-a');
    assert.match(review.reason, /every fallback rung exhausted/);
  });

  await t.test('oldest jobs are handled first and the per-cycle cap is honoured', () => {
    const director = createOcrFallbackDirector(CONFIG);
    const actions = director.decide(
      snapshot({
        workerPollAgeSeconds: null,
        cloudConfigured: true,
        queuedJobs: [job('new', 700), job('oldest', 9000), job('middle', 5000), job('young', 10)],
      }),
    );
    const jobActions = actions.filter((a) => a.kind !== 'ensure-worker');
    assert.equal(jobActions.length, CONFIG.maxJobsPerCycle);
    assert.deepEqual(
      jobActions.map((a) => a.jobId),
      ['oldest', 'middle', 'new'],
    );
  });

  await t.test('circuit breaker opens after repeated failure and half-opens after the cooldown', () => {
    let clockMs = NOW;
    const director = createOcrFallbackDirector(CONFIG, () => clockMs);
    const failing = snapshot({ workerPollAgeSeconds: null, queuedJobs: [job('a', 700)], cloudConfigured: true });

    director.decide(failing);
    for (let i = 0; i < CONFIG.breakerThreshold; i += 1) {
      director.recordOutcome('cloud-rescue', false);
    }
    assert.deepEqual(
      kinds(director.decide(failing)),
      ['ensure-worker'],
      'cloud rung is skipped while its breaker is open',
    );

    clockMs += (CONFIG.breakerCooldownSeconds + 1) * 1000;
    assert.deepEqual(
      kinds(director.decide({ ...failing, now: clockMs })),
      ['ensure-worker', 'cloud-rescue'],
      'after the cooldown the cloud rung is allowed one probe again',
    );

    director.recordOutcome('cloud-rescue', true);
    assert.deepEqual(kinds(director.decide({ ...failing, now: clockMs })), ['ensure-worker', 'cloud-rescue']);
  });

  await t.test('a successful worker rescue resets its breaker', () => {
    const director = createOcrFallbackDirector(CONFIG);
    for (let i = 0; i < CONFIG.breakerThreshold - 1; i += 1) {
      director.recordOutcome('ensure-worker', false);
    }
    director.recordOutcome('ensure-worker', true);
    const state = director.state();
    assert.equal(state.tiers['ensure-worker'].failures, 0);
    assert.equal(state.tiers['ensure-worker'].successes, 1);
  });

  await t.test('disabled ladder never acts, and state() reports what it saw', () => {
    const director = createOcrFallbackDirector({ ...CONFIG, enabled: false });
    assert.deepEqual(director.decide(snapshot({ workerPollAgeSeconds: null, queuedJobs: [job('a', 9000)] })), []);
    assert.equal(director.state().enabled, false);

    const enabled = createOcrFallbackDirector(CONFIG);
    enabled.decide(snapshot({ workerPollAgeSeconds: null, queuedJobs: [job('a', 60)] }));
    const state = enabled.state();
    assert.equal(state.workerPresent, false);
    assert.equal(state.queuedJobs, 1);
    assert.ok(state.escalations >= 1);
    assert.equal(state.lastActions[0].kind, 'ensure-worker');
  });

  await t.test('decisions are deterministic for the same snapshot', () => {
    const director = createOcrFallbackDirector(CONFIG);
    const input = snapshot({ workerPollAgeSeconds: null, cloudConfigured: true, queuedJobs: [job('a', 9000)] });
    assert.deepEqual(director.decide(input), director.decide(input));
  });
});
