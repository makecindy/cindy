import { modelSwitchPreservesContextWindow } from '../../shared/modelSwitchAssessment.js';
import {
  DEFAULT_MODEL_GROUP_TIER,
  DEFAULT_PROMPT_CACHE_TTL_MS,
  findModelGroupRoute,
  isAutoModelGroupId,
  MODEL_GROUP_REVISIT_CONTEXT_SHARE,
  MODEL_GROUP_REVISIT_IDLE_MS,
  modelGroupAutoSwitchFor,
  modelGroupCandidateAccountId,
  modelGroupCandidateBaseKey,
  modelGroupCandidateKey,
  modelGroupUsesAlignment,
  promptCacheTtlMsForProvider,
  type ModelGroupAgentKind,
  type ModelGroupAppliedException,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSelection,
  type ModelGroupTier,
  type ModelGroupTraceWhy,
} from '../../shared/modelGroups.js';
import {
  candidateReservePercent,
  modelGroupCandidateHasQuota,
  modelGroupHeadroom,
  pickModelGroupCandidate,
  quotaBelowReserve,
  type ModelGroupCandidateFacts,
  type ModelGroupCandidateFactsOptions,
  type ModelGroupPick,
} from './pick.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import { modelGroupAlignmentExpired, modelGroupAlignmentFitsContext, modelGroupFitsContext } from './alignmentCore.js';
import { isModelGroupRecoverySource, isSameEngine, pickRecoveryCandidate, recoveryContext } from './recoveryPick.js';
import type { ModelGroupSourceStatusQuery } from './sourceStatus.js';
import type {
  ModelGroupPendingAlignment,
  ModelGroupPreflightFallback,
  ModelGroupSessionBinding,
} from './sessionBindings.js';

export type ModelGroupTurnSwitchCause =
  | 'preflight-unavailable'
  | 'preflight-failback'
  | 'source-disabled'
  | 'image-input'
  | 'cache-expired'
  | 'alignment';

export interface ModelGroupTurnSwitchNoteDetail {
  source: string;
  destination?: string;
  usesCredits?: true;
  disabledModel?: true;
}

export interface ModelGroupTurnCurrentRoute {
  source?: string | null;
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  remoteHostId?: string | null;
  readOnlyLocal?: boolean;
  sdkSessionId?: string | null;
  lastTurnEndedAt?: number | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
}

export interface ModelGroupTurnContext {
  hasImages?: boolean;
  autoResume?: boolean;
  scheduled?: boolean;
  overrideSelection?: ModelGroupSelection | null;
  excludedCandidateKeys?: ReadonlySet<string>;
  forceCurrentUnavailable?: boolean;
  hardDisabledOnly?: boolean;
}

export interface ModelGroupTurnDecisionKeep {
  action: 'keep';
  reason: 'unbound' | 'excluded-source' | 'route-missing' | 'auto-switch-off' | 'cache-warm' | 'current-optimal' | 'no-alternative';
}

export interface ModelGroupTurnDecisionSwitch {
  action: 'switch';
  cause: ModelGroupTurnSwitchCause;
  alignment?: ModelGroupPendingAlignment;
  preflightFallback?: ModelGroupPreflightFallback;
  selection: ModelGroupSelection;
  groupName: string;
  fromLabel: string;
  toLabel: string;
  fromSource?: string;
  toSource?: string;
  usesCredits?: true;
  disabledModel?: true;
  decisionId?: string;
  target: {
    agentKind: ModelGroupAgentKind;
    providerId: string;
    model: string;
    agentDeviceId: string | null;
    accountId?: string;
    effort?: string;
    fastMode?: true | 'ultrafast';
  };
  crossEngine: boolean;
  crossLocation: boolean;
  crossAccount?: boolean;
  requiresHandoffForWindow?: boolean;
  currentBelowReserve?: true;
}

export interface ModelGroupTurnDecisionBlock {
  action: 'block';
  reason: 'below-reserve';
  groupName: string;
  reasons: ModelGroupTraceWhy[];
}

