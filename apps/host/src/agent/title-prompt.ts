import type { AgentEvent } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { generatePromptPredictionCore } from '../../../desktop/src/main/maker-ipc/promptPredictionCore.js';
import { createPromptRecommendationCore } from '../../../desktop/src/main/maker-ipc/promptRecommendationCore.js';
import { createWorkingStatusCore } from '../../../desktop/src/main/maker-ipc/workingStatusCore.js';
import { resolveSystemLocale } from '../../../desktop/src/shared/locale.js';
import type { HostAutoTitleDeps } from './auto-title.js';

export function createHostTitlePrompt(deps: HostAutoTitleDeps) {
  const generation = () => deps.profileHoldGeneration?.() ?? 0;
  const available = () => !isAppSessionBoundaryPending() && !deps.profileHoldReason();
  const scope = () => JSON.stringify([activeOwnerScopeKey(), getCurrentDbClientSnapshot()?.clientEpoch, generation()]);
  const stopped = new Map<string, string>();
  const isStopped = (id: string) => stopped.get(id) === activeOwnerScopeKey();

  const recommendations = createPromptRecommendationCore({
    ownerScope: scope, stopped: isStopped, drain: deps.drainHistories,
    async generate(params) {
      const owner = scope();
      const maker = deps.getMaker();
      const review = deps.getAutoReview();
      if (!maker || !review || !available()) return null;
      return generatePromptPredictionCore(params, {
        locale: deps.resolveLocale ?? (() => resolveSystemLocale(Intl.DateTimeFormat().resolvedOptions().locale)),
        models: () => review.settings.readAuxiliaryModelSettings().models,
        request: (prompt, options) => review.oneShot.requestUtilityText(maker, prompt, options),
        ownerScope: scope, current: () => available() && scope() === owner && deps.getMaker() === maker,
        stopped: isStopped,
      });
    },
  });
  const working = createWorkingStatusCore({
    getMaker: deps.getMaker, generation, minIntervalMs: 1_000, available: () => available() && !!deps.getAutoReview(),
    chain: () => JSON.stringify([scope(), deps.getAutoReview()?.chain.getEffectiveAuxiliaryModelChainSnapshot()]),
    request: (maker, prompt, options) => {
      const review = deps.getAutoReview();
      if (!review) throw new Error('Utility unavailable');
      return review.oneShot.requestUtilityText(maker, prompt, options);
    },
  });
  return {
    predict: (raw: unknown) => recommendations.predict(raw, { isSessionTurnPendingCompletion: deps.isSessionTurnPendingCompletion }),
    working,
    observe(event: { type?: string; sessionId?: string; event?: AgentEvent }) {
      const id = event.sessionId;
      if (!id) return;
      if (event.type === 'turn_stopped' || event.type === 'turn_stop_requested') stopped.set(id, activeOwnerScopeKey());
      else if (event.type === 'turn_stop_failed' || (event.event?.type === 'status' && event.event.turnScope !== 'background'
        && (event.event.data as { isRunning?: unknown } | null)?.isRunning === true)) stopped.delete(id);
    },
  };
}
