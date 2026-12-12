import { modelSwitchPreservesContextWindow } from '../../shared/modelSwitchAssessment.js';
import {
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
} from '../../shared/modelGroups.js';
import {
  pickModelGroupCandidate,
  modelGroupCandidateHasQuota,
  type ModelGroupCandidateFacts,
  type ModelGroupCandidateFactsOptions,
  type ModelGroupPick,
} from './pick.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import { modelGroupAlignmentFitsContext, modelGroupFitsContext } from './alignmentCore.js';
import type { ModelGroupPendingAlignment, ModelGroupSessionBinding } from './sessionBindings.js';
import { isModelGroupRecoverySource } from './switchOffer.js';

export type ModelGroupTurnSwitchCause =
  | 'preflight-unavailable'
  | 'source-disabled'
  | 'image-input'
  | 'cache-expired'
  | 'alignment';

export interface ModelGroupTurnSwitchNoteDetail {
  source: string;
  destination?: string;
  usesCredits?: true;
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
}

export interface ModelGroupTurnDecisionKeep {
  action: 'keep';
  reason: 'unbound' | 'excluded-source' | 'route-missing' | 'auto-switch-off' | 'cache-warm' | 'current-optimal' | 'no-alternative';
}

export interface ModelGroupTurnDecisionSwitch {
  action: 'switch';
  cause: ModelGroupTurnSwitchCause;
  alignment?: ModelGroupPendingAlignment;
  selection: ModelGroupSelection;
  groupName: string;
  fromLabel: string;
  toLabel: string;
  fromSource?: string;
  toSource?: string;
  usesCredits?: true;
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
}

export type ModelGroupTurnDecision =
  | ModelGroupTurnDecisionKeep
  | ModelGroupTurnDecisionSwitch;

export interface ModelGroupStatefulPickInput {
  selection: ModelGroupSelection;
  groupName: string;
  via: readonly ModelGroupAppliedException[];
  route: ModelGroupRoute;
  facts: readonly ModelGroupCandidateFacts[];
  needsImage: boolean;
}

export interface ModelGroupStatefulPick {
  pick: ModelGroupPick;
  decisionId?: string;
}

