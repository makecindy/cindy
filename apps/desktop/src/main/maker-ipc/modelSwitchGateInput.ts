import { lookupVerifiedContextWindow } from './contextOverflowRollover.js';

export function resolveModelSwitchWindows(input: {
  runtimeAgentKind: string;
  resolveRouteWindow: (agentKind: string, modelId: string, pid: string | null) => number | null;
  model: string;
  targetRouteProviderId: string | null | undefined;
  currentRuntimeModel: string | null | undefined;
  currentProviderId: string | null | undefined;
  piPreview: { windowVerified?: boolean; targetContextWindow?: number | null } | null | undefined;
  liveCurrentWindow: number | undefined;
}): { verifiedTargetWindow: number | null; verifiedCurrentWindow: number | undefined } {
  const {
    runtimeAgentKind, resolveRouteWindow, model, targetRouteProviderId,
    currentRuntimeModel, currentProviderId, piPreview, liveCurrentWindow,
  } = input;
  const catalogTargetWindow = lookupVerifiedContextWindow(
    resolveRouteWindow,
    model,
    targetRouteProviderId,
    runtimeAgentKind,
  );
  const verifiedTargetWindow =
    runtimeAgentKind === 'pi' && piPreview?.windowVerified === true &&
    typeof piPreview.targetContextWindow === 'number' && piPreview.targetContextWindow > 0
      ? catalogTargetWindow === null
        ? piPreview.targetContextWindow
        : Math.min(piPreview.targetContextWindow, catalogTargetWindow)
      : catalogTargetWindow;
  const catalogCurrentWindow =
    lookupVerifiedContextWindow(
      resolveRouteWindow,
      currentRuntimeModel,
      currentProviderId,
      runtimeAgentKind,
    ) ?? undefined;
  const verifiedCurrentWindow =
    runtimeAgentKind === 'pi'
      ? typeof liveCurrentWindow === 'number' &&
        Number.isFinite(liveCurrentWindow) &&
        liveCurrentWindow > 0
        ? liveCurrentWindow
        : undefined
      : catalogCurrentWindow;
  return { verifiedTargetWindow, verifiedCurrentWindow };
}

export function resolveFinalPiSwitchWindow(
  reportedWindow: number | undefined,
  catalogWindow: number | null,
  requireCatalogWindow: boolean,
): number | undefined {
  if (typeof reportedWindow !== 'number' || !Number.isFinite(reportedWindow) || reportedWindow <= 0 ||
      (requireCatalogWindow && catalogWindow === null)) return undefined;
  return catalogWindow === null ? reportedWindow : Math.min(reportedWindow, catalogWindow);
}

export function resolveModelSwitchContextTokens(
  runtimeStatus: { contextTokens?: number | null },
  liveContextTokens: number | undefined,
): { contextTokensKnown: boolean; contextTokens: number } {
  const persistedContextTokens =
    typeof runtimeStatus.contextTokens === 'number' &&
    Number.isFinite(runtimeStatus.contextTokens) &&
    runtimeStatus.contextTokens >= 0
      ? runtimeStatus.contextTokens
      : null;
  const verifiedLiveContextTokens =
    typeof liveContextTokens === 'number' && Number.isFinite(liveContextTokens)
      ? liveContextTokens
      : null;
  const liveUsageIsAuthoritative =
    verifiedLiveContextTokens !== null &&
    (verifiedLiveContextTokens > 0 || persistedContextTokens === 0);
  const contextTokensKnown = liveUsageIsAuthoritative || persistedContextTokens !== null;
  const contextTokens = liveUsageIsAuthoritative
    ? verifiedLiveContextTokens
    : (persistedContextTokens ?? 0);
  return { contextTokensKnown, contextTokens };
}

export function describeModelWindowGateFailure(input: {
  contextTokensKnown: boolean;
  verifiedCurrentWindow: number | undefined;
  targetContextWindow: number | undefined;
  runtimeAgentKind: string | null | undefined;
  model: string;
  targetRouteProviderId: string | null | undefined;
  rebuildLiveOrcaWorker: boolean;
  allowRuntimeTargetWindow?: boolean;
  missingCurrentCustomConnection?: boolean;
  piPreview: { action?: string; reason?: string } | null | undefined;
}): { category: string; detail: string } | null {
  if (input.runtimeAgentKind !== 'pi') return null;
  const route = input.targetRouteProviderId ? `${input.targetRouteProviderId}/${input.model}` : input.model;
  if (input.missingCurrentCustomConnection === true) {
    if (!input.targetContextWindow) {
      return { category: 'target-window-unverified', detail: `target model ${route} has no verified context window` };
    }
    if (input.rebuildLiveOrcaWorker) {
      return { category: 'orca-worker-rebuild', detail: 'a live Orca worker would have to be rebuilt' };
    }
    return null;
  }
  const missingChecks: { category: string; detail: string }[] = [];
  if (!input.contextTokensKnown) {
    missingChecks.push({ category: 'context-usage-unknown', detail: 'the task has no context usage reading' });
  }
  if (!input.verifiedCurrentWindow) {
    missingChecks.push({ category: 'current-window-unverified', detail: 'the current context window could not be verified' });
  }
  const canReadFinalWindow = missingChecks.length === 0 && input.allowRuntimeTargetWindow && !input.rebuildLiveOrcaWorker &&
    (input.piPreview?.action === 'hot' || input.piPreview?.action === 'refresh');
  if (!input.targetContextWindow && !canReadFinalWindow) {
    missingChecks.push({ category: 'target-window-unverified', detail: `target model ${route} has no verified context window` });
  }
  const firstMissingCheck = missingChecks[0];
  if (firstMissingCheck) {
    return { category: firstMissingCheck.category, detail: missingChecks.map(check => check.detail).join(', ') };
  }
  if (input.rebuildLiveOrcaWorker) {
    return { category: 'orca-worker-rebuild', detail: 'a live Orca worker would have to be rebuilt' };
  }
  const { action, reason } = input.piPreview ?? {};
  if (action === 'hot' || action === 'refresh') return null;
  if (action !== 'rebuild' && action !== 'unavailable') {
    return { category: 'pi-preview-missing', detail: `Pi reported neither a hot switch nor a refresh for ${route}` };
  }
  return { category: `pi-preview-${action}`, detail: reason ?? `Pi cannot switch to ${route}` };
}
