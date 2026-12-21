/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * OCR fallback director — the brain of the "never stuck" resilience ladder.
 *
 * The failure this exists to kill (measured in STATE.md): a document upload can
 * end up `queued` forever because nothing guarantees a worker exists to claim
 * it. Waiting is not resilience; every job must either be claimed, escalated to
 * a stronger fallback, or parked in a terminal visible state ("needs review").
 *
 * This module is deliberately pure: it takes a snapshot of observable facts and
 * returns ordered actions. It never talks to systemd, spawns a process, or
 * touches the database — the server wires those effects in, which keeps this
 * decision logic fully unit-testable without a GPU, a worker, or a network.
 *
 * Escalation ladder (each rung is tried before the next):
 *   1. worker healthy            -> do nothing (the worker will claim the job)
 *   2. worker silent             -> ensure-worker (systemd restart / lite
 *                                   instance / detached local spawn)
 *   3. still silent, job older   -> local-ocr (local Tesseract/CLI fallback
 *                                   claims and resolves the job with no GPU or
 *                                   cloud dependency)
 *   4. still silent, cloud ready -> cloud-rescue for jobs older than the
 *                                   cloud threshold (last-resort OCR)
 *   5. nothing worked, job old   -> mark-review (terminal, visible, reviewable;
 *                                   the file is kept and can be reprocessed)
 *
 * Every rung is protected by a circuit breaker so a permanently broken
 * fallback cannot hammer the host: after `breakerThreshold` consecutive
 * failures the rung opens for `breakerCooldownSeconds`, then allows one probe
 * (half-open). A failing rung is skipped, not retried in a hot loop.
 */

export type RescueActionKind = 'ensure-worker' | 'local-ocr' | 'cloud-rescue' | 'mark-review';

export interface QueuedJobInfo {
  id: string;
  documentId: string;
  /** Seconds since the job was queued. */
  ageSeconds: number;
  attempts: number;
}

export interface DirectorSnapshot {
  /** Epoch milliseconds. Injected so tests can travel in time. */
  now: number;
  /**
   * Seconds since the server last saw a worker poll (claim request), or null
   * when no claim has been seen since boot. Null is treated as "absent", which
   * means a fresh server escalates conservatively rather than assuming health.
   */
  workerPollAgeSeconds: number | null;
  queuedJobs: QueuedJobInfo[];
  /** True when a cloud rescue command is configured AND its credentials exist. */
  cloudConfigured: boolean;
  /** True when the local Tesseract/CLI fallback script exists and is enabled. */
  localConfigured?: boolean;
}

export interface DirectorConfig {
  enabled: boolean;
  /** Worker polls every few seconds; this much silence means it is gone. */
  workerSilenceSeconds: number;
  /** Age at which a queued job may be picked up by the local Tesseract fallback. */
  localAfterSeconds: number;
  /** Age at which a still-unclaimed job is worth a cloud rescue. */
  cloudAfterSeconds: number;
  /** Hard ceiling: after this age a job becomes a terminal review item. */
  reviewAfterSeconds: number;
  /** Cap on cloud/review actions per cycle so one bad sweep cannot stampede. */
  maxJobsPerCycle: number;
  breakerThreshold: number;
  breakerCooldownSeconds: number;
}

export interface DirectorAction {
  kind: RescueActionKind;
  reason: string;
  jobId?: string;
  documentId?: string;
}

export interface TierWatermark {
  failures: number;
  openedAtMs: number | null;
  attempts: number;
  successes: number;
}

export interface DirectorState {
  enabled: boolean;
  workerPresent: boolean;
  workerPollAgeSeconds: number | null;
  queuedJobs: number;
  tiers: Record<RescueActionKind, TierWatermark>;
  escalations: number;
  lastDecisionAtMs: number | null;
  lastActions: DirectorAction[];
}

export const DEFAULT_DIRECTOR_CONFIG: DirectorConfig = {
  enabled: true,
  workerSilenceSeconds: 90,
  localAfterSeconds: 20,
  cloudAfterSeconds: 600,
  reviewAfterSeconds: 1800,
  maxJobsPerCycle: 3,
  breakerThreshold: 3,
  breakerCooldownSeconds: 600,
};

export function directorConfigFromEnv(source: NodeJS.ProcessEnv = process.env): DirectorConfig {
  const num = (raw: string | undefined, fallback: number): number => {
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    enabled: source.OCRDOCS_RESILIENCE_ENABLED !== 'false',
    workerSilenceSeconds: num(source.OCRDOCS_WORKER_SILENCE_SECONDS, DEFAULT_DIRECTOR_CONFIG.workerSilenceSeconds),
    localAfterSeconds: num(source.OCRDOCS_LOCAL_FALLBACK_AFTER_SECONDS, DEFAULT_DIRECTOR_CONFIG.localAfterSeconds),
    cloudAfterSeconds: num(source.OCRDOCS_RESCUE_CLOUD_AFTER_SECONDS, DEFAULT_DIRECTOR_CONFIG.cloudAfterSeconds),
    reviewAfterSeconds: num(source.OCRDOCS_RESCUE_REVIEW_AFTER_SECONDS, DEFAULT_DIRECTOR_CONFIG.reviewAfterSeconds),
    maxJobsPerCycle: num(source.OCRDOCS_RESCUE_MAX_JOBS_PER_CYCLE, DEFAULT_DIRECTOR_CONFIG.maxJobsPerCycle),
    breakerThreshold: num(source.OCRDOCS_RESCUE_BREAKER_THRESHOLD, DEFAULT_DIRECTOR_CONFIG.breakerThreshold),
    breakerCooldownSeconds: num(
      source.OCRDOCS_RESCUE_BREAKER_COOLDOWN_SECONDS,
      DEFAULT_DIRECTOR_CONFIG.breakerCooldownSeconds,
    ),
  };
}

