import type { LocalModelRefreshPhaseSource } from '@cindy/maker-core';

export interface CodexBackfillDeps {
  hasCodexLogin(): Promise<boolean>;
  hasCodexModels(): boolean;
  isModelListStale?(): Promise<boolean>;
  refreshLive(observePhases?: LocalModelRefreshPhaseSource): Promise<boolean>;
  onApplied(): void;
  log: { info(msg: string): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

export type CodexBackfillOutcome =
  | 'skipped-unauthed'
  | 'skipped-has-models'
  | 'applied'
  | 'not-applied'
  | 'error'
  | 'skipped-exhausted';

export async function maybeBackfillCodexModels(deps: CodexBackfillDeps): Promise<CodexBackfillOutcome> {
  try {
    if (!(await deps.hasCodexLogin())) return 'skipped-unauthed';
    if (deps.hasCodexModels() && !(await deps.isModelListStale?.())) return 'skipped-has-models';
    const applied = await deps.refreshLive();
    if (applied) {
      deps.onApplied();
      deps.log.info('startup codex model backfill: live model/list applied');
      return 'applied';
    }
    deps.log.warn('startup codex model backfill: live model/list not applied');
    return 'not-applied';
  } catch (e) {
    deps.log.warn('startup codex model backfill threw', {
      error: e instanceof Error ? e.message : String(e),
    });
    return 'error';
  }
}

export const CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS = 3;

export interface CodexModelBackfillCoordinator {
  request(options?: {
    liveModelsApplied?: boolean;
    observePhases?: LocalModelRefreshPhaseSource;
  }): Promise<CodexBackfillOutcome>;
  reset(): void;
}

export function createCodexModelBackfillCoordinator(
  deps: CodexBackfillDeps,
  maxLiveAttempts = CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS,
): CodexModelBackfillCoordinator {
  let liveAttempts = 0;
  let inflight: Promise<CodexBackfillOutcome> | null = null;
  let generation = 0;
  let liveAppliedInGeneration = false;

  return {
    request({ liveModelsApplied = false, observePhases } = {}): Promise<CodexBackfillOutcome> {
      if (liveModelsApplied) liveAppliedInGeneration = true;
      if (liveAttempts >= maxLiveAttempts) return Promise.resolve('skipped-exhausted');
      if (inflight) return inflight;
      const startedAt = generation;
      const isModelListStale = deps.isModelListStale;
      const flight = maybeBackfillCodexModels({
        ...deps,
        ...(observePhases ? { refreshLive: () => deps.refreshLive(observePhases) } : {}),
        ...(isModelListStale
          ? {
              isModelListStale: async () => {
                if (liveAppliedInGeneration) return false;
                const stale = await isModelListStale();
                return stale && generation === startedAt && !liveAppliedInGeneration;
              },
            }
          : {}),
        onApplied: () => {
          if (generation !== startedAt) {
            deps.log.warn('codex model backfill result dropped: auth boundary changed mid-flight');
            return;
          }
          deps.onApplied();
        },
      })
        .then((outcome) => {
          if (generation !== startedAt) return outcome;
          if (outcome === 'not-applied' || outcome === 'error') liveAttempts += 1;
          if (outcome === 'applied') liveAppliedInGeneration = true;
          return outcome;
        })
        .finally(() => {
          if (inflight === flight) inflight = null;
        });
      inflight = flight;
      return flight;
    },
    reset(): void {
      liveAttempts = 0;
      liveAppliedInGeneration = false;
      generation += 1;
      inflight = null;
    },
  };
}