export type ModelGroupTurnDecision =
  | ModelGroupTurnDecisionKeep
  | ModelGroupTurnDecisionSwitch
  | ModelGroupTurnDecisionBlock;

export interface ModelGroupStatefulPickInput {
  selection: ModelGroupSelection;
  groupName: string;
  via: readonly ModelGroupAppliedException[];
  route: ModelGroupRoute;
  facts: readonly ModelGroupCandidateFacts[];
  needsImage: boolean;
  context?: ModelGroupResolveRequest['context'];
}

export interface ModelGroupStatefulPick {
  pick: ModelGroupPick;
  decisionId?: string;
}

export interface ModelGroupTurnRoutingDeps {
  clearAlignment?(sessionId: string, expected: ModelGroupPendingAlignment): void;
  readBinding(sessionId: string): Promise<ModelGroupSessionBinding | null> | ModelGroupSessionBinding | null;
  readTaskAccount?(sessionId: string, providerId: string, nativeSessionId?: string | null): string | undefined;
  sourceStatus?: ModelGroupSourceStatusQuery;
  config(boundSource?: ModelGroupTurnCurrentRoute): ModelGroupsConfig | Promise<ModelGroupsConfig>;
  augmentFailoverRoute?(route: ModelGroupRoute, config: ModelGroupsConfig): import('./sourceRoutes.js').SameAccountFailoverExpansion;
  candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: ModelGroupCandidateFactsOptions,
  ): Promise<ModelGroupCandidateFacts[]>;
  pickWithRouteState?(input: ModelGroupStatefulPickInput): Promise<ModelGroupStatefulPick>;
  now(): number;
}

function isLimitedInTrace(traceEntry: { state: string; why: string; limitedUntilMs?: number | null } | undefined): boolean {
  if (!traceEntry) return false;
  return traceEntry.why === 'limited' || ('limitedUntilMs' in traceEntry && traceEntry.limitedUntilMs !== undefined);
}

function isBelowReserveInTrace(traceEntry: { state: string; why: string } | undefined): boolean {
  return traceEntry?.state === 'skipped' && traceEntry.why === 'belowReserve';
}

const ORDER_TIER_RANK: Record<ModelGroupTier, number> = {
  primary: 0,
  secondary: 1,
  fallback: 2,
};

function isStrictlyPreferredInOrder(
  originCandidate: ModelGroupCandidate,
  originIdx: number,
  currentCandidate: ModelGroupCandidate,
  currentIdx: number,
): boolean {
  const originTier = ORDER_TIER_RANK[(originCandidate.via ?? originCandidate).tier ?? DEFAULT_MODEL_GROUP_TIER];
  const currentTier = ORDER_TIER_RANK[(currentCandidate.via ?? currentCandidate).tier ?? DEFAULT_MODEL_GROUP_TIER];
  if (originTier !== currentTier) return originTier < currentTier;
  return originIdx < currentIdx;
}

