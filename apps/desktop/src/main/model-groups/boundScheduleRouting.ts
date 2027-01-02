import { formatUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';
import { isPluginEngineKind, makerToDbEngineKind } from '../../shared/agentKindConversion.js';
import {
  DEFAULT_PROMPT_CACHE_TTL_MS,
  MODEL_GROUP_REVISIT_CONTEXT_SHARE,
  MODEL_GROUP_REVISIT_IDLE_MS,
  modelGroupCandidateBaseKey,
  modelGroupCandidateKey,
  promptCacheTtlMsForProvider,
  type ModelGroupAgentKind,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSelection,
} from '../../shared/modelGroups.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { isDisallowedPluginEngineDeviceId } from '../maker-ipc/pluginEngineSessionAdmission.js';
import {
  candidateReservePercent,
  isBelowReserveInTrace,
  isLimitedInTrace,
  pickModelGroupCandidate,
  quotaBelowReserve,
  type ModelGroupCandidateFacts,
  type ModelGroupCandidateFactsOptions,
} from './pick.js';
import type { ModelGroupResolveLimits } from './resolver.js';
import type { ModelGroupSourceStatusQuery } from './sourceStatus.js';
import type { ModelGroupStartRoute } from './sessionStart.js';
import { createModelGroupRetryFilter, type ModelGroupStartFailure } from './startRetry.js';
import { withContinuingPluginCandidate } from './sourceRoutes.js';

export interface BoundScheduleTargetSnapshot {
  source?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  sdkSessionId?: string | null;
  lastTurnEndedAt?: number | null;
  contextTokens?: number | null;
  scheduledModelBaseline?: string | null;
}

export interface BoundSchedulePermanentTarget {
  source?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
}

export interface BoundScheduleModelGroupRequest {
  sessionId: string;
  groupId: string;
  target: BoundScheduleTargetSnapshot;
  localOnly: boolean;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  retry?: BoundScheduleModelGroupRetry;
}

export interface BoundScheduleModelGroupRetry extends ModelGroupStartFailure {
  failed: ModelGroupStartRoute;
  attemptedKeys: ReadonlySet<string>;
  builtinOnly?: boolean;
}

export type BoundScheduleModelGroupResolution =
  | { kind: 'missing' }
  | { kind: 'follow-target' }
  | { kind: 'route'; route: ModelGroupStartRoute; decisionId?: string }
  | { kind: 'unavailable'; groupName: string; message: string };

export interface BoundScheduleModelGroupPorts {
  sourceStatus?: ModelGroupSourceStatusQuery;
  config(): ModelGroupsConfig | Promise<ModelGroupsConfig>;
  now(): number;
  readPermanentBinding(
    sessionId: string,
    permanentTarget: BoundSchedulePermanentTarget,
  ): Promise<ModelGroupSelection | null>;
  readTaskAccount?(sessionId: string, providerId: string, nativeSessionId?: string | null): string | undefined;
  augmentFailoverRoute?(route: ModelGroupRoute, config: ModelGroupsConfig): import('./sourceRoutes.js').SameAccountFailoverExpansion;
  candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: ModelGroupCandidateFactsOptions,
  ): Promise<ModelGroupCandidateFacts[]>;
  resolve(
    request: ModelGroupResolveRequest,
    limits?: ModelGroupResolveLimits,
  ): Promise<ModelGroupResolveResult>;
}

function asModelGroupAgentKind(value: string | null | undefined): ModelGroupAgentKind | null {
  if (value === 'cc' || value === 'claude-code') return 'cc';
  if (value === 'codex' || value === 'pi' || value === 'acp') return value;
  return null;
}

