import type { LocalModelRefreshPhase, LocalModelRefreshPhaseSource } from '@cindy/maker-core';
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
  | 'model-discovery'
  | 'list-providers'
  | `provider-${BuiltinRefreshableProviderId}`
  | 'openai-chat-models'
  | 'openai-media-models'
  | 'xai-chat-models'
  | 'xai-media-models';

export type CodexRefreshParentStage = Extract<
  ReadinessStage,
  'codex-model-backfill' | 'openai-chat-models'
>;

export type ReadinessStageOrigin = 'started' | 'joined' | 'queued-behind-earlier' | 'skipped';

export type ReadinessStageOutcome =
  | 'applied'
  | 'not-applied'
  | 'error'
  | 'skipped-unauthed'
  | 'skipped-has-models'
  | 'skipped-exhausted';

export interface ReadinessStageRecord {
  stage: ReadinessStage | LocalModelRefreshPhase;
  parent?: CodexRefreshParentStage;
  refresh?: number;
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
  work: (phases?: LocalModelRefreshPhaseSource) => Promise<T>,
  details?: ReadinessStageDetails<T>,
) => Promise<T>;

export const unobservedStage: ReadinessStageObserver = (_stage, work) => work();

const isCodexRefreshParent = (stage: ReadinessStage): stage is CodexRefreshParentStage =>
  stage === 'codex-model-backfill' || stage === 'openai-chat-models';

interface StageEntry {
  stage: ReadinessStageRecord['stage'];
  parent?: CodexRefreshParentStage;
  refresh?: number;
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
  let refreshCount = 0;

  const track = async <T>(
    entry: StageEntry,
    work: () => T | Promise<T>,
    outcome?: ReadinessStageDetails<T>['outcome'],
  ): Promise<T> => {
    entries.push(entry);
    try {
      const result = await work();
      entry.outcome = outcome?.(result);
      return result;
    } catch (error) {
      entry.threw = true;
      throw error;
    } finally {
      entry.to = now();
    }
  };

  const phasesUnder = (parent: CodexRefreshParentStage): LocalModelRefreshPhaseSource => () => {
    refreshCount += 1;
    const refresh = refreshCount;
    return (phase, work) => track({ stage: phase, parent, refresh, from: now() }, work);
  };

  return {
    observe: (stage, work, details) => track(
      { stage, from: now(), origin: details?.origin },
      () => work(isCodexRefreshParent(stage) ? phasesUnder(stage) : undefined),
      details?.outcome,
    ),
    snapshot() {
      const takenAt = now();
      return entries.map((entry) => {
        const origin = entry.origin?.();
        return {
          stage: entry.stage,
          ...(entry.parent ? { parent: entry.parent, refresh: entry.refresh } : {}),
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
