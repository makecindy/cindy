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
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { usageModelSelection } from '../../shared/usageModelLabel.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts } from './pick.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import type { ModelGroupSessionBinding } from './sessionBindings.js';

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
}

export interface ModelGroupSwitchOfferDeps {
  readBinding(sessionId: string): ModelGroupSessionBinding | null;
  readSession(sessionId: string): Promise<ModelGroupSwitchOfferSessionRow | null>;
  isShared(sessionId: string): boolean;
  hasGoal(sessionId: string): Promise<boolean>;
  config(): ModelGroupsConfig;
  candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: { sshHostId?: string; cachedQuota?: boolean; freshQuota?: boolean },
  ): Promise<ModelGroupCandidateFacts[]>;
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

export function isModelGroupRecoverySource(source: string | null | undefined): boolean {
  return source !== 'review';
}

export interface ModelGroupRecoveryRequest {
  scheduled?: boolean;
  readOnlyLocal?: boolean;
  visited: ReadonlySet<string>;
  coolingRoutes?: readonly string[];
  accountUnavailable: boolean;
  hasImages?: boolean;
  manual?: true;
  providerGroupExhausted?: true;
  providerGroupMemberBlocked?: true;
  turnPolicyUnsupported?: true;
  excludeCurrentModel?: true;
  unavailableDeviceId?: string;
  overrideSelection?: ModelGroupSessionBinding['selection'];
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

export async function computeModelGroupSwitchOffer(
  deps: ModelGroupSwitchOfferDeps,
  sessionId: string,
  recovery?: ModelGroupRecoveryRequest,
  hint?: ModelGroupSwitchOfferHint,
): Promise<(ModelGroupSwitchOffer & { effort?: string; fastMode?: true | 'ultrafast'; fromLabel?: string }) | null> {
  const storedBinding = deps.readBinding(sessionId);
  if (!storedBinding && !recovery?.overrideSelection) return null;
  const row = await deps.readSession(sessionId);
  if (!row || !isModelGroupRecoverySource(row.source)) return null;
  if (!isModelGroupAgentKind(row.agentKind) || !row.providerId || !row.model) return null;

  const rowLocation = row.agentDeviceId || undefined;
  const currentLocation = recovery?.current.agentDeviceId !== undefined
    ? (recovery.current.agentDeviceId || undefined)
    : rowLocation;
  const currentBase = recovery?.current
    ? { ...recovery.current, agentDeviceId: currentLocation }
    : { agentKind: row.agentKind, providerId: row.providerId, model: row.model, agentDeviceId: rowLocation };
  const currentBaseKey = modelGroupCandidateKey(currentBase);
  const storedBaseMatch = !!storedBinding && modelGroupCandidateBaseKey(storedBinding.pickedKey) === currentBaseKey;
  const currentAccountId = storedBaseMatch ? modelGroupCandidateAccountId(storedBinding.pickedKey) : undefined;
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
  const storedGroupOriginMatch = !!storedBinding && groupOriginBaseKey !== null
    && modelGroupCandidateBaseKey(storedBinding.pickedKey) === groupOriginBaseKey;

  const bindingMatchesCurrent = !!storedBinding && (
    currentKey === storedBinding.pickedKey
    || storedBaseMatch
    || storedGroupOriginMatch
    || !!recovery?.visited.has(storedBinding.pickedKey)
    || !!recovery?.visited.has(modelGroupCandidateBaseKey(storedBinding.pickedKey))
  );
  const selection = bindingMatchesCurrent
    ? storedBinding.selection
    : recovery?.overrideSelection ?? null;
  if (!selection) {
    return null;
  }
  const lastPickedKey = bindingMatchesCurrent ? storedBinding.pickedKey : currentKey;

  const now = deps.now();
  const config = deps.config();
  if (recovery && !recovery.manual && !modelGroupAutoSwitchFor(config, selection)) return null;
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome === 'missing') return null;
  const { route } = target;