export interface ModelGroupTurnRoutingDeps {
  clearAlignment?(sessionId: string, expected: ModelGroupPendingAlignment): void;
  readBinding(sessionId: string): Promise<ModelGroupSessionBinding | null> | ModelGroupSessionBinding | null;
  readTaskAccount?(sessionId: string, providerId: string): string | undefined;
  config(): ModelGroupsConfig | Promise<ModelGroupsConfig>;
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
  const currentAccountId = recordedAccountId && !currentLocation
    ? deps.readTaskAccount?.(sessionId, current.providerId) ?? recordedAccountId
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
  const config = await deps.config();
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome === 'missing') {
    if (bindingActive && storedBinding.alignment) deps.clearAlignment?.(sessionId, storedBinding.alignment);
    return { action: 'keep', reason: 'route-missing' };
  }

  const autoSwitchOn = modelGroupAutoSwitchFor(config, selection);
  const sshHostId = current.remoteHostId || undefined;
  const route: ModelGroupRoute = sshHostId || current.readOnlyLocal
    ? {
        ...target.route,
        candidates: target.route.candidates.map((c) => (c.agentDeviceId || c.agentKind === 'acp' ? { ...c, off: true } : c)),
      }
    : target.route;

  const hasRunNativeThread = !!current.sdkSessionId && Number.isFinite(current.lastTurnEndedAt)
    && (current.lastTurnEndedAt ?? 0) > 0;
  const continuingSourceKey = hasRunNativeThread ? currentKey : undefined;
  const preferredTaskEffort = bindingActive && storedBinding.taskEffort
    ? (storedBinding.taskEffortLevel ?? current.effort ?? undefined)
    : undefined;
  const effectiveContextEffort = preferredTaskEffort ?? current.effort ?? undefined;
  const candidateFacts = await deps.candidateFacts(
    route,
    {
      ...(turn.hasImages ? { hasImages: true } : {}),
      ...(turn.scheduled ? { scheduled: true } : {}),
      ...(effectiveContextEffort ? { effort: effectiveContextEffort } : {}),
      ...(current.fastMode ? { fastMode: current.fastMode } : {}),
      ...(preferredTaskEffort ? { taskEffort: true as const } : {}),
    },
    { ...(sshHostId ? { sshHostId } : {}), cachedQuota: true, continuingSourceKey },
  );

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
  });

  const currentCandidate = currentIdx >= 0 ? route.candidates[currentIdx] : undefined;
  const currentTrace = currentIdx >= 0 ? fullPick.trace[currentIdx] : undefined;

  const hoursRedirected = target.via.some((e) => e.type === 'hours');
  const currentInRoute = currentIdx >= 0;
  const currentUnavailable = turn.forceCurrentUnavailable === true
    ? true
    : currentInRoute
      ? (currentCandidate?.off === true || currentFact?.available !== true || isLimitedInTrace(currentTrace))
      : !hoursRedirected;

  const triggerUnavailable = autoSwitchOn && currentUnavailable;

  const hasUsableVision = route.candidates.some((c, idx) =>
    !c.off
    && facts[idx]?.available === true
    && facts[idx]?.acceptsImage === true
    && !isLimitedInTrace(fullPick.trace[idx]),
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
    pick.index !== null && !('limitedUntilMs' in pick.trace[pick.index]) ? pick : null;

  const makeFilteredRoute = (predicate: (c: ModelGroupCandidate, index: number) => boolean): ModelGroupRoute => ({
    ...route,
    candidates: route.candidates.map((c, idx) => (predicate(c, idx) ? c : { ...c, off: true })),
  });

  const fitsContext = (idx: number): boolean => modelGroupFitsContext(contextTokens, facts[idx]?.contextWindow);

  function isSameEngine(
    a: { agentKind: ModelGroupAgentKind; providerId: string },
    b: { agentKind: ModelGroupAgentKind; providerId: string },
  ) {
    return a.agentKind === b.agentKind && (a.agentKind !== 'acp' || a.providerId === b.providerId);
  }

  const excludedCandidateKeys = turn.excludedCandidateKeys;
  const fromLabel = currentTrace
    ? `${currentTrace.modelName} · ${currentTrace.sourceName}`
    : `${current.model} · ${current.providerId}`;

  const switchTo = (
    cause: ModelGroupTurnSwitchCause,
    picked: ReturnType<typeof pickModelGroupCandidate>,
    extra: Pick<ModelGroupTurnDecisionSwitch, 'fromSource' | 'decisionId'> = {},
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
    return {
      action: 'switch',
      cause,
      selection,
      groupName: target.groupName,
      fromLabel,
      toLabel: `${chosenTrace.modelName} · ${chosenTrace.sourceName}`,
      ...(extra.fromSource ? { fromSource: extra.fromSource } : {}),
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
    };
  };

  const alignment = bindingActive ? storedBinding.alignment : undefined;
  if (alignment && !turn.autoResume && !turn.forceCurrentUnavailable) {
    const index = route.candidates.findIndex(candidate => modelGroupCandidateKey(candidate) === alignment.targetKey);
    const candidate = route.candidates[index];
    const fact = facts[index];
    if (candidate && alignment.targetKey !== currentKey && !currentLocation && !sshHostId && !current.readOnlyLocal
      && !selection.deviceId && !candidate.agentDeviceId && isSameEngine(candidate, current)
      && modelGroupCandidateHasQuota(candidate, fact, now)
      && modelGroupAlignmentFitsContext(contextTokens, Math.max(current.contextWindow ?? 0, currentWindow ?? 0), fact.contextWindow, candidate.agentKind === 'acp')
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
  const localAlignmentRoute = !currentLocation && !sshHostId && !current.readOnlyLocal && modelGroupUsesAlignment(route.strategy);
  const retiring = localAlignmentRoute && currentCandidate?.off === true;
  if (retiring && !turn.forceCurrentUnavailable && !(turn.hasImages && currentFact?.acceptsImage === false)
    && currentFact && (modelGroupCandidateHasQuota({ ...currentCandidate, off: false }, currentFact, now)
      || (currentFact.available && currentCandidate.allowCredits && currentFact.credits))) {
    return { action: 'keep', reason: 'current-optimal' };
  }
  if (disabledInAutoRoute || retiring) {
    const eligibleFacts = facts.map((fact, idx): ModelGroupCandidateFacts => {
      const key = modelGroupCandidateKey(route.candidates[idx]);
      const eligible = key !== currentKey && !excludedCandidateKeys?.has(key);
      return eligible ? fact : { ...fact, available: false };
    });
    const hasUsableVisionAlternative = eligibleFacts.some((fact, idx) => {
      const candidate = route.candidates[idx];
      return !candidate.off && fact.available && fact.acceptsImage === true
        && (!isLimitedInTrace(fullPick.trace[idx]) || (fact.credits === true && candidate.allowCredits === true));
    });
    const pickInput: ModelGroupStatefulPickInput = {
      selection,
      groupName: target.groupName,
      via: target.via,
      route,
      facts: eligibleFacts,
      needsImage: turn.hasImages === true && hasUsableVisionAlternative,
    };
    const stateful = eligibleFacts.some((fact, idx) => fact.available && !route.candidates[idx].off)
      ? (deps.pickWithRouteState
        ? await deps.pickWithRouteState(pickInput)
        : { pick: pickModelGroupCandidate(route, eligibleFacts, { now, needsImage: pickInput.needsImage }) })
      : null;
    const selected = stateful && stateful.pick.index !== null ? stateful.pick.trace[stateful.pick.index] : undefined;
    if (!stateful || !selected || ('limitedUntilMs' in selected && selected.why !== 'creditsFallback')) {
      return { action: 'keep', reason: 'no-alternative' };
    }
    const traceSourceName = currentTrace?.sourceName;
    return switchTo('source-disabled', stateful.pick, {
      fromSource: traceSourceName && traceSourceName !== current.providerId ? traceSourceName : target.groupName,
      ...(stateful.decisionId ? { decisionId: stateful.decisionId } : {}),
    });
  }

  if (!triggerUnavailable && !triggerImage && !cacheExpired) {
    return { action: 'keep', reason: !autoSwitchOn && currentUnavailable ? 'auto-switch-off' : 'cache-warm' };
  }

  const cause: ModelGroupTurnSwitchCause = triggerUnavailable
    ? 'preflight-unavailable'
    : triggerImage
      ? 'image-input'
      : 'cache-expired';
  let picked: ReturnType<typeof pickModelGroupCandidate> | null = null;
  if (cause === 'preflight-unavailable') {
    const sameExhaustedSource = isLimitedInTrace(currentTrace)
      ? (c: ModelGroupCandidate) => c.providerId === current.providerId
        && (c.agentDeviceId || undefined) === currentLocation
        && (!currentAccountId || !c.accountId || c.accountId === currentAccountId)
      : () => false;
    const eligible = (c: ModelGroupCandidate) => {
      const key = modelGroupCandidateKey(c);
      return key !== currentKey && !excludedCandidateKeys?.has(key) && !sameExhaustedSource(c);
    };
    const tryBucket = (pred: (c: ModelGroupCandidate, idx: number) => boolean) => {
      const filtered = makeFilteredRoute((c, idx) => eligible(c) && pred(c, idx));
      if (!filtered.candidates.some((c) => !c.off)) return null;
      return usablePick(pickModelGroupCandidate(filtered, facts, {
        now,
        lastPickedKey: currentKey,
        needsImage: turn.hasImages === true && hasUsableVision,
      }));
    };
    picked =
      tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current) && (c.agentDeviceId || undefined) === currentLocation)
      ?? tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current))
      ?? tryBucket((c, i) => fitsContext(i) && (c.agentDeviceId || undefined) === currentLocation)
      ?? tryBucket((_c, i) => fitsContext(i))
      ?? tryBucket((c) => isSameEngine(c, current))
      ?? tryBucket(() => true);
  } else if (cause === 'image-input') {
    const visionOnly = (c: ModelGroupCandidate, idx: number) => {
      const key = modelGroupCandidateKey(c);
      return key !== currentKey && !excludedCandidateKeys?.has(key) && facts[idx]?.acceptsImage === true;
    };
    const tryBucket = (pred: (c: ModelGroupCandidate, idx: number) => boolean) => {
      const filtered = makeFilteredRoute((c, idx) => visionOnly(c, idx) && pred(c, idx));
      if (!filtered.candidates.some((c) => !c.off)) return null;
      return usablePick(pickModelGroupCandidate(filtered, facts, { now, lastPickedKey: currentKey, needsImage: true }));
    };
    picked =
      tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current) && (c.agentDeviceId || undefined) === currentLocation)
      ?? tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current))
      ?? tryBucket((_c, i) => fitsContext(i))
      ?? tryBucket(() => true);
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
    }));
  }

  if (!picked || picked.index === null) {
    return { action: 'keep', reason: 'no-alternative' };
  }
  return switchTo(cause, picked);
}