export async function evaluateModelGroupBeforeSend(
  deps: ModelGroupTurnRoutingDeps,
  sessionId: string,
  current: ModelGroupTurnCurrentRoute,
  turn: ModelGroupTurnContext = {},
): Promise<ModelGroupTurnDecision> {
  if (!isModelGroupRecoverySource(current.source)) {
    return { action: 'keep', reason: 'excluded-source' };
  }
  const currentLocation = current.agentDeviceId || undefined;
  const currentBaseKey = modelGroupCandidateKey({
    agentKind: current.agentKind,
    providerId: current.providerId,
    model: current.model,
    agentDeviceId: currentLocation,
  });

  const storedBinding = await deps.readBinding(sessionId);
  const bindingActive = !!storedBinding && modelGroupCandidateBaseKey(storedBinding.pickedKey) === currentBaseKey;
  const recordedAccountId = bindingActive ? modelGroupCandidateAccountId(storedBinding.pickedKey) : undefined;
  const nativeSessionId = current.agentKind === 'acp' && !currentLocation && !current.remoteHostId && !current.readOnlyLocal
    ? current.sdkSessionId : undefined;
  const currentAccountId = recordedAccountId && !currentLocation
    ? deps.readTaskAccount?.(sessionId, current.providerId, nativeSessionId) ?? recordedAccountId
    : recordedAccountId;
  const currentKey = bindingActive
    ? modelGroupCandidateKey({
      agentKind: current.agentKind,
      providerId: current.providerId,
      model: current.model,
      agentDeviceId: currentLocation,
      accountId: currentAccountId,
    })
    : currentBaseKey;
  const selection = bindingActive ? storedBinding.selection : (turn.overrideSelection ?? null);
  if (!selection) {
    return { action: 'keep', reason: 'unbound' };
  }

  const now = deps.now();
  const config = await deps.config(bindingActive && !current.remoteHostId && !current.readOnlyLocal ? current : undefined);
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome === 'missing') {
    if (bindingActive && storedBinding.alignment) deps.clearAlignment?.(sessionId, storedBinding.alignment);
    return { action: 'keep', reason: 'route-missing' };
  }

  const autoSwitchOn = modelGroupAutoSwitchFor(config, selection);
  const sshHostId = current.remoteHostId || undefined;
  const sourceStatus = sshHostId || current.readOnlyLocal ? undefined : deps.sourceStatus;
  const currentStatus = bindingActive ? sourceStatus?.(current) : undefined;
  const hard = currentStatus?.kind === 'disabled';
  if (turn.hardDisabledOnly && !hard) return { action: 'keep', reason: 'current-optimal' };
  const augmented = !sshHostId && !current.readOnlyLocal && deps.augmentFailoverRoute
    ? deps.augmentFailoverRoute(target.route, config)
    : { route: target.route, failoverCovers: undefined };
  const route: ModelGroupRoute = sshHostId || current.readOnlyLocal
    ? {
        ...augmented.route,
        candidates: augmented.route.candidates.map((c) => (c.agentDeviceId || c.agentKind === 'acp' ? { ...c, off: true } : c)),
      }
    : augmented.route;

  const hasRunNativeThread = !!current.sdkSessionId && Number.isFinite(current.lastTurnEndedAt)
    && (current.lastTurnEndedAt ?? 0) > 0;
  const alignmentRoute = !sshHostId && !current.readOnlyLocal && !selection.deviceId && modelGroupUsesAlignment(route.strategy);
  const continuingSourceKey = hasRunNativeThread || (alignmentRoute && currentLocation) ? currentKey : undefined;
  const context = recoveryContext(bindingActive ? storedBinding : null, current, turn);
  const boundCandidate = bindingActive && !currentLocation && !sshHostId && route.candidates.find((candidate) =>
    !candidate.accountId && modelGroupCandidateKey(candidate) === currentKey && candidateReservePercent(route, candidate) > 0);
  const boundQuotaAccount = boundCandidate ? deps.readTaskAccount?.(sessionId, current.providerId) : undefined;
  const inspected = await deps.candidateFacts(
    route,
    context,
    {
      ...(sshHostId ? { sshHostId } : {}),
      cachedQuota: true,
      continuingSourceKey,
      ...(boundQuotaAccount ? { boundQuotaSource: { key: currentKey, accountId: boundQuotaAccount } } : {}),
      ...(augmented.failoverCovers?.size ? { failoverCovers: augmented.failoverCovers } : {}),
    },
  );

  const candidateFacts = inspected.map((fact, idx) =>
    sourceStatus?.(route.candidates[idx]).kind === 'disabled' ? { ...fact, available: false } : fact);
  const currentIdx = route.candidates.findIndex((c) => modelGroupCandidateKey(c) === currentKey);
  const currentFact = candidateFacts[currentIdx];
  const taskWindow = current.contextWindow;
  const currentWindow = typeof taskWindow === 'number' && Number.isFinite(taskWindow) && taskWindow > 0
    ? taskWindow
    : currentFact?.contextWindow;
  const contextTokens = typeof current.contextTokens === 'number' && Number.isFinite(current.contextTokens) && current.contextTokens > 0
    ? current.contextTokens
    : 0;
  const facts = hasRunNativeThread && contextTokens === 0
    ? candidateFacts.map((fact, idx) => {
      const candidate = route.candidates[idx];
      if (idx === currentIdx || !isSameEngine(candidate, current)
        || (candidate.agentDeviceId || undefined) !== currentLocation
        || (candidate.providerId === current.providerId && (candidate.accountId ?? null) !== (currentAccountId ?? null))) {
        return fact;
      }
      return modelSwitchPreservesContextWindow(currentWindow, fact.contextWindow) ? fact : { ...fact, available: false };
    })
    : candidateFacts;

  const fullPick = pickModelGroupCandidate(route, facts, {
    now,
    lastPickedKey: currentKey,
    needsImage: false,
    context,
  });

  const currentCandidate = currentIdx >= 0 ? route.candidates[currentIdx] : undefined;
  const currentTrace = currentIdx >= 0 ? fullPick.trace[currentIdx] : undefined;

  const hoursRedirected = target.via.some((e) => e.type === 'hours');
  const currentInRoute = currentIdx >= 0;
  const currentReservePercent = currentCandidate ? candidateReservePercent(route, currentCandidate) : 0;
  const currentBelowReserve = currentInRoute && (
    isBelowReserveInTrace(currentTrace)
    || quotaBelowReserve(currentFact?.windows, currentFact?.inner, currentReservePercent, now).hit
  );
  const nativeAccountMismatch = !!nativeSessionId && currentAccountId !== recordedAccountId;
  const currentCooling = currentInRoute
    && typeof currentFact?.coolingUntilMs === 'number'
    && currentFact.coolingUntilMs > now;
  const hasHealthyAlternative = currentCooling && route.candidates.some((c, idx) => {
    if (idx === currentIdx || c.off) return false;
    const key = modelGroupCandidateKey(c);
    if (turn.excludedCandidateKeys?.has(key)) return false;
    const fact = facts[idx];
    if (!fact || fact.available !== true) return false;
    if (typeof fact.coolingUntilMs === 'number' && fact.coolingUntilMs > now) return false;
    return !isLimitedInTrace(fullPick.trace[idx]) && !isBelowReserveInTrace(fullPick.trace[idx]);
  });
  const currentUnavailable = turn.forceCurrentUnavailable === true || nativeAccountMismatch
    ? true
    : currentInRoute
      ? (currentCandidate?.off === true || currentFact?.available !== true || isLimitedInTrace(currentTrace) || currentBelowReserve || hasHealthyAlternative)
      : !hoursRedirected;

  const triggerUnavailable = autoSwitchOn && currentUnavailable;

  const hasUsableVision = route.candidates.some((c, idx) =>
    !c.off
    && facts[idx]?.available === true
    && facts[idx]?.acceptsImage === true
    && !isLimitedInTrace(fullPick.trace[idx])
    && !isBelowReserveInTrace(fullPick.trace[idx]),
  );
  const triggerImage = turn.hasImages === true
    && currentFact?.acceptsImage === false
    && hasUsableVision;

  const cacheTtlMs = promptCacheTtlMsForProvider({
    type: currentFact?.providerType ?? null,
    id: current.providerId,
    model: current.model,
  }) || DEFAULT_PROMPT_CACHE_TTL_MS;
  const leftByHours = hoursRedirected && !currentInRoute;
  const idleMs = !turn.autoResume
    && typeof current.lastTurnEndedAt === 'number'
    && Number.isFinite(current.lastTurnEndedAt)
    && current.lastTurnEndedAt > 0
    ? now - current.lastTurnEndedAt
    : null;
  const staleAndHeavy = idleMs !== null
    && idleMs >= Math.max(cacheTtlMs, MODEL_GROUP_REVISIT_IDLE_MS)
    && !!currentFact?.contextWindow && currentFact.contextWindow > 0
    && contextTokens >= currentFact.contextWindow * MODEL_GROUP_REVISIT_CONTEXT_SHARE;
  const cacheExpired = staleAndHeavy || (leftByHours && idleMs !== null && idleMs >= cacheTtlMs);

  const usablePick = (pick: ReturnType<typeof pickModelGroupCandidate>) =>
    pick.index !== null
      && !('limitedUntilMs' in pick.trace[pick.index])
      && !isBelowReserveInTrace(pick.trace[pick.index])
      ? pick : null;

  const makeFilteredRoute = (predicate: (c: ModelGroupCandidate, index: number) => boolean): ModelGroupRoute => ({
    ...route,
    candidates: route.candidates.map((c, idx) => (predicate(c, idx) ? c : { ...c, off: true })),
  });

  const fitsContext = (idx: number): boolean => modelGroupFitsContext(contextTokens, facts[idx]?.contextWindow);

  const excludedCandidateKeys = turn.excludedCandidateKeys;
  const fromLabel = currentTrace
    ? `${currentTrace.modelName} · ${currentTrace.sourceName}`
    : `${current.model} · ${current.providerId}`;

  const switchTo = (
    cause: ModelGroupTurnSwitchCause,
    picked: ReturnType<typeof pickModelGroupCandidate>,
    extra: Pick<ModelGroupTurnDecisionSwitch, 'fromSource' | 'decisionId' | 'disabledModel'> = {},
  ): ModelGroupTurnDecision => {
    if (picked.index === null) return { action: 'keep', reason: 'no-alternative' };
    const chosen = route.candidates[picked.index];
    if (modelGroupCandidateKey(chosen) === currentKey) {
      return { action: 'keep', reason: 'current-optimal' };
    }
    const chosenFact = facts[picked.index];
    const chosenTrace = picked.trace[picked.index];
    const crossLocation = (chosen.agentDeviceId || undefined) !== currentLocation;
    const crossAccount = !crossLocation && chosen.providerId === current.providerId
      && (chosen.accountId ?? null) !== (currentAccountId ?? null)
      && Boolean(chosen.accountId || currentAccountId);
    const requiresHandoffForWindow = !fitsContext(picked.index);
    const chosenKey = modelGroupCandidateKey(chosen);
    let preflightFallback: ModelGroupPreflightFallback | undefined;
    if (
      cause === 'preflight-unavailable'
      && route.strategy === 'order'
      && autoSwitchOn
      && bindingActive
      && !storedBinding?.manualChoiceRevision
      && !turn.scheduled
      && !turn.forceCurrentUnavailable
      && !nativeAccountMismatch
    ) {
      const existingOrigin = storedBinding?.preflightFallback?.originKey;
      const originKey = existingOrigin && existingOrigin !== currentKey ? existingOrigin : currentKey;
      const originIdx = route.candidates.findIndex((c) => modelGroupCandidateKey(c) === originKey);
      if (
        originKey !== chosenKey
        && originIdx >= 0
        && isStrictlyPreferredInOrder(route.candidates[originIdx], originIdx, chosen, picked.index)
      ) {
        preflightFallback = { originKey, at: now, cause: 'preflight-unavailable' };
      }
    }
    return {
      action: 'switch',
      cause,
      ...(preflightFallback ? { preflightFallback } : {}),
      selection,
      groupName: target.groupName,
      fromLabel,
      toLabel: `${chosenTrace.modelName} · ${chosenTrace.sourceName}`,
      ...(extra.fromSource ? { fromSource: extra.fromSource } : {}),
      ...(extra.disabledModel ? { disabledModel: true } : {}),
      ...(chosenTrace.why === 'creditsFallback' ? { usesCredits: true } : {}),
      ...(extra.decisionId ? { decisionId: extra.decisionId } : {}),
      target: {
        agentKind: chosen.agentKind,
        providerId: chosen.providerId,
        model: chosen.model,
        agentDeviceId: chosen.agentDeviceId ?? null,
        ...(chosen.accountId ? { accountId: chosen.accountId } : {}),
        ...(chosenFact?.effort ? { effort: chosenFact.effort } : {}),
        ...(chosenFact?.fastMode ? { fastMode: chosenFact.fastMode } : {}),
      },
      crossEngine: !isSameEngine(chosen, current),
      crossLocation,
      ...(crossAccount ? { crossAccount: true } : {}),
      ...(requiresHandoffForWindow ? { requiresHandoffForWindow: true } : {}),
      ...(currentBelowReserve ? { currentBelowReserve: true as const } : {}),
    };
  };

  const blockBelowReserve = (): ModelGroupTurnDecisionBlock => {
    const skipped = [...new Set(fullPick.trace.filter((entry) => entry.state === 'skipped').map((entry) => entry.why))];
    const reasons: ModelGroupTraceWhy[] = skipped.includes('belowReserve')
      ? skipped
      : ['belowReserve', ...skipped];
    return {
      action: 'block',
      reason: 'below-reserve',
      groupName: target.groupName,
      reasons,
    };
  };

  const alignment = bindingActive ? storedBinding.alignment : undefined;
  if (alignment && !turn.autoResume && !turn.forceCurrentUnavailable && !nativeAccountMismatch) {
    const index = route.candidates.findIndex(candidate => modelGroupCandidateKey(candidate) === alignment.targetKey);
    const candidate = route.candidates[index];
    const fact = facts[index];
    if (candidate && !modelGroupAlignmentExpired(alignment, now)
      && alignment.targetKey !== currentKey && !excludedCandidateKeys?.has(alignment.targetKey)
      && alignmentRoute && isSameEngine(candidate, current)
      && modelGroupCandidateHasQuota(candidate, fact, now, route)
      && modelGroupAlignmentFitsContext(contextTokens, Math.max(current.contextWindow ?? 0, currentWindow ?? 0), fact.contextWindow, !!candidate.agentDeviceId || candidate.agentKind === 'acp')
      && (!turn.hasImages || fact.acceptsImage === true)) {
      const planned = switchTo('alignment', { ...fullPick, index }, {
        fromSource: currentTrace?.sourceName ?? current.providerId,
      });
      if (planned.action === 'switch') {
        return { ...planned, alignment, toSource: fullPick.trace[index].sourceName };
      }
    }
    deps.clearAlignment?.(sessionId, alignment);
  }

  const boundRoute = !currentInRoute && hoursRedirected ? findModelGroupRoute(config, selection) : null;
  const disabledInAutoRoute = currentInRoute
    ? isAutoModelGroupId(target.route.parent?.id ?? '') && target.route.candidates[currentIdx]?.off === true
    : !!boundRoute && isAutoModelGroupId(boundRoute.parent?.id ?? '')
      && boundRoute.candidates.some((c) => c.off === true && modelGroupCandidateKey(c) === currentKey);
  const closedSource = alignmentRoute && currentCandidate?.off === true;
  const mergedRow = currentCandidate?.via?.key;
  const isEnabledPeer = (candidate: ModelGroupCandidate) => !!mergedRow
    && candidate.via?.key === mergedRow && !candidate.off;
  const closedMemberWithPeers = closedSource && route.candidates.some(isEnabledPeer);
  if (!hard && closedSource && !closedMemberWithPeers && !currentBelowReserve && !turn.forceCurrentUnavailable && !nativeAccountMismatch && !(turn.hasImages && currentFact?.acceptsImage === false)
    && currentFact && (modelGroupCandidateHasQuota({ ...currentCandidate, off: false }, currentFact, now)
      || (currentFact.available && currentCandidate.allowCredits && currentFact.credits))) {
    return { action: 'keep', reason: 'current-optimal' };
  }
  if (hard || (!nativeAccountMismatch && (disabledInAutoRoute || (closedSource && autoSwitchOn)))) {
    const eligibleFacts = facts.map((fact, idx): ModelGroupCandidateFacts => {
      const key = modelGroupCandidateKey(route.candidates[idx]);
      const candidate = route.candidates[idx];
      const unsupportedRemoteWindow = hard && !!candidate.agentDeviceId && isSameEngine(candidate, current) && !fitsContext(idx);
      const eligible = key !== currentKey && !excludedCandidateKeys?.has(key) && !unsupportedRemoteWindow;
      return eligible ? fact : { ...fact, available: false };
    });
    const isUsable = (fact: ModelGroupCandidateFacts, idx: number) => {
      const candidate = route.candidates[idx];
      return !candidate.off
        && fact.available
        && !isBelowReserveInTrace(fullPick.trace[idx])
        && !quotaBelowReserve(fact.windows, fact.inner, candidateReservePercent(route, candidate), now).hit
        && (!isLimitedInTrace(fullPick.trace[idx]) || (fact.credits === true && candidate.allowCredits === true));
    };
    const needsImage = turn.hasImages === true && eligibleFacts.some((fact, idx) => isUsable(fact, idx) && fact.acceptsImage);
    const preferFitting = (hard || route.strategy === 'expiring') && contextTokens > 0
      && eligibleFacts.some((fact, idx) => isUsable(fact, idx) && (!needsImage || fact.acceptsImage) && fitsContext(idx));
    const preferMergedPeer = closedMemberWithPeers && eligibleFacts.some((fact, idx) =>
      isEnabledPeer(route.candidates[idx]) && isUsable(fact, idx) && (!needsImage || fact.acceptsImage)
      && (!preferFitting || fitsContext(idx)));
    const compatibleFacts = eligibleFacts.map((fact, idx) =>
      (preferFitting && !fitsContext(idx)) || (preferMergedPeer && !isEnabledPeer(route.candidates[idx]))
        ? { ...fact, available: false } : fact);
    const pickInput: ModelGroupStatefulPickInput = {
      selection,
      groupName: target.groupName,
      via: target.via,
      route,
      facts: compatibleFacts,
      needsImage,
      context,
    };
    const stateful = compatibleFacts.some((fact, idx) => fact.available && !route.candidates[idx].off)
      ? (deps.pickWithRouteState
        ? await deps.pickWithRouteState(pickInput)
        : { pick: pickModelGroupCandidate(route, compatibleFacts, { now, needsImage, context }) })
      : null;
    const selected = stateful && stateful.pick.index !== null ? stateful.pick.trace[stateful.pick.index] : undefined;
    if (!stateful || !selected || ('limitedUntilMs' in selected && selected.why !== 'creditsFallback')) {
      return currentBelowReserve ? blockBelowReserve() : { action: 'keep', reason: 'no-alternative' };
    }
    const traceSourceName = currentTrace?.sourceName;
    return switchTo('source-disabled', stateful.pick, {
      ...(hard && currentStatus.reason === 'model-disabled' ? { disabledModel: true } : {}),
      fromSource: hard ? (currentStatus.reason === 'model-disabled' ? `${currentStatus.modelName ?? current.model} · ${currentStatus.sourceName}` : currentStatus.sourceName)
        : traceSourceName && traceSourceName !== current.providerId ? traceSourceName : target.groupName,
      ...(stateful.decisionId ? { decisionId: stateful.decisionId } : {}),
    });
  }

  if (currentBelowReserve && !autoSwitchOn) {
    return blockBelowReserve();
  }

  const evaluatePreflightFailback = (): ModelGroupTurnDecision | null => {
    const fallback = bindingActive ? storedBinding?.preflightFallback : undefined;
    if (
      !fallback
      || storedBinding?.manualChoiceRevision
      || route.strategy !== 'order'
      || !autoSwitchOn
      || turn.autoResume
      || turn.scheduled
      || turn.forceCurrentUnavailable
      || turn.hardDisabledOnly
      || !currentCandidate
    ) {
      return null;
    }
    const originIdx = route.candidates.findIndex((c) => modelGroupCandidateKey(c) === fallback.originKey);
    if (originIdx < 0 || originIdx === currentIdx) return null;
    const originCandidate = route.candidates[originIdx];
    if (!isStrictlyPreferredInOrder(originCandidate, originIdx, currentCandidate, currentIdx)) {
      return null;
    }
    if (excludedCandidateKeys?.has(fallback.originKey)) return null;
    if (sourceStatus?.(originCandidate).kind === 'disabled') return null;
    const originFact = facts[originIdx];
    const originTrace = fullPick.trace[originIdx];
    if (
      !originFact
      || originFact.available !== true
      || (typeof originFact.coolingUntilMs === 'number' && originFact.coolingUntilMs > now)
      || isLimitedInTrace(originTrace)
      || isBelowReserveInTrace(originTrace)
      || !modelGroupCandidateHasQuota(originCandidate, originFact, now, route)
    ) {
      return null;
    }
    if (turn.hasImages === true && originFact.acceptsImage === false) return null;
    if (contextTokens > 0 && !fitsContext(originIdx)) return null;
    if (now - fallback.at < cacheTtlMs) return null;
    if (idleMs !== null && idleMs < cacheTtlMs) return null;
    return switchTo('preflight-failback', { ...fullPick, index: originIdx });
  };

  if (!triggerUnavailable && !triggerImage) {
    const failback = evaluatePreflightFailback();
    if (failback) return failback;
    if (!cacheExpired) {
      return { action: 'keep', reason: !autoSwitchOn && currentUnavailable ? 'auto-switch-off' : 'cache-warm' };
    }
  }

  const cause: ModelGroupTurnSwitchCause = triggerUnavailable
    ? 'preflight-unavailable'
    : triggerImage
      ? 'image-input'
      : 'cache-expired';
  let picked: ReturnType<typeof pickModelGroupCandidate> | null = null;
  if (cause !== 'cache-expired') {
    const sameExhaustedSource = cause === 'preflight-unavailable'
      && ((currentFact?.available === true && isLimitedInTrace(currentTrace)) || nativeAccountMismatch)
      ? (c: ModelGroupCandidate) => c.providerId === current.providerId
        && (c.agentDeviceId || undefined) === currentLocation
        && (!currentAccountId || !c.accountId || c.accountId === currentAccountId)
      : () => false;
    const eligible = makeFilteredRoute((c, idx) => {
      const key = modelGroupCandidateKey(c);
      const hasCandidateQuota = currentBelowReserve && !turn.forceCurrentUnavailable && !nativeAccountMismatch
        && modelGroupHeadroom(facts[idx]?.windows ?? null, now) !== null;
      return key !== currentKey && !excludedCandidateKeys?.has(key) && (!sameExhaustedSource(c) || hasCandidateQuota)
        && (cause !== 'image-input' || facts[idx]?.acceptsImage === true);
    });
    picked = pickRecoveryCandidate(eligible, facts, {
      now,
      lastPickedKey: currentKey,
      current,
      contextTokens,
      context,
      allowCreditsFallback: currentTrace?.why !== 'creditsFallback',
    });
  } else {
    const sameSeat = (c: ModelGroupCandidate) => isSameEngine(c, current)
      && (c.agentDeviceId || undefined) === currentLocation;
    const pool = makeFilteredRoute((c, i) => i === currentIdx || (fitsContext(i) && (staleAndHeavy || sameSeat(c))));
    if (!pool.candidates.some((c) => !c.off)) return { action: 'keep', reason: 'current-optimal' };
    picked = usablePick(pickModelGroupCandidate(pool, facts, {
      now,
      keepKey: currentInRoute ? currentKey : null,
      ...(staleAndHeavy && hasRunNativeThread && currentInRoute ? { preservesContext: sameSeat } : {}),
      needsImage: turn.hasImages === true && hasUsableVision,
      context,
    }));
  }

  if (!picked || picked.index === null) {
    if (currentBelowReserve) return blockBelowReserve();
    return { action: 'keep', reason: 'no-alternative' };
  }
  return switchTo(cause, picked);
}