export async function resolveBoundScheduleModelGroup(
  ports: BoundScheduleModelGroupPorts,
  request: BoundScheduleModelGroupRequest,
): Promise<BoundScheduleModelGroupResolution> {
  const now = ports.now();
  const config = await ports.config();
  const selection: ModelGroupSelection = { type: 'route', id: request.groupId };
  const targetRoute = modelGroupRouteFor(config, selection, now);
  if (targetRoute.outcome === 'missing') {
    return { kind: 'missing' };
  }

  const savedBaseline = parseScheduledModelBaseline(request.target.scheduledModelBaseline);
  const permanentTarget: BoundSchedulePermanentTarget = savedBaseline && !savedBaseline.pendingBotProfileVersion
    ? {
        source: request.target.source,
        agentKind: makerToDbEngineKind(savedBaseline.agentKind),
        providerId: savedBaseline.providerId,
        model: savedBaseline.model,
        agentDeviceId: savedBaseline.agentDeviceId === undefined
          ? (request.target.agentDeviceId ?? null)
          : savedBaseline.agentDeviceId,
      }
    : {
        source: request.target.source,
        agentKind: request.target.agentKind === 'claude-code' ? 'cc' : request.target.agentKind,
        providerId: request.target.providerId,
        model: request.target.model,
        agentDeviceId: request.target.agentDeviceId ?? null,
      };

  if (request.target.source === 'bot' && isPluginEngineKind(permanentTarget.agentKind)) {
    return { kind: 'follow-target' };
  }

  const permanentSelection = await ports.readPermanentBinding(request.sessionId, permanentTarget);
  if (
    permanentSelection
    && permanentSelection.type === 'route'
    && permanentSelection.id === request.groupId
    && !permanentSelection.deviceId
  ) {
    return { kind: 'follow-target' };
  }

  const sshHostId = request.target.remoteHostId || undefined;
  const location = request.localOnly || sshHostId ? { agentDeviceId: null } : undefined;
  const excludeCandidate: NonNullable<ModelGroupResolveLimits['excludeCandidate']> = candidate =>
    !sshHostId && ports.sourceStatus?.(candidate).kind === 'disabled';
  const currentDbAgentKind = asModelGroupAgentKind(request.target.agentKind);
  const sshBuiltinAgent = sshHostId && currentDbAgentKind && currentDbAgentKind !== 'acp'
    ? (currentDbAgentKind === 'cc' ? 'claude-code' : currentDbAgentKind)
    : undefined;
  const routeContext: ModelGroupResolveRequest['context'] = {
    scheduled: true,
    ...(request.effort ? { effort: request.effort } : {}),
    ...(request.fastMode ? { fastMode: request.fastMode } : {}),
  };

  const hasActiveScheduledBaseline = Boolean(savedBaseline && !savedBaseline.pendingBotProfileVersion);
  const hasRunNativeThread = !!request.target.sdkSessionId
    && typeof request.target.lastTurnEndedAt === 'number'
    && Number.isFinite(request.target.lastTurnEndedAt)
    && request.target.lastTurnEndedAt > 0;

  if (!request.retry && hasActiveScheduledBaseline && hasRunNativeThread && currentDbAgentKind && request.target.providerId && request.target.model) {
    const currentLocation = request.target.agentDeviceId || undefined;
    const nativeSessionId = currentDbAgentKind === 'acp' && !currentLocation && !sshHostId
      ? (request.target.sdkSessionId || undefined)
      : undefined;
    const currentAccountId = !currentLocation
      ? ports.readTaskAccount?.(request.sessionId, request.target.providerId, nativeSessionId)
      : undefined;
    const augmented = !location && !sshHostId && ports.augmentFailoverRoute
      ? ports.augmentFailoverRoute(targetRoute.route, config)
      : { route: targetRoute.route, failoverCovers: undefined };
    const baseRoute = currentDbAgentKind === 'acp' && !currentLocation && !sshHostId && nativeSessionId && currentAccountId
      ? withContinuingPluginCandidate(augmented.route, config, {
          agentKind: currentDbAgentKind,
          providerId: request.target.providerId,
          model: request.target.model,
          accountId: currentAccountId,
        })
      : augmented.route;
    const constrainedRoute: ModelGroupRoute = {
      ...baseRoute,
      candidates: baseRoute.candidates.map((candidate) => {
        if (excludeCandidate(candidate)) return { ...candidate, off: true };
        if (location && (candidate.agentDeviceId ?? null) !== location.agentDeviceId) {
          return { ...candidate, off: true };
        }
        if (candidate.agentKind === 'acp' && isDisallowedPluginEngineDeviceId(candidate.agentDeviceId)) {
          return { ...candidate, off: true };
        }
        if (sshHostId && (candidate.agentKind === 'acp' || candidate.agentKind !== currentDbAgentKind)) {
          return { ...candidate, off: true };
        }
        return candidate;
      }),
    };
    const currentBaseKey = modelGroupCandidateKey({
      agentKind: currentDbAgentKind,
      providerId: request.target.providerId,
      model: request.target.model,
      agentDeviceId: currentLocation,
    });
    const exactAccountMatches: number[] = [];
    const baseMatches: number[] = [];
    for (let idx = 0; idx < constrainedRoute.candidates.length; idx += 1) {
      const candidate = constrainedRoute.candidates[idx];
      if (candidate.off) continue;
      if (modelGroupCandidateBaseKey(modelGroupCandidateKey(candidate)) !== currentBaseKey) continue;
      if (currentAccountId && candidate.accountId === currentAccountId) {
        exactAccountMatches.push(idx);
      } else if (!candidate.accountId) {
        baseMatches.push(idx);
      }
    }
    const matchingIndices = exactAccountMatches.length > 0 ? exactAccountMatches : baseMatches;
    if (matchingIndices.length > 0) {
      const primaryCandidate = constrainedRoute.candidates[matchingIndices[0]];
      const currentKey = modelGroupCandidateKey(primaryCandidate);
      const continuingSession = currentDbAgentKind === 'acp' && !currentLocation && !sshHostId
        ? {
            key: currentKey,
            sessionId: request.sessionId,
            ...(nativeSessionId ? { nativeSessionId } : {}),
          }
        : undefined;
      const facts = await ports.candidateFacts(constrainedRoute, routeContext, {
        ...(sshHostId ? { sshHostId } : {}),
        cachedQuota: true,
        continuingSourceKey: currentKey,
        ...(continuingSession ? { continuingSession } : {}),
        ...(augmented.failoverCovers?.size ? { failoverCovers: augmented.failoverCovers } : {}),
      });
      const fullPick = pickModelGroupCandidate(constrainedRoute, facts, {
        now,
        lastPickedKey: currentKey,
        needsImage: false,
      });
      const idleMs = typeof request.target.lastTurnEndedAt === 'number'
        && Number.isFinite(request.target.lastTurnEndedAt)
        && request.target.lastTurnEndedAt > 0
        ? now - request.target.lastTurnEndedAt
        : null;
      const knownContextTokens = typeof request.target.contextTokens === 'number'
        && Number.isFinite(request.target.contextTokens)
        ? request.target.contextTokens
        : 0;
      for (const idx of matchingIndices) {
        const candidate = constrainedRoute.candidates[idx];
        const fact = facts[idx];
        const traceEntry = fullPick.trace[idx];
        const cooling = typeof fact?.coolingUntilMs === 'number' && fact.coolingUntilMs > now;
        const belowReserve = isBelowReserveInTrace(traceEntry)
          || quotaBelowReserve(fact?.windows, fact?.inner, candidateReservePercent(constrainedRoute, candidate), now).hit;
        if (!fact || fact.available !== true || isLimitedInTrace(traceEntry) || belowReserve || cooling) continue;
        const cacheTtlMs = promptCacheTtlMsForProvider({
          type: fact.providerType ?? null,
          id: candidate.providerId,
          model: candidate.model,
        }) || DEFAULT_PROMPT_CACHE_TTL_MS;
        const currentWindow = fact.contextWindow ?? null;
        const staleAndHeavy = idleMs !== null
          && idleMs >= Math.max(cacheTtlMs, MODEL_GROUP_REVISIT_IDLE_MS)
          && !!currentWindow && currentWindow > 0
          && knownContextTokens >= currentWindow * MODEL_GROUP_REVISIT_CONTEXT_SHARE;
        if (staleAndHeavy) continue;
        return {
          kind: 'route',
          route: {
            agentKind: candidate.agentKind,
            model: candidate.model,
            providerId: candidate.providerId,
            ...(fact.effort ? { effort: fact.effort } : {}),
            ...(fact.fastMode ? { fastMode: fact.fastMode } : {}),
            agentDeviceId: candidate.agentDeviceId ?? null,
            ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
          },
        };
      }
    }
  }

  const { retry } = request;
  const retryFilter = retry ? createModelGroupRetryFilter(retry.failed, retry.attemptedKeys, retry) : undefined;
  const retryCandidate: ModelGroupResolveLimits['autoSwitchCandidate'] = retryFilter
    && (candidate => retryFilter(candidate) && !(retry?.builtinOnly && candidate.agentKind === 'acp'));
  const limits: ModelGroupResolveLimits = {
    ...(ports.sourceStatus && !sshHostId ? { excludeCandidate }
      : sshBuiltinAgent ? { acceptLocalModel: (_view, agent) => agent === sshBuiltinAgent } : {}),
    ...(retryCandidate ? { autoSwitchCandidate: retryCandidate } : {}),
  };
  const result = await ports.resolve(
    {
      selection,
      context: routeContext,
      ...(location ? { location } : {}),
      ...(sshHostId ? { sshHostId } : {}),
    },
    Object.keys(limits).length > 0 ? limits : undefined,
  );
  if (result.outcome === 'missing') {
    return { kind: 'missing' };
  }
  if (result.outcome !== 'routed') {
    const reasons = [...new Set(result.trace.filter((entry) => entry.state === 'skipped').map((entry) => entry.why))];
    return {
      kind: 'unavailable',
      groupName: result.groupName,
      message: formatUnavailableModelGroup(result.groupName, reasons),
    };
  }
  const { route } = result;
  return {
    kind: 'route',
    route: {
      agentKind: route.agentKind,
      model: route.model,
      providerId: route.providerId,
      ...(route.effort ? { effort: route.effort } : {}),
      ...(route.fastMode ? { fastMode: route.fastMode } : {}),
      agentDeviceId: route.agentDeviceId ?? null,
      ...(route.accountId ? { accountId: route.accountId } : {}),
    },
    ...(result.decisionId ? { decisionId: result.decisionId } : {}),
  };
}
