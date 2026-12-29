import { acpHarnessKeyFromProviderId } from '@cindy/maker-core';
import {
  modelGroupAutoSwitchFor,
  modelGroupCandidateAccountId,
  modelGroupCandidateBaseKey,
  type ModelGroupResolveRequest,
  modelGroupCandidateKey,
  type ModelGroupAgentKind,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSwitchOffer,
} from '../../shared/modelGroups.js';
import {
  providerGroupBindingMatchesLocation,
  providerGroupLocalAccountKey,
  providerGroupMemberKey,
} from '../../shared/providerGroup.js';
import type { ModelGroupRecoveryStop, RecoveryCandidateReason } from '../../shared/modelGroupRecoveryStop.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { usageModelSelection } from '../../shared/usageModelLabel.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts, type ModelGroupCandidateFactsOptions } from './pick.js';
import { isModelGroupRecoverySource, isSameEngine, pickRecoveryCandidate, recoveryContext } from './recoveryPick.js';
import type { SameAccountFailoverExpansion } from './sourceRoutes.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import type { ModelGroupSessionBinding } from './sessionBindings.js';

export { isModelGroupRecoverySource };

export interface ExhaustedProviderGroupScope {
  ownerDeviceId: string | null;
  providerId: string;
  activeMemberKeys?: ReadonlySet<string> | null;
  localDeviceId?: string | null;
}

export interface ModelGroupSwitchOfferSessionRow {
  source?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  orcaRole?: string | null;
  contextTokens?: number | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  scheduledModelBaseline?: string | null;
}

export interface ModelGroupSwitchOfferDeps {
  readBinding(sessionId: string): ModelGroupSessionBinding | null;
  readSession(sessionId: string): Promise<ModelGroupSwitchOfferSessionRow | null>;
  isShared(sessionId: string): boolean;
  hasGoal(sessionId: string): Promise<boolean>;
  config(): ModelGroupsConfig;
  augmentFailoverRoute?(route: ModelGroupRoute, config: ModelGroupsConfig): SameAccountFailoverExpansion;
  candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: Pick<ModelGroupCandidateFactsOptions, 'sshHostId' | 'cachedQuota' | 'freshQuota' | 'failoverCovers'>,
  ): Promise<ModelGroupCandidateFacts[]>;
  readTaskAccount?(sessionId: string, providerId: string): string | undefined;
  readProviderGroupBinding?(sessionId: string): {
    providerId: string;
    memberKey: string;
    groupDeviceId?: string | null;
  } | null;
  localDeviceId?(): string | null;
  readExhaustedProviderGroup?(
    sessionId: string,
    current: { agentDeviceId?: string; providerId: string },
  ): Promise<ExhaustedProviderGroupScope | null> | ExhaustedProviderGroupScope | null;
  now(): number;
}

function isModelGroupAgentKind(value: unknown): value is ModelGroupAgentKind {
  return value === 'cc' || value === 'codex' || value === 'pi' || value === 'acp';
}

export interface ModelGroupRecoveryRequest {
  scheduled?: boolean;
  localOnly?: boolean;
  readOnlyLocal?: boolean;
  visited: ReadonlySet<string>;
  coolingRoutes?: readonly string[];
  accountUnavailable: boolean;
  connectionUnreachable?: true;
  hasImages?: boolean;
  manual?: true;
  providerGroupExhausted?: true;
  providerGroupMemberBlocked?: true;
  turnPolicyUnsupported?: true;
  excludeCurrentModel?: true;
  discardUnavailableOnNull?: true;
  unavailableDeviceId?: string;
  overrideSelection?: ModelGroupSessionBinding['selection'];
  diagnostics?: {
    failureReason: RecoveryCandidateReason;
    failures: Map<string, RecoveryCandidateReason>;
    recordStop(result: ModelGroupRecoveryStop): void;
  };
  recordExhaustion?(result: {
    stop: 'candidates-exhausted';
    candidates: readonly string[];
  }): void;
  recordUnavailable(candidate: ModelGroupRoute['candidates'][number]): void;
  current: {
    agentKind: ModelGroupAgentKind;
    providerId: string;
    model: string;
    agentDeviceId?: string | null;
    effort?: string | null;
    fastMode?: boolean | 'ultrafast' | null;
  };
}