  const sshHostId = row.remoteHostId || undefined;
  const excludeCurrentModel = recovery?.excludeCurrentModel === true || hint?.excludeCurrentModel === true;
  const accountUnavailable = recovery?.accountUnavailable ?? !excludeCurrentModel;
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
  const isSameEngine = (
    a: { agentKind: ModelGroupAgentKind; providerId: string },
    b: { agentKind: ModelGroupAgentKind; providerId: string },
  ) => a.agentKind === b.agentKind && (a.agentKind !== 'acp' || a.providerId === b.providerId);
  const eligible: ModelGroupRoute = {
    ...route,
    candidates: route.candidates.map((candidate) => {
      const key = modelGroupCandidateKey(candidate);
      const sameLocation = (candidate.agentDeviceId || undefined) === currentLocation;
      if (recovery?.turnPolicyUnsupported && !accountUnavailable && sameLocation && isSameEngine(candidate, current)) {
        return { ...candidate, off: true };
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
        || (accountUnavailable && sameLocation && candidate.providerId === current.providerId && sameAccount)
      );
      const failed = failedCurrent || failedOrigin || sameGroup || sameModel
        || (Boolean(unavailableDeviceId) && candidate.agentDeviceId === unavailableDeviceId);
      if (failed) recovery?.recordUnavailable(candidate);
      const locationBlocked = ((!!sshHostId || recovery?.scheduled === true) && !!candidate.agentDeviceId)
        || (!!sshHostId && !isSameEngine(candidate, current))
        || (recovery?.readOnlyLocal === true && (!!candidate.agentDeviceId || candidate.agentKind === 'acp'));
      return locationBlocked || failed || recovery?.visited.has(key)
        ? { ...candidate, off: true }
        : candidate;
    }),
  };
  if (!eligible.candidates.some((candidate) => !candidate.off)) return null;

  const wanted = recovery?.current;
  const preferredTaskEffort = storedBinding?.taskEffort
    ? (storedBinding.taskEffortLevel ?? wanted?.effort ?? undefined)
    : undefined;
  const effectiveEffort = preferredTaskEffort ?? wanted?.effort ?? undefined;
  const facts = await deps.candidateFacts(
    eligible,
    wanted || preferredTaskEffort ? {
      ...(recovery?.scheduled ? { scheduled: true } : {}),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      ...(wanted?.fastMode ? { fastMode: wanted.fastMode } : {}),
      ...(preferredTaskEffort ? { taskEffort: true as const } : {}),
    } : undefined,
    sshHostId ? { sshHostId } : undefined,
  );

  const needsImage = recovery?.hasImages === true && (
    !!route.exceptions?.some((item) => item.when.type === 'image')
    || route.candidates.some((item, index) => !item.off && facts[index]?.acceptsImage === true)
  );
  const pickFrom = (candidates: ModelGroupRoute) => pickModelGroupCandidate(candidates, facts, {
    now,
    lastPickedKey,
    needsImage,
  });
  const usablePick = (pick: ReturnType<typeof pickFrom>) =>
    pick.index !== null && !('limitedUntilMs' in pick.trace[pick.index]) ? pick : null;

  const filterRoute = (
    source: ModelGroupRoute,
    predicate: (candidate: ModelGroupRoute['candidates'][number], index: number) => boolean,
  ): ModelGroupRoute => ({
    ...source,
    candidates: source.candidates.map((candidate, index) =>
      candidate.off || predicate(candidate, index) ? candidate : { ...candidate, off: true }),
  });
  const tryBucket = (bucket: ModelGroupRoute) =>
    (bucket.candidates.some((candidate) => !candidate.off) ? usablePick(pickFrom(bucket)) : null);

  let picked: ReturnType<typeof pickFrom> | null = null;
  if (recovery && !recovery.manual) {
    const pickAutomatic = (source: ModelGroupRoute) =>
      (recovery.turnPolicyUnsupported ? tryBucket(filterRoute(source, c => c.agentKind !== 'acp')) : null)
      ?? tryBucket(filterRoute(source, (c) => isSameEngine(c, current) && (c.agentDeviceId || undefined) === currentLocation))
      ?? tryBucket(filterRoute(source, (c) => isSameEngine(c, current)))
      ?? tryBucket(filterRoute(source, (c) => (c.agentDeviceId || undefined) === currentLocation))
      ?? tryBucket(source);

    const cooling = new Set(recovery.coolingRoutes?.map(key => key.replace(/^claude-code\u0000/, 'cc\u0000')));
    if (cooling.size && eligible.candidates.some((c) => !c.off && cooling.has(modelGroupCandidateKey(c)))) {
      const withoutCooldown = (source: ModelGroupRoute) =>
        filterRoute(source, (c) => !cooling.has(modelGroupCandidateKey(c)));
      if (needsImage) {
        const vision = filterRoute(eligible, (_candidate, index) => facts[index]?.acceptsImage === true);
        picked = pickAutomatic(withoutCooldown(vision)) ?? pickAutomatic(vision);
      }
      picked ??= pickAutomatic(withoutCooldown(eligible));
    }
    picked ??= pickAutomatic(eligible);
  } else {
    picked =
      tryBucket(filterRoute(eligible, (c) => (c.agentDeviceId || undefined) === currentLocation))
      ?? usablePick(pickFrom(eligible));
  }
  if (!picked || picked.index === null) return null;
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