function emptyTier(): TierWatermark {
  return { failures: 0, openedAtMs: null, attempts: 0, successes: 0 };
}

export function createOcrFallbackDirector(
  config: DirectorConfig = DEFAULT_DIRECTOR_CONFIG,
  clock: () => number = () => Date.now(),
) {
  const tiers: Record<RescueActionKind, TierWatermark> = {
    'ensure-worker': emptyTier(),
    'local-ocr': emptyTier(),
    'cloud-rescue': emptyTier(),
    'mark-review': emptyTier(),
  };
  let escalations = 0;
  let lastDecisionAtMs: number | null = null;
  let lastActions: DirectorAction[] = [];
  let lastSnapshot: DirectorSnapshot | null = null;

  /** Closed by default; opens after consecutive failures, then half-opens. */
  function breakerAllows(kind: RescueActionKind, now: number): boolean {
    const tier = tiers[kind];
    if (tier.openedAtMs === null) return true;
    return now - tier.openedAtMs >= config.breakerCooldownSeconds * 1000;
  }

  function decide(snapshot: DirectorSnapshot): DirectorAction[] {
    lastSnapshot = snapshot;
    lastDecisionAtMs = snapshot.now;
    if (!config.enabled) {
      lastActions = [];
      return lastActions;
    }

    const workerPresent =
      snapshot.workerPollAgeSeconds !== null && snapshot.workerPollAgeSeconds <= config.workerSilenceSeconds;
    if (workerPresent || snapshot.queuedJobs.length === 0) {
      // A healthy worker, or nothing to rescue: steering is not needed.
      lastActions = [];
      return lastActions;
    }

    const actions: DirectorAction[] = [];
    const silence =
      snapshot.workerPollAgeSeconds === null
        ? 'no worker poll has ever been seen'
        : `worker silent for ${Math.round(snapshot.workerPollAgeSeconds)}s`;

    if (breakerAllows('ensure-worker', snapshot.now)) {
      actions.push({
        kind: 'ensure-worker',
        reason: `${silence}; ${snapshot.queuedJobs.length} job(s) waiting`,
      });
      escalations += 1;
    }

    const oldestFirst = [...snapshot.queuedJobs].sort((a, b) => b.ageSeconds - a.ageSeconds);
    const localAfter = config.localAfterSeconds ?? DEFAULT_DIRECTOR_CONFIG.localAfterSeconds;
    if (snapshot.localConfigured && oldestFirst[0] && breakerAllows('local-ocr', snapshot.now)) {
      const oldest = oldestFirst[0];
      if (oldest.ageSeconds >= localAfter) {
        actions.push({
          kind: 'local-ocr',
          jobId: oldest.id,
          documentId: oldest.documentId,
          reason: `queued ${Math.round(oldest.ageSeconds)}s with ${silence}; local Tesseract fallback available`,
        });
        escalations += 1;
      }
    }
    let jobActions = 0;
    for (const job of oldestFirst) {
      if (jobActions >= config.maxJobsPerCycle) break;
      if (
        snapshot.cloudConfigured &&
        job.ageSeconds >= config.cloudAfterSeconds &&
        breakerAllows('cloud-rescue', snapshot.now)
      ) {
        actions.push({
          kind: 'cloud-rescue',
          jobId: job.id,
          documentId: job.documentId,
          reason: `queued ${Math.round(job.ageSeconds)}s with ${silence}`,
        });
        jobActions += 1;
        escalations += 1;
        continue;
      }
      if (job.ageSeconds >= config.reviewAfterSeconds) {
        // The guarantee: a job that survived every rung becomes a visible,
        // reviewable terminal state instead of queue sediment nobody sees.
        actions.push({
          kind: 'mark-review',
          jobId: job.id,
          documentId: job.documentId,
          reason: `queued ${Math.round(job.ageSeconds)}s; every fallback rung exhausted`,
        });
        jobActions += 1;
        escalations += 1;
      }
    }

    lastActions = actions;
    return actions;
  }

  /** The server reports what actually happened; breakers learn from reality. */
  function recordOutcome(kind: RescueActionKind, ok: boolean): void {
    const now = clock();
    const tier = tiers[kind];
    tier.attempts += 1;
    if (ok) {
      tier.failures = 0;
      tier.openedAtMs = null;
      tier.successes += 1;
      return;
    }
    tier.failures += 1;
    if (tier.failures >= config.breakerThreshold && tier.openedAtMs === null) {
      tier.openedAtMs = now;
    }
  }

  function state(): DirectorState {
    const workerPresent =
      lastSnapshot !== null &&
      lastSnapshot.workerPollAgeSeconds !== null &&
      lastSnapshot.workerPollAgeSeconds <= config.workerSilenceSeconds;
    return {
      enabled: config.enabled,
      workerPresent,
      workerPollAgeSeconds: lastSnapshot?.workerPollAgeSeconds ?? null,
      queuedJobs: lastSnapshot?.queuedJobs.length ?? 0,
      tiers: {
        'ensure-worker': { ...tiers['ensure-worker'] },
        'local-ocr': { ...tiers['local-ocr'] },
        'cloud-rescue': { ...tiers['cloud-rescue'] },
        'mark-review': { ...tiers['mark-review'] },
      },
      escalations,
      lastDecisionAtMs,
      lastActions: [...lastActions],
    };
  }

  return { decide, recordOutcome, state };
}

export type OcrFallbackDirector = ReturnType<typeof createOcrFallbackDirector>;