export interface ModelGroupSwitchOfferHint {
  providerGroupExhausted?: boolean;
  excludeCurrentModel?: boolean;
}

function canonicalSwitchOfferModel(model: string): string {
  return usageModelSelection(model).servingUsageId || model.trim().toLowerCase();
}

function visitedModelFromKey(key: string): string | null {
  const base = modelGroupCandidateBaseKey(key);
  if (base.startsWith('\u0000\u0000merged:')) {
    const parts = base.slice('\u0000\u0000merged:'.length).split('\u0000');
    const model = parts[1]?.trim();
    return model ? canonicalSwitchOfferModel(model) : null;
  }
  const parts = base.split('\u0000');
  const model = parts[2]?.trim();
  return model ? canonicalSwitchOfferModel(model) : null;
}

function baseKeyProviderId(key: string): string | undefined {
  const base = modelGroupCandidateBaseKey(key);
  if (base.startsWith('\u0000\u0000merged:')) return undefined;
  return base.split('\u0000')[1] || undefined;
}

function isCandidateInExhaustedProviderGroup(
  candidate: { agentDeviceId?: string; providerId: string; accountId?: string },
  group: ExhaustedProviderGroupScope | null,
): boolean {
  if (!group) return false;
  const candidateDeviceId = candidate.agentDeviceId || null;
  if (candidateDeviceId === group.ownerDeviceId && candidate.providerId === group.providerId) {
    return true;
  }
  if (!group.activeMemberKeys) return false;
  if (candidateDeviceId === null) {
    if (group.ownerDeviceId === null) {
      return group.activeMemberKeys.has(providerGroupLocalAccountKey(candidate.providerId));
    }
    return Boolean(group.localDeviceId)
      && group.activeMemberKeys.has(providerGroupMemberKey(group.localDeviceId!, candidate.providerId));
  }
  return group.activeMemberKeys.has(providerGroupMemberKey(candidateDeviceId, candidate.providerId));
}

function isSamePolicyEngine(
  a: { agentKind: string; providerId?: string | null },
  b: { agentKind: string; providerId?: string | null },
): boolean {
  if (a.agentKind !== b.agentKind) return false;
  if (a.agentKind !== 'acp') return true;
  if (a.providerId === b.providerId) return true;
  const keyA = acpHarnessKeyFromProviderId(a.providerId);
  return keyA !== null && keyA === acpHarnessKeyFromProviderId(b.providerId);
}

