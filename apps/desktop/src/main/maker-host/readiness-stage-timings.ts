import type { BuiltinRefreshableProviderId } from '../../shared/providerModelRefresh.js';

export type ReadinessStage =
  | 'custom-mcp'
  | 'custom-providers'
  | 'codex-reset'
  | 'codex-prepare'
  | 'codex-environment-shutdown'
  | 'codex-environment-start'
  | 'codex-host-dispose'
  | 'codex-model-snapshot'
  | 'codex-model-backfill'
  | 'codex-host-acquire'
  | 'codex-host-start'
  | 'codex-model-list'
  | 'codex-models-apply'
  | 'model-discovery'
  | 'list-providers'
  | `provider-${BuiltinRefreshableProviderId}`
  | 'openai-chat-models'
  | 'openai-media-models'
  | 'xai-chat-models'
  | 'xai-media-models';

export type ReadinessStageOrigin = 'started' | 'joined' | 'queued-behind-earlier' | 'skipped';

export type ReadinessStageOutcome =
  | 'applied'
  | 'not-applied'
  | 'error'
  | 'skipped-unauthed'
  | 'skipped-has-models'
  | 'skipped-exhausted';

export interface ReadinessStageRecord {
  stage: ReadinessStage;
  atMs: number;
  ms: number;
  state: 'returned' | 'threw' | 'running';
  origin?: ReadinessStageOrigin;
  outcome?: ReadinessStageOutcome;
}

export interface ReadinessStageDetails<T> {
  origin?(): ReadinessStageOrigin | undefined;
  outcome?(result: T): ReadinessStageOutcome | undefined;
}

export type ReadinessStageObserver = <T>(
  stage: ReadinessStage,
  work: () => Promise<T>,
  details?: ReadinessStageDetails<T>,
) => Promise<T>;

export const unobservedStage: ReadinessStageObserver = (_stage, work) => work();

interface StageEntry {
  stage: ReadinessStage;
  from: number;
  to?: number;
  threw?: boolean;
  origin?(): ReadinessStageOrigin | undefined;
  outcome?: ReadinessStageOutcome;
}

export function createReadinessStageTimings(now: () => number = () => performance.now()): {
  observe: ReadinessStageObserver;
  snapshot(): ReadinessStageRecord[];
} {
  const startedAt = now();
  const entries: StageEntry[] = [];

  return {
    async observe(stage, work, details) {
      const entry: StageEntry = { stage, from: now(), origin: details?.origin };
      entries.push(entry);
      try {
        const result = await work();
        entry.outcome = details?.outcome?.(result);
        return result;
      } catch (error) {
        entry.threw = true;
        throw error;
      } finally {
        entry.to = now();
      }
    },
    snapshot() {
      const takenAt = now();
      return entries.map((entry) => {
        const origin = entry.origin?.();
        return {
          stage: entry.stage,
          atMs: Math.round(entry.from - startedAt),
          ms: Math.round((entry.to ?? takenAt) - entry.from),
          state: entry.to === undefined ? 'running' : entry.threw ? 'threw' : 'returned',
          ...(origin ? { origin } : {}),
          ...(entry.outcome ? { outcome: entry.outcome } : {}),
        };
      });
    },
  };
}