export async function computeModelGroupSwitchOffer(
  deps: ModelGroupSwitchOfferDeps,
  sessionId: string,
  recovery?: ModelGroupRecoveryRequest,
  hint?: ModelGroupSwitchOfferHint,
): Promise<(ModelGroupSwitchOffer & { effort?: string; fastMode?: true | 'ultrafast'; fromLabel?: string }) | null> {
  const storedBinding = deps.readBinding(sessionId);
  const row = await deps.readSession(sessionId);
  if (!row || !isModelGroupRecoverySource(row.source)) return null;
  const scheduledBaseline = parseScheduledModelBaseline(row.scheduledModelBaseline);
  const hasActiveScheduledBaseline = Boolean(scheduledBaseline && !scheduledBaseline.pendingBotProfileVersion);
  const scheduledSelection = hasActiveScheduledBaseline && scheduledBaseline?.modelGroupId
    ? ({ type: 'route' as const, id: scheduledBaseline.modelGroupId })
    : null;
  if (!storedBinding && !recovery?.overrideSelection && !scheduledSelection) return null;
  if (!isModelGroupAgentKind(row.agentKind) || !row.providerId || !row.model) return null;

  const rowLocation = row.agentDeviceId || undefined;
  const currentLocation = recovery?.current.agentDeviceId !== undefined
    ? (recovery.current.agentDeviceId || undefined)
    : rowLocation;
  const currentBase = recovery?.current
    ? { ...recovery.current, agentDeviceId: currentLocation }
    : { agentKind: row.agentKind, providerId: row.providerId, model: row.model, agentDeviceId: rowLocation };
  const currentBaseKey = modelGroupCandidateKey(currentBase);
  const storedBaseMatch = !hasActiveScheduledBaseline && !!storedBinding
    && modelGroupCandidateBaseKey(storedBinding.pickedKey) === currentBaseKey;
  const storedSameProvider = !hasActiveScheduledBaseline && !!storedBinding
    && baseKeyProviderId(storedBinding.pickedKey) === currentBase.providerId;
  const storedMatchesRow = !hasActiveScheduledBaseline && !!storedBinding
    && modelGroupCandidateBaseKey(storedBinding.pickedKey) === modelGroupCandidateKey({
      agentKind: row.agentKind,
      providerId: row.providerId,
      model: row.model,
      agentDeviceId: rowLocation,
    });
  const currentAccountId = storedBaseMatch || storedSameProvider
    ? modelGroupCandidateAccountId(storedBinding!.pickedKey)
    : (!currentLocation ? deps.readTaskAccount?.(sessionId, currentBase.providerId) : undefined);
  const current = { ...currentBase, ...(currentAccountId ? { accountId: currentAccountId } : {}) };
  const currentKey = modelGroupCandidateKey(current);

  const rawGroupBinding = deps.readProviderGroupBinding?.(sessionId) ?? null;
  const localDeviceId = deps.localDeviceId?.() ?? null;
  const groupBinding = rawGroupBinding && providerGroupBindingMatchesLocation(
    rawGroupBinding,
    { agentDeviceId: currentLocation ?? null, providerId: current.providerId },
    localDeviceId,
  ) ? rawGroupBinding : null;
  const groupOriginLocation = groupBinding ? (groupBinding.groupDeviceId || undefined) : undefined;
  const groupOriginBase = groupBinding && (
    groupOriginLocation !== currentLocation || groupBinding.providerId !== current.providerId
  )
    ? { agentKind: current.agentKind, providerId: groupBinding.providerId, model: current.model, agentDeviceId: groupOriginLocation }
    : null;
  const groupOriginBaseKey = groupOriginBase ? modelGroupCandidateKey(groupOriginBase) : null;
  const storedGroupOriginMatch = !hasActiveScheduledBaseline && !!storedBinding && groupOriginBaseKey !== null
    && modelGroupCandidateBaseKey(storedBinding.pickedKey) === groupOriginBaseKey;

  const bindingMatchesCurrent = !hasActiveScheduledBaseline && !!storedBinding && (
    currentKey === storedBinding.pickedKey
    || storedBaseMatch
    || storedGroupOriginMatch
    || !!recovery?.visited.has(storedBinding.pickedKey)
    || !!recovery?.visited.has(modelGroupCandidateBaseKey(storedBinding.pickedKey))
  );
  const selection = hasActiveScheduledBaseline
    ? (recovery?.overrideSelection ?? scheduledSelection)
    : (bindingMatchesCurrent
      ? storedBinding.selection
      : (recovery?.overrideSelection ?? (storedMatchesRow ? storedBinding.selection : null)));
  if (!selection) {
    return null;
  }
  const lastPickedKey = bindingMatchesCurrent ? storedBinding.pickedKey : currentKey;
  const storedPickKey = storedBinding?.pickedKey;

  const now = deps.now();
  const config = deps.config();
  if (recovery && !recovery.manual && !modelGroupAutoSwitchFor(config, selection)) return null;
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome === 'missing') return null;

  const sshHostId = row.remoteHostId || undefined;
  const restrictLocal = Boolean(sshHostId || recovery?.localOnly === true || recovery?.readOnlyLocal === true);
  const augmented = !restrictLocal && deps.augmentFailoverRoute
    ? deps.augmentFailoverRoute(target.route, config)
    : { route: target.route, failoverCovers: undefined };
  const { route, failoverCovers } = augmented;
  const excludeCurrentModel = recovery?.excludeCurrentModel === true || hint?.excludeCurrentModel === true;
  const accountUnavailable = recovery?.accountUnavailable ?? !excludeCurrentModel;
  const connectionUnreachable = recovery?.connectionUnreachable === true;
  const groupExhausted = recovery?.providerGroupExhausted === true || hint?.providerGroupExhausted === true;
  const blockedDelegatedOrigin = recovery?.providerGroupMemberBlocked === true && groupOriginBase !== null;
  const exhaustedGroup = groupExhausted && deps.readExhaustedProviderGroup
    ? await deps.readExhaustedProviderGroup(sessionId, current)
    : undefined;
  const unavailableDeviceId = recovery?.unavailableDeviceId;
  const excludedModels = excludeCurrentModel
    ? new Set<string>([
        canonicalSwitchOfferModel(current.model),
        ...Array.from(recovery?.visited ?? [])
          .map(visitedModelFromKey)
          .filter((model): model is string => Boolean(model)),
      ])
    : null;
  const diagnostics = recovery?.diagnostics;
  const failureReasonFor = (key: string, { failures, failureReason }: NonNullable<typeof diagnostics>) => {
    if (key === currentKey) return failureReason;
    return failures.get(key) ?? (failureReason === 'retryLimit' ? 'unavailable' : failureReason);
  };
  const pendingUnavailable: ModelGroupRoute['candidates'] = [];
  const markFailed = (candidate: ModelGroupRoute['candidates'][number]) => {
    if (diagnostics && !candidate.off) {
      const key = modelGroupCandidateKey(candidate);
      diagnostics.failures.set(key, failureReasonFor(key, diagnostics));
    }
    recovery?.recordUnavailable(candidate);
  };
  const recordUnavailable = (candidate: ModelGroupRoute['candidates'][number]) => {
    if (recovery?.discardUnavailableOnNull) {
      pendingUnavailable.push(candidate);
      return;
    }
    markFailed(candidate);
  };
  const evaluateCandidate = (candidate: ModelGroupRoute['candidates'][number], ignoreAccountRule: boolean) => {
    const key = modelGroupCandidateKey(candidate);
    const sameLocation = (candidate.agentDeviceId || undefined) === currentLocation;
    if (recovery?.turnPolicyUnsupported && !accountUnavailable && sameLocation && isSamePolicyEngine(candidate, current)) {
      return { key, failed: false, skip: 'turn-policy-unsupported' as string | undefined };
    }
    const sameAccount = !currentAccountId || !candidate.accountId || candidate.accountId === currentAccountId;
    const sameModel = excludedModels !== null && excludedModels.has(canonicalSwitchOfferModel(candidate.model));
    const sameGroup = groupExhausted
      ? (exhaustedGroup === undefined
        ? candidate.providerId === current.providerId
          && !isProviderShareAgentDeviceId(candidate.agentDeviceId) && !isProviderShareAgentDeviceId(currentLocation)
        : isCandidateInExhaustedProviderGroup(candidate, exhaustedGroup))
      : false;
    const failedOrigin = blockedDelegatedOrigin
      && (candidate.agentDeviceId || undefined) === groupOriginBase.agentDeviceId
      && candidate.providerId === groupOriginBase.providerId;
    const failedCurrent = !blockedDelegatedOrigin && (
      key === currentKey
      || (storedPickKey !== undefined && key === storedPickKey
        && candidate.providerId === current.providerId)
      || (connectionUnreachable && sameLocation && candidate.providerId === current.providerId)
      || (!ignoreAccountRule
        && accountUnavailable && sameLocation && candidate.providerId === current.providerId && sameAccount)
    );
    const failed = failedCurrent || failedOrigin || sameGroup || sameModel
      || (Boolean(unavailableDeviceId) && candidate.agentDeviceId === unavailableDeviceId);
    const locationBlocked = (restrictLocal && !!candidate.agentDeviceId)
      || (!!sshHostId && !isSameEngine(candidate, current))
      || (recovery?.readOnlyLocal === true && (!!candidate.agentDeviceId || candidate.agentKind === 'acp'));
    const skip = candidate.off ? 'off' : failed ? 'failed'
      : locationBlocked ? 'location-blocked' : recovery?.visited.has(key) ? 'visited' : undefined;
    return { key, failed, skip };
  };
  const strict = route.candidates.map((candidate) => evaluateCandidate(candidate, false));
  let evaluated = strict;
  if (!currentAccountId && !strict.some((item) => item.skip === undefined)) {
    const relaxed = route.candidates.map((candidate) => evaluateCandidate(candidate, true));
    if (relaxed.some((item) => item.skip === undefined)) evaluated = relaxed;
  }
  const skipReasons: Array<string | undefined> = evaluated.map((item) => item.skip);
  const eligible: ModelGroupRoute = {
    ...route,
    candidates: route.candidates.map((candidate, index) => (
      evaluated[index].skip !== undefined ? { ...candidate, off: true } : candidate
    )),
  };
  const recordExhaustion = (reasons: string[], facts?: ModelGroupCandidateFacts[]) => {
    recovery?.recordExhaustion?.({ stop: 'candidates-exhausted', candidates: reasons });
    if (!diagnostics) return;
    diagnostics.recordStop({
      stop: 'candidates-exhausted',
      candidates: route.candidates.map((candidate, index) => {
        const modelName = facts?.[index]?.modelName || candidate.model;
        const why = reasons[index];
        const key = modelGroupCandidateKey(candidate);
        const reason = why === 'failed' ? failureReasonFor(key, diagnostics)
          : why === 'visited' ? diagnostics.failures.get(key) ?? 'visited'
          : why === 'location-blocked' ? 'location'
          : why === 'off' || why === 'limited' || why === 'belowReserve' || why === 'noVision' ? why
          : 'unavailable';
        return { modelName, reason };
      }),
    });
  };
  for (const [index, candidate] of route.candidates.entries()) {
    if (evaluated[index].failed) recordUnavailable(candidate);
  }
  if (!eligible.candidates.some((candidate) => !candidate.off)) {
    recordExhaustion(skipReasons.map(reason => reason ?? 'off'));
    return null;
  }

  const context = recoveryContext(bindingMatchesCurrent ? storedBinding : null, recovery?.current ?? row, recovery);
  const factsOptions = sshHostId || failoverCovers?.size
    ? {
        ...(sshHostId ? { sshHostId } : {}),
        ...(failoverCovers?.size ? { failoverCovers } : {}),
      }
    : undefined;
  const facts = await deps.candidateFacts(
    eligible,
    context,
    factsOptions,
  );

  const picked = pickRecoveryCandidate(eligible, facts, {
    now,
    lastPickedKey,
    current,
    contextTokens: row.contextTokens,
    context,
    manual: !recovery || recovery.manual,
    preferBuiltIn: recovery?.turnPolicyUnsupported,
    allowCreditsFallback: true,
    coolingRoutes: recovery?.manual ? undefined : recovery?.coolingRoutes,
  });
  if (!picked || picked.index === null) {
    if (recovery?.recordExhaustion || diagnostics) {
      const { trace } = pickModelGroupCandidate(eligible, facts, { now, lastPickedKey, needsImage: context?.hasImages, context });
      recordExhaustion(trace.map((entry, index) => skipReasons[index]
        ?? ('limitedUntilMs' in entry ? 'limited' : entry.state === 'picked' ? 'ineligible' : entry.why)), facts);
    }
    return null;
  }
  for (const failedCandidate of pendingUnavailable) markFailed(failedCandidate);
  const entry = picked.trace[picked.index];
  const candidate = route.candidates[picked.index];
  const fromKey = blockedDelegatedOrigin && groupOriginBaseKey ? groupOriginBaseKey : currentKey;
  const currentIndex = route.candidates.findIndex((item) => modelGroupCandidateKey(item) === fromKey);
  const fromEntry = currentIndex >= 0 ? picked.trace[currentIndex] : undefined;
  const crossLocation = (candidate.agentDeviceId || undefined) !== currentLocation;
  return {
    ...(fromEntry ? { fromLabel: `${fromEntry.modelName} · ${fromEntry.sourceName}` } : {}),
    groupName: target.groupName,
    selection,
    agentKind: candidate.agentKind,
    providerId: candidate.providerId,
    model: candidate.model,
    ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
    ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
    modelName: entry.modelName,
    sourceName: entry.sourceName,
    ...(recovery && facts[picked.index].effort ? { effort: facts[picked.index].effort } : {}),
    ...(recovery && facts[picked.index].fastMode ? { fastMode: facts[picked.index].fastMode } : {}),
    crossEngine: !isSameEngine(candidate, current),
    ...(crossLocation ? { crossLocation: true } : {}),
  };
}
