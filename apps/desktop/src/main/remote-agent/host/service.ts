import { agentNetPoolGuest, beginPoolTurn, capturePoolExecution, isAgentNetPoolGuest, poolModelAllowed } from '../../device-link/agentNetPoolGuest.js';
import { recordStandbyUsage, flushStandbyUsage } from '../../device-link/providerShareAvailabilityUsage.js';
import { prepareShareAvailability, acceptShareAvailability, beginShareAvailabilityTurn } from '../../device-link/providerShareAvailability.js';
import {
  assertMemberBudget,
  assertMemberTokenLimit,
  assertOwnerTokenLimit,
  memberBudgetAllows,
  memberBudgetDenial,
  ownerTokenLimitAllows,
} from '../../device-link/providerShareBudgetRuntime.js';
import { hasActiveMemberBudgetRestriction } from '../../../shared/providerShareBudget.js';
import { generateSharedSubscriptionImage } from '../../cindy-media/providerMediaRuntime.js';
import { listHostedDecisionModels, runHostedDecision } from '../../cindy-evaluate/remoteDecisionHost.js';
import { listRemoteHostedDecisions, type RemoteHostedDecisionModel } from '../../cindy-evaluate/remoteDecisionClient.js';
import { decisionsNativeFirst, unprefixDecisionModelId } from '../../cindy-evaluate/decisionModelExecution.js';
import { listRemoteHostedUtilityModels, pickHostedUtilityModel, type RemoteHostedUtilityModel } from '../../utility-model/remoteUtilityTextClient.js';
import { listHostedUtilityModels, runHostedUtilityText } from '../../utility-model/remoteUtilityTextHost.js';
import { onRemoteAgentLimitsChanged, readRemoteAgentLimitsState } from './limitsStore.js';
import { createGuestHomeRetentionSweeper, type GuestHomeRetentionSweeper } from './guestHomeRetention.js';
import { effectiveGuestHomeRetentionDays } from '../../../shared/remoteAgentLimits.js';
import path from 'node:path';
import { sharedTaskFailureReason, sharedTaskRecoveryError, sharedTaskRecoveryReason, type SharedTaskRecoveryReason, type SharedTaskRecoveryStage } from '../../../shared/sharedTaskRecovery.js';
import { createNativeHistoryTransfer } from '../nativeHistoryTransfer';
import { nativeHistoryStorage } from '../nativeHistoryStorage';
import { createProviderShareMemberPurger } from './providerShareMemberPurgeCore.js';
export { createProviderShareMemberPurger } from './providerShareMemberPurgeCore.js';
import { randomUUID } from 'node:crypto';

import { isProviderSharePeer, parseProviderSharePeer, providerShareGuestPeer, REMOTE_AGENT_KINDS, REMOTE_AGENT_PLUGIN_ENGINE_KIND, type RemoteAgentCaps, type RemoteAgentRequest } from '@cindy/device-link';
import {
  isPluginEngineModelTurnedOff,
  isPluginEngineOfferedRemotely,
  supportsPluginEngineHostToolsOnly,
  isPluginEngineOfferedToGuests,
} from '../../maker-host/pluginEngineRemoteUse.js';
import { isHostedPluginEngineSessionDispatchable } from '../../plugin-engine-accounts/agent.js';
import { onPluginEngineAccountsChanged } from '../../plugin-engine-accounts/runtime.js';
import type { Maker } from '@cindy/maker-core';
import { hostedStartOptions, startHostedAfterFastPolicy, type HostedContextWindowBudgetResolver } from './hostedStartOptions.js';
export { hostedStartOptions } from './hostedStartOptions.js';

import { getDeviceId } from '../../authManager.js';
import { createLogger } from '../../logger.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../../device-link/broadcast-tap.js';
import { revokeProviderShareControllers, setRemoteAgentHandler } from '../../device-link/dispatch.desktop.js';
import { getSelfDeviceId, remoteBackgroundInvoke } from '../../device-link/index.js';
import { withProviderShareGuestAccessSnapshot, getProviderShareHostLoadedSnapshot, onProviderShareHostChanged, ownedProviderShareGuestAccess, ownedProviderShareGuestDenial, providerShareGuestAccess, verifyProviderShareMemberGeneration } from '../../device-link/providerShareHost.js';
import { admitAgentNetProviderStandby, applyProviderShareDelegation, beginAgentNetStandbyTurn, clearProviderShareDelegations, delegatedProviderShareGuestAccess, delegatedProviderShareLeases, delegatedProviderShareModelAllowed, delegatedProviderShareReceiptAuthority, delegatedProviderShareSessionAllowed, delegatedProviderShareTaskAccess, invalidateProviderShareDelegation, locallyProvenProviderShareDelegation, releaseUnusedAgentNetStandby, revokeDelegatedProviderShareGuest } from '../../device-link/providerShareDelegatedAccess.js';
import { agentNetSharingRoute } from '../../device-link/agentNetSharing.js';
import { hasHostedLinkedProviderShare } from '../../device-link/agentNetLinkedShares.js';
import { isTemporaryProviderMetadataFailure } from '../../device-link/providerMetadataContinuity.js';
import { checkProviderShareDelegation, clearProviderShareDelegationChecks, grantProviderShareDelegation as requestDelegationGrant, providerShareOwnerKey, providerShareDelegationRetryAt, revokeProviderShareDelegation as requestDelegationRevoke } from '../../device-link/providerShareApi.js';
import { startProviderShareDelegationRechecks } from '../../device-link/providerShareDelegationChecks.js';
import { remoteModelAccess } from '../../device-link/remoteModelAccess.js';
import { handleProviderShareReshare, providerShareReshareAllows } from '../../device-link/providerShareReshare.js';
import { createProviderGroupGuestRelay } from '../../provider-group/guestRelay.js';
import { providerGroupReshare } from '../../provider-group/reshareRuntime.js';
import { getProviderGroupOwnerScope, hasProviderGroupContinuityHandler, readProviderRunningTurnsByProvider } from '../../provider-group/runtime.js';
import { effectiveConcurrencyLimit } from '../../../shared/providerGroup.js';
import { onProviderGroupChanged, readProviderGroup } from '../../provider-group/store.js';
import { bindGroupFastPolicy, bindLocalHostedGroupFastPolicy, groupFastPolicyForGrant, receiveGroupFastPolicy, startGroupFastPolicySync } from '../../provider-group/fastPolicyRuntime.js';
import { groupFastPolicyStore } from '../../provider-group/fastPolicyStore.js';
import { captureProviderManagementScope } from '../../provider-group/managementScope.js';
import { createSubscriptionFastPolicy } from '../../maker-host/subscription-fast-policy.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL, isPluginEngineProviderIdShape, parseSubscriptionSessionAccountView } from '../../../shared/subscriptionAccounts.js';
import { canSwitchHostedPluginEngineAccount, readBoundPluginEngineReserveHold } from '../../plugin-engine-accounts/runtime.js';
import { canSwitchHostedSubscriptionAccount, readBoundSubscriptionReserveHold } from '../../subscription-accounts/runtime.js';
import { resolveSubscriptionPoolProvider } from '../../subscription-accounts/placement.js';
import { readStandaloneCodexReserveHold } from '../../subscription-accounts/standaloneCodexReserve.js';
import { UNKNOWN_RESERVE_HOLD_PERCENT } from '../../device-link/providerShareReserveCore.js';
import { readHostProviderShareReserve, requireDesktopHostedReservePercent, resolveDesktopHostedReservePercent } from '../../device-link/providerShareReserveRuntime.js';
import { hostSessionIdFor } from './sessionIdentity.js';
import { canSwitchRelayMemberAccount } from './relayMemberAccountProbe.js';
import { getSessionProvider } from '../../maker-host/session-provider-store.js';
import { remoteAgentPollerFor } from '../controller/service';
import { RemoteAgentRunClient, type RemoteAgentInvoke } from '../controller/runClient.js';
import { getProviderShareUsageStore, installProviderShareUsageStore, type ProviderShareDirectReceiptRoute } from '../../device-link/providerShareUsageStore.js';
import { currentProviderPartyUsageStore, flushProviderPartyUsage } from '../../usage/providerPartyUsageStore.js';
import { onDeviceLinkSettingChanged, readDeviceLinkSettings } from '../../device-link/settings-store.desktop.js';
import { readTurnUsageResetAt } from '../../goal-host/usageLimit.js';
import { getDesktopProviderService } from '../../maker-host/createDesktopProviderService.js';
import { bindHostedSessionProvider, hasHostedSessionModelAccess } from '../../maker-host/session-provider-store.js';
import { hostedProviderOffersModel } from '../../maker-host/guest-provider-route-store.js';
import { isRemoteProviderInvocationAllowed } from '../../maker-host/remote-provider-access-store.js';
import { createGuestProviderRouteBinder, guestProviderModelIds, resolveGuestProviderId, resolveSharedProviderId } from './providerAccess';
import { createRemoteAgentHost, type GroupRelayLoad, type HostedStartInput, type RemoteAgentHost, type RemoteAgentHostDeps, type RunUsageRecord } from './runHost';
import { relayKeyFor, reshareKeyForGuest } from './groupRelay.js';
import { purgeClaudeHostedSessionArtifacts, purgeClaudeHostedTranscripts, purgePiHostedSubagentRuns } from './transcripts';
import { captureGeneratedImageStorage, generatedImageErrorCode, handleGeneratedImageArtifacts, prepareGeneratedImageTransport } from '../../cindy-media/generatedImageStorage';

const log = createLogger('remote-agent:host');

export const MAX_DIRECT_ROUTES = 4096;
export const MAX_DIRECT_STANDBY_ROUTES = 512;
export const MAX_DIRECT_STANDBY_ROUTES_PER_EXECUTOR = 128;
export const MAX_STANDBY_PREPARATIONS = 16;
const CAPACITY_WARN_INTERVAL_MS = 30_000;
const MAX_EXPIRED_REVOCATIONS = MAX_DIRECT_ROUTES;
const EXPIRED_REVOCATION_CONCURRENCY = 4;

let host: RemoteAgentHost | null = null;
let hostDisposal: Promise<void> = Promise.resolve();
let stopFastPolicySync: (() => void) | undefined;
let stopDirectRouteWatch: (() => void) | undefined;
let stopDirectModelWatch: (() => void) | undefined;
let stopDirectGroupWatch: (() => void) | undefined;
let stopDirectSettingsWatch: (() => void) | undefined;
let stopLimitsRetentionWatch: (() => void) | undefined;
let stopPluginAccountWatch: (() => void) | undefined;
let guestHomeRetentionSweeper: GuestHomeRetentionSweeper | undefined;
let directRouteSweep: ReturnType<typeof setInterval> | undefined;
let stopDelegationChecks: (() => void) | undefined;
let journalLifetime: AbortController | undefined;
let journalFollowup: ReturnType<typeof setTimeout> | undefined;
const journalRetries = new Map<string, { failures: number; retryAt: number }>();

function guestAccessForTask(controller: string, sessionId?: string) {
  return delegatedProviderShareGuestAccess(controller)
    ? sessionId ? delegatedProviderShareTaskAccess(controller, sessionId) : null
    : providerShareGuestAccess(controller);
}

function providerOpenTo(_controller: string, providerId: string): boolean {
  return isRemoteProviderInvocationAllowed(providerId);
}

function guestAllows(controller: string, providerId: string, sessionId?: string): boolean {
  const access = guestAccessForTask(controller, sessionId);
  return !!access && access.providerId === providerId && isRemoteProviderInvocationAllowed(providerId);
}

function shareTaskModelAllowed(controller: string, model: string, sessionId?: string): boolean {
  if (!isProviderSharePeer(controller)) return true;
  if (isAgentNetPoolGuest(controller)) return poolModelAllowed(controller, model);
  if (delegatedProviderShareGuestAccess(controller)) {
    return delegatedProviderShareModelAllowed(controller, model, sessionId);
  }
  return ownedProviderShareGuestAccess(controller) !== null;
}

export function installRemoteAgentHost(options: {
  getTextGenerator?: RemoteAgentHostDeps['getTextGenerator'];
  getMaker: () => Maker;
  userDataDir: string;
  managedSkills?: () => Promise<Array<{ command: string; dir: string }>>;
  settleContextWindowBudget: HostedContextWindowBudgetResolver;
  refreshModelCatalog?: () => Promise<unknown>;
  directRouteLimits?: {
    maxRoutes?: number;
    maxStandbyRoutes?: number;
    maxStandbyRoutesPerExecutor?: number;
    maxStandbyPreparations?: number;
  };
}): void {
  if (host) return;
  const maxDirectRoutes = Math.max(1, Math.min(MAX_DIRECT_ROUTES, options.directRouteLimits?.maxRoutes ?? MAX_DIRECT_ROUTES));
  const maxDirectStandbyRoutes = Math.max(1, Math.min(MAX_DIRECT_STANDBY_ROUTES, options.directRouteLimits?.maxStandbyRoutes ?? MAX_DIRECT_STANDBY_ROUTES));
  const maxStandbyRoutesPerExecutor = Math.max(1, Math.min(MAX_DIRECT_STANDBY_ROUTES_PER_EXECUTOR, options.directRouteLimits?.maxStandbyRoutesPerExecutor ?? MAX_DIRECT_STANDBY_ROUTES_PER_EXECUTOR));
  const maxStandbyPreparations = Math.max(1, Math.min(MAX_STANDBY_PREPARATIONS, options.directRouteLimits?.maxStandbyPreparations ?? MAX_STANDBY_PREPARATIONS));
  const lifetime = new AbortController();
  journalLifetime = lifetime;
  const grantProviderShareDelegation: typeof requestDelegationGrant = (input, options) =>
    requestDelegationGrant(input, { ...options, signal: AbortSignal.any([lifetime.signal]) });
  const revokeProviderShareDelegation: typeof requestDelegationRevoke = (input, options) =>
    requestDelegationRevoke(input, { background: true, ...options, signal: AbortSignal.any([lifetime.signal]) });
  const previousHostDisposal = hostDisposal;
  const usage = installProviderShareUsageStore(options.userDataDir);
  const isControllerAuthorized = (controller: string): boolean => {
    if (isProviderSharePeer(controller)) return providerShareGuestAccess(controller) !== null;
    const settings = readDeviceLinkSettings();
    return settings.remoteControlEnabled && !settings.revokedControllers.includes(controller);
  };
  const groupRelay = createProviderGroupGuestRelay({
    bindFastPolicy: bindGroupFastPolicy,
    scope: getProviderGroupOwnerScope,
    readGroup: readProviderGroup,
    connect: (agentDeviceId) => {
      const poller = remoteAgentPollerFor(agentDeviceId, remoteBackgroundInvoke, log);
      return { invoke: poller.invoke, poller };
    },
    readResetAt: (failure) => readTurnUsageResetAt(failure, Date.now(), { localTimeZoneTrusted: false }),
    readLocalReservePercent: readHostProviderShareReserve,
    reshareAllows: providerGroupReshare.allows,
    noteReshareDenied: providerGroupReshare.noteDenied,
    reshareNeedsUpdate: providerGroupReshare.needsUpdate,
    now: () => Date.now(),
    log,
  });
  stopDelegationChecks = startProviderShareDelegationRechecks({
    leases: delegatedProviderShareLeases,
    minRetryAt: providerShareDelegationRetryAt,
    async check(first) {
      const cloud = delegatedProviderShareLeases().find(item => item.peer === first.peer && item.sessionId === first.sessionId)?.lease.availability;
      if (cloud) {
        await prepareShareAvailability(first.peer);
        const lease = delegatedProviderShareLeases().find(item => item.peer === first.peer && item.sessionId === first.sessionId)?.lease;
        return { active: !!lease, ownerDeviceId: lease?.ownerDeviceId };
      }
      const peer = parseProviderSharePeer(first.peer);
      const deviceId = getSelfDeviceId();
      if (peer?.role !== 'guest' || !deviceId) throw new Error('Provider share executor is unavailable');
      return checkProviderShareDelegation({ shareId: peer.shareId, memberId: peer.memberId,
        guestDeviceId: peer.deviceId, executorDeviceId: deviceId }, first.lease.generation,
        { background: true, ...(first.lease.linkedShareAgentNet ? { linkedShareAgentNet: true } : {}) });
    },
    invalidate: item => {
      invalidateProviderShareDelegation(item.peer, item.sessionId, item.lease.nonce);
      if (!providerShareGuestAccess(item.peer)) {
        void revokeProviderShareControllers(peer => peer === item.peer, false).catch(() => undefined);
      }
    },
  });
  const directRoutes = new Map<string, {
    shareId: string; memberId: string; guestDeviceId: string; executorDeviceId: string;
    providerId: string; groupProviderId: string; memberKey: string; agentKind: string;
    model: string; sessionId: string; expiresAt: number;
    generation: string;
    load?: GroupRelayLoad; lastStatusAt: number; standbyLimit?: number | null; standbyOnly?: true; linkedShareAgentNet?: true;
  }>();
  const pendingUsage = new Map<string, { owner: string; request: Extract<RemoteAgentRequest, { op: 'direct-usage' }>;
    at: number; sending: boolean }>();
  const sendPendingUsage = (id: string) => {
    const receipt = pendingUsage.get(id);
    if (!receipt || receipt.sending) return;
    receipt.sending = true;
    void groupRelay.connect(receipt.owner).invoke([receipt.request]).then(() => {
      pendingUsage.delete(id);
    }).catch(() => {
      receipt.sending = false;
    });
  };
  const allocations = new Map<string, Promise<void>>();
  const reservedDirectRoutes = new Set<string>();
  let standbyPreparations = 0;
  const standbyInFlightByExecutor = new Map<string, number>();
  const DIRECT_ALLOCATION_MAX_ATTEMPTS = 3;
  const directTaskContext = (controller: string, sessionId: string) => {
    lifetime.signal.throwIfAborted();
    const peer = parseProviderSharePeer(controller);
    const access = ownedProviderShareGuestAccess(controller);
    const settings = readDeviceLinkSettings();
    const ownerDeviceId = getSelfDeviceId();
    const snapshot = getProviderShareHostLoadedSnapshot();
    if (!ownerDeviceId || !snapshot) throw sharedTaskRecoveryError('owner', 'authorization');
    if (!access) {
      const denial = ownedProviderShareGuestDenial(controller);
      const refused = denial !== null && [
        'not-guest-peer', 'self-device', 'share-unknown', 'share-on-other-device',
        'member-not-active', 'remote-control-off', 'provider-not-remote',
      ].includes(denial);
      throw sharedTaskRecoveryError('owner', refused ? 'denied' : 'authorization');
    }
    if (peer?.role !== 'guest'
      || access.shareId !== peer.shareId || access.memberId !== peer.memberId
      || !settings.remoteControlEnabled || settings.revokedControllers.includes(peer.deviceId)
      || !isRemoteProviderInvocationAllowed(access.providerId)) {
      throw sharedTaskRecoveryError('owner', 'denied');
    }
    const identity = { ownerScope: providerShareOwnerKey(), ownerDeviceId,
      shareId: peer.shareId, memberId: peer.memberId, guestDeviceId: peer.deviceId, sessionId };
    const joinedAt = snapshot.find((share) => share.shareId === peer.shareId)
      ?.members.find((member) => member.memberId === peer.memberId)?.joinedAt;
    if (!joinedAt || !usage.memberGenerationReady(identity, joinedAt)) {
      throw sharedTaskRecoveryError('owner', 'authorization');
    }
    const location = usage.findDirectTaskLocation(identity);
    if (location && (location.providerId !== access.providerId
      || usage.pendingDirectCleanupFor(identity.ownerScope, location))) {
      throw sharedTaskRecoveryError('owner', 'history');
    }
    return { identity, location, access, joinedAt };
  };
  const directTargetAllowed = (route: Pick<ProviderShareDirectReceiptRoute,
    'ownerScope' | 'ownerDeviceId' | 'shareId' | 'memberId' | 'guestDeviceId' | 'sessionId'
    | 'providerId' | 'executorDeviceId' | 'executorProviderId' | 'memberKey'>): boolean =>
    readProviderGroup(route.providerId)?.members.some((member) => member.kind === 'device'
      && !member.paused
      && member.key === route.memberKey && member.agentDeviceId === route.executorDeviceId
      && member.providerId === route.executorProviderId) === true;
  const liveDirectTargetAllowed = (route: NonNullable<ReturnType<typeof directRoutes.get>>) =>
    directTargetAllowed({ ...route, ownerScope: providerShareOwnerKey(), ownerDeviceId: getSelfDeviceId() ?? '',
      providerId: route.groupProviderId, executorProviderId: route.providerId });
  const standbyLimitFor = (providerId: string, memberKey: string, executorDeviceId: string, executorProviderId: string) => {
    const member = readProviderGroup(providerId)?.members.find(row => row.kind === 'device' && !row.paused
      && row.key === memberKey && row.agentDeviceId === executorDeviceId && row.providerId === executorProviderId);
    if (!member) return undefined;
    const limit = effectiveConcurrencyLimit(member);
    return Number.isFinite(limit) ? limit : null;
  };
  const disarmDirectStandby = (route: NonNullable<ReturnType<typeof directRoutes.get>>) => {
    const { shareId, memberId, guestDeviceId, executorDeviceId, providerId, model, sessionId, generation } = route;
    return groupRelay.connect(executorDeviceId).invoke([{
      op: 'delegate', action: 'disarm-standby', shareId, memberId, guestDeviceId, providerId, model, sessionId, generation,
    }]);
  };
  const delegationGrants = new Map<string, Promise<void>>();
  const withDelegationGrant = async <T>(linkKey: string, work: () => Promise<T>): Promise<T> => {
    while (delegationGrants.has(linkKey)) await delegationGrants.get(linkKey);
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    delegationGrants.set(linkKey, turn);
    try { return await work(); }
    finally {
      if (delegationGrants.get(linkKey) === turn) delegationGrants.delete(linkKey);
      release();
    }
  };
  const directSwitchIssued = new Map<string, { generation: string; executorDeviceId: string;
    at: number; token: string; ownerScope: string; confirmed?: true }>();
  const directSwitchPending = new Map<string, Promise<{ token?: string; generation?: string }>>();
  const directSwitchAttempts = new Map<string, number>();
  const capacityWarnState = new Map<string, { lastAt: number; suppressed: number }>();
  const warnCapacity = (bucket: string, message: string, meta: Record<string, unknown>) => {
    const now = Date.now();
    const state = capacityWarnState.get(bucket);
    if (state && now >= state.lastAt && now - state.lastAt < CAPACITY_WARN_INTERVAL_MS) {
      state.suppressed += 1;
      return;
    }
    const suppressed = state?.suppressed ?? 0;
    capacityWarnState.set(bucket, { lastAt: now, suppressed: 0 });
    log.warn(message, { ...meta, suppressed });
  };
  const reportReserveFailure = (stage: string, code: string) =>
    warnCapacity(`hosted_reserve:${stage}:${code}`, 'hosted reserve check could not read the quota', { stage, code });
  type DirectRouteEntry = NonNullable<ReturnType<typeof directRoutes.get>>;
  const expiredRevocations = new Map<string, DirectRouteEntry>();
  let drainingExpiredRevocations = 0;
  const drainExpiredRevocations = () => {
    if (lifetime.signal.aborted) {
      expiredRevocations.clear();
      return;
    }
    while (drainingExpiredRevocations < EXPIRED_REVOCATION_CONCURRENCY && expiredRevocations.size > 0) {
      const first = expiredRevocations.entries().next().value as [string, DirectRouteEntry] | undefined;
      if (!first) break;
      const [dedupeKey, route] = first;
      expiredRevocations.delete(dedupeKey);
      drainingExpiredRevocations += 1;
      const { shareId, memberId, guestDeviceId, executorDeviceId, providerId, model, sessionId, generation } = route;
      void Promise.allSettled([
        revokeUnusedDirectPair(route),
        (async () => {
          await groupRelay.connect(executorDeviceId).invoke([{
            op: 'delegate', action: 'revoke', shareId, memberId, guestDeviceId, providerId, model, sessionId, generation,
          }]);
        })(),
      ]).finally(() => {
        drainingExpiredRevocations -= 1;
        if (lifetime.signal.aborted) {
          expiredRevocations.clear();
        } else if (expiredRevocations.size > 0) {
          queueMicrotask(drainExpiredRevocations);
        }
      });
    }
  };
  const enqueueExpiredRevocation = (route: DirectRouteEntry) => {
    if (lifetime.signal.aborted) return;
    const dedupeKey = JSON.stringify([
      route.shareId, route.memberId, route.guestDeviceId, route.sessionId, route.executorDeviceId, route.generation,
    ]);
    if (expiredRevocations.has(dedupeKey)) return;
    if (expiredRevocations.size >= MAX_EXPIRED_REVOCATIONS) {
      const oldest = expiredRevocations.keys().next().value;
      if (oldest !== undefined) expiredRevocations.delete(oldest);
    }
    expiredRevocations.set(dedupeKey, route);
    queueMicrotask(drainExpiredRevocations);
  };
  const purgeExpiredDirectRoutes = (now = Date.now()): number => {
    let purged = 0;
    for (const [key, route] of directRoutes) {
      if (route.expiresAt > now) continue;
      if (allocations.has(key) || directSwitchPending.has(key)) continue;
      directRoutes.delete(key);
      route.load?.release();
      enqueueExpiredRevocation(route);
      purged += 1;
    }
    return purged;
  };
  const revokeDirectRoute = (key: string, route: NonNullable<ReturnType<typeof directRoutes.get>>): Promise<void> => {
    directRoutes.delete(key);
    route.load?.release();
    const { shareId, memberId, guestDeviceId, executorDeviceId, providerId, model, sessionId } = route;
    void revokeUnusedDirectPair(route).catch(() => undefined);
    return groupRelay.connect(executorDeviceId).invoke([{
      op: 'delegate', action: 'revoke', shareId, memberId, guestDeviceId, providerId, model, sessionId,
      generation: route.generation,
    }]).then(() => undefined).catch(() => undefined);
  };
  const previousDirectRouteAllowed = (route: ProviderShareDirectReceiptRoute): boolean => {
    const settings = readDeviceLinkSettings();
    const peer = providerShareGuestPeer(route.shareId, route.memberId, route.guestDeviceId);
    const access = ownedProviderShareGuestAccess(peer);
    return !lifetime.signal.aborted && route.ownerScope === providerShareOwnerKey() && route.ownerDeviceId === getSelfDeviceId()
      && route.expiresAt > Date.now() && settings.remoteControlEnabled
      && usage.memberGenerationReady(route, route.memberJoinedAt)
      && usage.listActiveDirectReceiptRoutes(route.ownerScope).some((saved) => saved.ownerDeviceId === route.ownerDeviceId
        && saved.shareId === route.shareId && saved.memberId === route.memberId && saved.guestDeviceId === route.guestDeviceId
        && saved.sessionId === route.sessionId && saved.executorDeviceId === route.executorDeviceId && saved.generation === route.generation)
      && !usage.pendingDirectCleanupFor(route.ownerScope, route)
      && !settings.revokedControllers.includes(route.executorDeviceId)
      && access?.providerId === route.providerId
      && isRemoteProviderInvocationAllowed(route.providerId)
      && remoteModelAccess.allowsDelegatedExecution(route.providerId, route.model, route.memberId)
      && directTargetAllowed(route);
  };
  const assertCommittedDirectRoute = (route: ProviderShareDirectReceiptRoute): void => {
    const current = directTaskContext(providerShareGuestPeer(route.shareId, route.memberId,
      route.guestDeviceId), route.sessionId);
    if (current.identity.ownerScope !== route.ownerScope || current.identity.ownerDeviceId !== route.ownerDeviceId
      || current.joinedAt !== route.memberJoinedAt || !previousDirectRouteAllowed(route)
      || (!route.standbyOnly && (current.location?.generation !== route.generation
      || current.location.executorDeviceId !== route.executorDeviceId
      || current.location.executorProviderId !== route.executorProviderId
      || current.location.providerId !== route.providerId || current.location.model !== route.model
      || current.location.memberKey !== route.memberKey || current.location.agentKind !== route.agentKind))) {
      throw new Error('Provider share access changed during commit');
    }
  };
  type DirectPairTask = Pick<ProviderShareDirectReceiptRoute,
    'shareId' | 'memberId' | 'guestDeviceId' | 'executorDeviceId' | 'sessionId' | 'generation' | 'linkedShareAgentNet'>;
  const hasValidDirectSibling = (route: DirectPairTask): boolean => {
    const sameGuest = (other: DirectPairTask) => other.shareId === route.shareId
      && other.memberId === route.memberId && other.guestDeviceId === route.guestDeviceId;
    for (const live of directRoutes.values()) {
      if (!sameGuest(live) || live.sessionId === route.sessionId
        || live.executorDeviceId !== route.executorDeviceId) continue;
      if (previousDirectRouteAllowed({ ...live, ownerScope: providerShareOwnerKey(),
        ownerDeviceId: getSelfDeviceId() ?? '', providerId: live.groupProviderId,
        executorProviderId: live.providerId })) return true;
    }
    const latest = new Map<string, ProviderShareDirectReceiptRoute>();
    for (const saved of usage.listActiveDirectReceiptRoutes(providerShareOwnerKey())) {
      if (sameGuest(saved) && saved.sessionId !== route.sessionId
        && saved.ownerDeviceId === getSelfDeviceId()) latest.set(saved.sessionId, saved);
    }
    return [...latest.values()].some((saved) => saved.committedAt !== undefined
      && saved.executorDeviceId === route.executorDeviceId && previousDirectRouteAllowed(saved));
  };
  const revokeUnusedDirectPair = (route: DirectPairTask): Promise<void> => {
    return hasValidDirectSibling(route) ? Promise.resolve() : revokeProviderShareDelegation({
      shareId: route.shareId, memberId: route.memberId, guestDeviceId: route.guestDeviceId,
      executorDeviceId: route.executorDeviceId, generation: route.generation,
      ...(route.linkedShareAgentNet ? { linkedShareAgentNet: true } : {}),
    });
  };
  const restorePreviousDirectGrant = async (previous: ProviderShareDirectReceiptRoute) => {
    if (!previousDirectRouteAllowed(previous)) throw new Error('Previous provider share route is no longer allowed');
    const delegation = { shareId: previous.shareId, memberId: previous.memberId,
      guestDeviceId: previous.guestDeviceId, executorDeviceId: previous.executorDeviceId };
    if (usage.pendingDirectCleanupFor(previous.ownerScope, delegation)) {
      throw new Error('Previous provider share task is pending deletion');
    }
    const memberJoinedAt = previous.memberJoinedAt ?? getProviderShareHostLoadedSnapshot()
      ?.find((share) => share.shareId === previous.shareId)?.members.find((member) => member.memberId === previous.memberId)?.joinedAt;
    if (!memberJoinedAt) throw new Error('Previous provider share membership is unavailable');
    const granted = await grantProviderShareDelegation(delegation,
      { background: true, ...(previous.linkedShareAgentNet ? { linkedShareExecutor: true } : {}) });
    const restored: ProviderShareDirectReceiptRoute = {
      ownerScope: previous.ownerScope, ownerDeviceId: previous.ownerDeviceId, ...delegation, memberJoinedAt,
      sessionId: previous.sessionId, agentKind: previous.agentKind,
      executorProviderId: previous.executorProviderId, providerId: previous.providerId,
      memberKey: previous.memberKey, model: previous.model,
      generation: granted.generation, expiresAt: granted.expiresAt,
      ...(granted.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
      ...(previous.standbyOnly ? { standbyOnly: true as const } : {}),
    };
    const { invoke } = groupRelay.connect(previous.executorDeviceId);
    let grantAttempted = false;
    try {
      await verifyProviderShareMemberGeneration({ ...delegation, joinedAt: memberJoinedAt });
      const caps = await RemoteAgentRunClient.caps(invoke);
      const agentKind = REMOTE_AGENT_KINDS.find(kind => kind === previous.agentKind);
      const limit = previous.standbyLimit;
      const standby = agentKind && limit !== undefined && caps.directGuestStandby
        && standbyLimitFor(previous.providerId, previous.memberKey, previous.executorDeviceId, previous.executorProviderId) === limit
        ? { agentKind, limit, ...(previous.standbyOnly ? { only: true as const } : {}) } : undefined;
      if (previous.standbyOnly && !standby) throw new Error('Previous standby permission is no longer supported');
      if (standby) restored.standbyLimit = standby.limit;
      const cleanupEpoch = await usage.registerDirectReceiptRoute(restored);
      if (!previousDirectRouteAllowed(previous)) throw new Error('Previous provider share route is no longer allowed');
      const fastPolicy = caps.subscriptionFastPolicyCache ? await groupFastPolicyForGrant(previous.providerId) : undefined;
      if (!caps.subscriptionFastPolicyCache) await bindGroupFastPolicy({ group: previous.providerId, deviceId: previous.executorDeviceId,
        sessionId: previous.sessionId, providerShareGuest: {
          shareId: previous.shareId, memberId: previous.memberId, guestDeviceId: previous.guestDeviceId,
        } });
      if (!previousDirectRouteAllowed(previous)) throw new Error('Previous provider share route is no longer allowed');
      grantAttempted = true;
      await invoke([{ op: 'delegate', action: 'grant', ...delegation,
        providerId: previous.executorProviderId, model: previous.model,
        sessionId: previous.sessionId, generation: granted.generation, cleanupEpoch,
        ...(granted.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
        ...(fastPolicy ? { fastPolicy } : {}), ...(standby ? { standby } : {}) }]);
      if (!previousDirectRouteAllowed(previous)) throw new Error('Previous provider share route is no longer allowed');
      await usage.commitDirectReceiptRoute(restored);
      assertCommittedDirectRoute(restored);
      return restored;
    } catch (error) {
      const revokes = [revokeUnusedDirectPair(restored)];
      if (grantAttempted) revokes.push(invoke([{ op: 'delegate', action: 'revoke', ...delegation,
        providerId: previous.executorProviderId, model: previous.model,
        sessionId: previous.sessionId, generation: granted.generation }]).then(() => undefined));
      await Promise.allSettled(revokes);
      try { await usage.markDirectReceiptRouteRevoked(restored); }
      catch (revokeError) { log.warn('provider group failed restoration journal revocation will retry', {
        error: String(revokeError),
      }); }
      throw error;
    }
  };
  const dropLiveDirectReceiptRoute = (route: ProviderShareDirectReceiptRoute) => {
    const key = JSON.stringify([providerShareGuestPeer(route.shareId, route.memberId,
      route.guestDeviceId), route.sessionId]);
    const live = directRoutes.get(key);
    if (live?.generation !== route.generation || live.executorDeviceId !== route.executorDeviceId) return;
    directRoutes.delete(key);
    live.load?.release();
    directSwitchIssued.delete(key);
  };
  const revokeRetiredDirectReceiptRoutes = (key: string, routes: ProviderShareDirectReceiptRoute[]): Promise<void> => {
    const live = directRoutes.get(key);
    if (live) {
      directRoutes.delete(key);
      live.load?.release();
    }
    const targets = [...routes];
    if (live && !targets.some((route) => route.generation === live.generation
      && route.executorDeviceId === live.executorDeviceId)) {
      targets.push({ ownerScope: providerShareOwnerKey(), ownerDeviceId: getSelfDeviceId() ?? '',
        shareId: live.shareId, memberId: live.memberId, guestDeviceId: live.guestDeviceId,
        executorDeviceId: live.executorDeviceId, executorProviderId: live.providerId,
        providerId: live.groupProviderId, memberKey: live.memberKey, agentKind: live.agentKind,
        model: live.model, sessionId: live.sessionId, generation: live.generation,
        expiresAt: live.expiresAt, ...(live.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}) });
    }
    const revocations: Promise<void>[] = [];
    for (const route of targets) {
      try {
        revocations.push(revokeDirectRoute(key, {
          shareId: route.shareId, memberId: route.memberId, guestDeviceId: route.guestDeviceId,
          executorDeviceId: route.executorDeviceId, providerId: route.executorProviderId,
          groupProviderId: route.providerId, memberKey: route.memberKey, agentKind: route.agentKind,
          model: route.model, sessionId: route.sessionId, generation: route.generation,
          expiresAt: route.expiresAt, lastStatusAt: Date.now(),
          ...(route.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
        }));
      } catch (error) {
        log.warn('provider group retired direct route remote revocation failed', {
          executorDeviceId: route.executorDeviceId, error: String(error),
        });
      }
    }
    directSwitchIssued.delete(key);
    return Promise.all(revocations).then(() => undefined);
  };
  const retireDirectReceiptRoutes = async (routes: ProviderShareDirectReceiptRoute[]) => {
    for (const route of routes) {
      try {
        await usage.markDirectReceiptRouteRevoked(route);
        dropLiveDirectReceiptRoute(route);
      }
      catch (error) { log.warn('provider group superseded route journal revocation will retry', {
        error: String(error),
      }); }
    }
  };
  const settlePendingDirectCleanup = async (delegation: {
    shareId: string; memberId: string; guestDeviceId: string; executorDeviceId: string;
  }, invoke: RemoteAgentInvoke): Promise<boolean> => {
    const ownerScope = providerShareOwnerKey();
    const pending = usage.pendingDirectCleanupFor(ownerScope, delegation);
    if (!pending) return false;
    await invoke([{ op: 'forget', directGuest: {
      shareId: pending.shareId, memberId: pending.memberId,
      guestDeviceId: pending.guestDeviceId, forgetId: pending.pendingId,
      cleanupEpoch: pending.cleanupEpoch,
    } }]);
    for (const saved of usage.listActiveDirectReceiptRoutes(ownerScope)) {
      if (saved.shareId === delegation.shareId && saved.memberId === delegation.memberId
        && saved.guestDeviceId === delegation.guestDeviceId
        && saved.executorDeviceId === delegation.executorDeviceId) {
        await revokeProviderShareDelegation({ ...delegation, generation: saved.generation,
          ...(saved.linkedShareAgentNet ? { linkedShareAgentNet: true } : {}) });
        await usage.markDirectReceiptRouteRevoked(saved);
      }
    }
    for (const [key, route] of directRoutes) {
      if (route.shareId === delegation.shareId && route.memberId === delegation.memberId
        && route.guestDeviceId === delegation.guestDeviceId
        && route.executorDeviceId === delegation.executorDeviceId) {
        directRoutes.delete(key);
        route.load?.release();
        directSwitchIssued.delete(key);
      }
    }
    await usage.acknowledgeDirectCleanup(pending);
    return true;
  };
  const restoreDirectRoute = (controller: string, sessionId: string) => {
    const key = JSON.stringify([controller, sessionId]);
    const live = directRoutes.get(key);
    if (live) {
      if (!usage.pendingDirectCleanupFor(providerShareOwnerKey(), live)) return live;
      directRoutes.delete(key);
      live.load?.release();
      return null;
    }
    const peer = parseProviderSharePeer(controller);
    const self = getSelfDeviceId();
    const settings = readDeviceLinkSettings();
    if (peer?.role !== 'guest' || !self || !settings.remoteControlEnabled
      || settings.revokedControllers.includes(peer.deviceId) || !getProviderShareHostLoadedSnapshot()) return null;
    const saved = usage.listActiveDirectReceiptRoutes(providerShareOwnerKey())
      .filter((route) => route.ownerDeviceId === self
        && route.shareId === peer.shareId && route.memberId === peer.memberId
        && route.guestDeviceId === peer.deviceId && route.sessionId === sessionId)
      .reduce<(ReturnType<typeof usage.listActiveDirectReceiptRoutes>[number]) | null>((last, route) =>
        !last || (last.createdAt ?? 0) <= (route.createdAt ?? 0) ? route : last, null);
    const access = ownedProviderShareGuestAccess(controller);
    if (!saved || saved.committedAt === undefined
      || usage.pendingDirectCleanupFor(saved.ownerScope, saved)
      || access?.providerId !== saved.providerId
      || !isRemoteProviderInvocationAllowed(saved.providerId)
      || !remoteModelAccess.allowsDelegatedExecution(saved.providerId, saved.model, saved.memberId)
      || !directTargetAllowed(saved)) return null;
    const load = saved.standbyOnly ? undefined : groupRelay.trackRun(saved.providerId, saved.memberKey);
    const route = { shareId: saved.shareId, memberId: saved.memberId, guestDeviceId: saved.guestDeviceId,
      executorDeviceId: saved.executorDeviceId, providerId: saved.executorProviderId,
      groupProviderId: saved.providerId, memberKey: saved.memberKey, agentKind: saved.agentKind,
      model: saved.model, sessionId: saved.sessionId, expiresAt: saved.expiresAt,
      generation: saved.generation, load, standbyOnly: saved.standbyOnly, standbyLimit: saved.standbyLimit,
      linkedShareAgentNet: saved.linkedShareAgentNet, lastStatusAt: Date.now() };
    directRoutes.set(key, route);
    return route;
  };
  let reconcileAfterAllocation = false;
  let reconcilingJournal = false;
  let reconcileJournalAgain = false;
  const reconcileDirectJournal = async () => {
    if (lifetime.signal.aborted) return;
    if (reconcilingJournal) { reconcileJournalAgain = true; return; }
    const self = getSelfDeviceId();
    if (!self) return;
    const settings = readDeviceLinkSettings();
    if (!getProviderShareHostLoadedSnapshot() && settings.remoteControlEnabled) return;
    reconcilingJournal = true;
    try {
      await usage.preload?.();
      type JournalRoute = ReturnType<typeof usage.listActiveDirectReceiptRoutes>[number];
      const rows = usage.listActiveDirectReceiptRoutes(providerShareOwnerKey())
        .filter((route) => route.ownerDeviceId === self);
      const routeOrder = new Map(rows.map((route, index) => [route, index]));
      const sessionKey = (route: JournalRoute) => JSON.stringify([
        route.shareId, route.memberId, route.guestDeviceId, route.sessionId]);
      const pairKey = (route: JournalRoute) => JSON.stringify([
        route.shareId, route.memberId, route.guestDeviceId, route.executorDeviceId]);
      const sessionExecutorKey = (route: JournalRoute) => JSON.stringify([
        sessionKey(route), route.executorDeviceId]);
      const retryKey = (route: JournalRoute) => {
        const previous = latestExecutor.get(sessionExecutorKey(route));
        return JSON.stringify([route.ownerScope, route.ownerDeviceId, sessionExecutorKey(route), route.generation,
          route.committedAt === undefined && previous && previousDirectRouteAllowed(previous) ? 'restore' : 'retire']);
      };
      const attemptKeys = new Map<JournalRoute, string>();
      const failed = new Set<string>();
      const defer = (route: JournalRoute, error?: unknown) => {
        const key = attemptKeys.get(route) ?? retryKey(route);
        if (failed.has(key)) return;
        failed.add(key);
        const failures = Math.min((journalRetries.get(key)?.failures ?? 0) + 1, 5);
        const delay = Math.min(300_000, 15_000 * 2 ** (failures - 1));
        const supplied = error && typeof error === 'object' && 'retryAt' in error ? error.retryAt : 0;
        journalRetries.set(key, { failures, retryAt: performance.now() + Math.max(
          delay + Math.floor(Math.random() * delay * 0.2),
          providerShareDelegationRetryAt() - Date.now(),
          typeof supplied === 'number' && Number.isFinite(supplied) ? supplied - Date.now() : 0,
        ) });
      };
      const latestSession = new Map<string, JournalRoute>();
      const latestExecutor = new Map<string, JournalRoute>();
      const latestPair = new Map<string, JournalRoute>();
      for (const route of rows) {
        const addLatest = (map: Map<string, JournalRoute>, id: string) => { map.set(id, route); };
        addLatest(latestSession, sessionKey(route));
        if (route.committedAt !== undefined) {
          addLatest(latestExecutor, sessionExecutorKey(route));
        }
        addLatest(latestPair, pairKey(route));
      }
      const valid = (route: JournalRoute): boolean => {
        if (route.committedAt === undefined || latestSession.get(sessionKey(route)) !== route
          || usage.pendingDirectCleanupFor(route.ownerScope, route)
          || !settings.remoteControlEnabled
          || settings.revokedControllers.includes(route.executorDeviceId)) return false;
        const peer = providerShareGuestPeer(route.shareId, route.memberId, route.guestDeviceId);
        const live = directRoutes.get(JSON.stringify([peer, route.sessionId]));
        if (live && (live.executorDeviceId !== route.executorDeviceId || live.expiresAt > route.expiresAt)) return false;
        const access = ownedProviderShareGuestAccess(peer);
        return access?.providerId === route.providerId
          && isRemoteProviderInvocationAllowed(route.providerId)
          && remoteModelAccess.allowsDelegatedExecution(route.providerId, route.model, route.memberId)
          && (!route.standbyOnly || route.standbyLimit !== undefined
            && route.standbyLimit === standbyLimitFor(route.providerId, route.memberKey, route.executorDeviceId, route.executorProviderId))
          && directTargetAllowed(route);
      };
      const jobs = new Map<string, JournalRoute[]>();
      for (const route of [...latestExecutor.values(), ...rows.filter((row) => row.committedAt === undefined)]) {
        const key = pairKey(route);
        const group = jobs.get(key) ?? [];
        group.push(route);
        jobs.set(key, group);
      }
      const activeRetries = new Set(rows.map(retryKey));
      for (const [key, retry] of journalRetries) if (!activeRetries.has(key)
        && retry.retryAt + 300_000 <= performance.now()) journalRetries.delete(key);
      const reconcileRoute = async (route: JournalRoute) => {
        if (allocations.has(JSON.stringify([
          providerShareGuestPeer(route.shareId, route.memberId, route.guestDeviceId), route.sessionId,
        ]))) { reconcileAfterAllocation = true; return; }
        if (route.committedAt === undefined && latestSession.get(sessionKey(route)) !== route) return;
        if (route.committedAt !== undefined && rows.some((candidate) =>
          candidate.committedAt === undefined && sessionKey(candidate) === sessionKey(route)
            && (candidate.createdAt ?? 0) >= (route.createdAt ?? 0))) return;
        if (route.committedAt === undefined) {
          const previous = [...rows].reverse().find((candidate) => candidate.committedAt !== undefined
            && routeOrder.get(candidate)! < routeOrder.get(route)!
            && sessionExecutorKey(candidate) === sessionExecutorKey(route));
          if (previous && previousDirectRouteAllowed(previous)) {
            let recovered = false;
            let deferred = false;
            try {
              await withDelegationGrant(pairKey(route), async () => {
                const key = JSON.stringify([providerShareGuestPeer(route.shareId, route.memberId,
                  route.guestDeviceId), route.sessionId]);
                if (allocations.has(key)) { reconcileAfterAllocation = true; deferred = true; return; }
                const current = usage.listActiveDirectReceiptRoutes(providerShareOwnerKey());
                const pending = current.filter((candidate) => sessionKey(candidate) === sessionKey(route));
                if (pending.at(-1)?.generation !== route.generation
                  || !pending.some((candidate) => candidate.generation === previous.generation)
                  || !previousDirectRouteAllowed(previous)) { deferred = true; return; }
                const restored = await restorePreviousDirectGrant(previous);
                const live = directRoutes.get(key);
                if (live?.generation === previous.generation) directRoutes.set(key, {
                  ...live, generation: restored.generation, expiresAt: restored.expiresAt, standbyLimit: restored.standbyLimit,
                });
                await retireDirectReceiptRoutes(pending.filter((candidate) =>
                  candidate.executorDeviceId === route.executorDeviceId));
                recovered = true;
              });
            } catch (error) {
              defer(route, error);
              log.warn('provider group previous direct route restoration failed', {
                executorDeviceId: route.executorDeviceId, error: String(error),
              });
            }
            if (recovered || deferred) return;
            if (usage.listActiveDirectReceiptRoutes(providerShareOwnerKey())
              .some((candidate) => candidate.generation !== route.generation
                && sessionKey(candidate) === sessionKey(route)
                && (candidate.createdAt ?? 0) > (route.createdAt ?? 0))) {
              dropLiveDirectReceiptRoute(previous);
              return;
            }
            if (previousDirectRouteAllowed(previous)) {
              dropLiveDirectReceiptRoute(previous);
              const revokes = await Promise.allSettled([
                groupRelay.connect(route.executorDeviceId).invoke([{ op: 'delegate', action: 'revoke',
                  shareId: route.shareId, memberId: route.memberId, guestDeviceId: route.guestDeviceId,
                  providerId: route.executorProviderId, model: route.model, sessionId: route.sessionId,
                  generation: route.generation }]),
                revokeUnusedDirectPair(route),
              ]);
              if (revokes.some((result) => result.status === 'rejected')) {
                defer(route);
                log.warn('provider group provisional direct revocation will retry', {
                  executorDeviceId: route.executorDeviceId,
                });
              }
              return;
            }
          }
        }
        if (valid(route)) {
          if (route.standbyLimit !== undefined && route.standbyLimit !== standbyLimitFor(
            route.providerId, route.memberKey, route.executorDeviceId, route.executorProviderId)) {
            const live = restoreDirectRoute(providerShareGuestPeer(route.shareId, route.memberId, route.guestDeviceId), route.sessionId);
            if (live?.standbyLimit !== undefined) {
              await disarmDirectStandby(live);
              live.standbyLimit = undefined;
            }
          }
          for (const old of rows) if (old !== route
            && routeOrder.get(old)! < routeOrder.get(route)!
            && sessionExecutorKey(old) === sessionExecutorKey(route)) {
            await usage.markDirectReceiptRouteRevoked(old);
            dropLiveDirectReceiptRoute(old);
          }
          return;
        }
        const serverRevoke = latestPair.get(pairKey(route)) === route;
        const retiring = rows.filter(old => routeOrder.get(old)! <= routeOrder.get(route)!
          && sessionExecutorKey(old) === sessionExecutorKey(route));
        const work = [(async () => {
          const { invoke } = groupRelay.connect(route.executorDeviceId);
          for (const old of retiring) await invoke([{ op: 'delegate', action: 'revoke',
            shareId: old.shareId, memberId: old.memberId, guestDeviceId: old.guestDeviceId,
            providerId: old.executorProviderId, model: old.model, sessionId: old.sessionId,
            generation: old.generation }]);
        })()];
        if (serverRevoke) work.push(revokeUnusedDirectPair(route));
        const outcomes = await Promise.allSettled(work);
        if (outcomes.some((outcome) => outcome.status === 'rejected')) {
          defer(route, outcomes.find((outcome) => outcome.status === 'rejected')?.reason);
          log.warn('provider group direct revocation will retry', { executorDeviceId: route.executorDeviceId });
          return;
        }
        for (const old of retiring) {
          await usage.markDirectReceiptRouteRevoked(old);
          dropLiveDirectReceiptRoute(old);
        }
      };
      const groups = [...jobs.values()];
      let nextGroup = 0;
      await Promise.all(Array.from({ length: Math.min(16, groups.length) }, async () => {
        while (nextGroup < groups.length) {
          const group = groups[nextGroup++]!;
          for (const route of group) {
            if (lifetime.signal.aborted) return;
            if (!valid(route)) dropLiveDirectReceiptRoute(route);
            const key = retryKey(route);
            if ((journalRetries.get(key)?.retryAt ?? 0) > performance.now()) continue;
            attemptKeys.set(route, key);
            try {
              await reconcileRoute(route);
              if (!failed.has(key)) journalRetries.delete(key);
            }
            catch (error) {
              defer(route, error);
              log.warn('provider group direct journal route reconciliation failed', {
                executorDeviceId: route.executorDeviceId, error: String(error),
              });
            }
          }
        }
      }));
    } catch (error) {
      log.warn('provider group direct journal reconciliation failed', { error: String(error) });
    } finally {
      reconcilingJournal = false;
      if (reconcileJournalAgain) {
        reconcileJournalAgain = false;
        if (!lifetime.signal.aborted && !journalFollowup) {
          journalFollowup = setTimeout(() => {
            journalFollowup = undefined;
            void reconcileDirectJournal();
          }, 0);
          journalFollowup.unref?.();
        }
      }
    }
  };
  stopDirectRouteWatch = onProviderShareHostChanged(() => {
    if (!getProviderShareHostLoadedSnapshot()) return;
    for (const [key, route] of directRoutes) {
      const access = ownedProviderShareGuestAccess(providerShareGuestPeer(route.shareId, route.memberId, route.guestDeviceId));
      if (!access || access.providerId !== route.groupProviderId || route.expiresAt <= Date.now()
        || !remoteModelAccess.allowsDelegatedExecution(route.groupProviderId, route.model, route.memberId)) revokeDirectRoute(key, route);
    }
    void reconcileDirectJournal();
  }, { accessOnly: true });
  stopDirectModelWatch = remoteModelAccess.subscribe(() => {
    for (const [key, route] of directRoutes) {
      if (!remoteModelAccess.allowsDelegatedExecution(route.groupProviderId, route.model, route.memberId)) revokeDirectRoute(key, route);
    }
    void reconcileDirectJournal();
  });
  stopDirectGroupWatch = onProviderGroupChanged((providerId) => {
    for (const [key, route] of directRoutes) {
      if (route.groupProviderId !== providerId) continue;
      if (!liveDirectTargetAllowed(route)) {
        revokeDirectRoute(key, route);
      }
    }
    void reconcileDirectJournal();
  });
  stopDirectSettingsWatch = onDeviceLinkSettingChanged((changed) => {
    if (changed !== 'remoteControlEnabled' && changed !== 'revokedControllers') return;
    const settings = readDeviceLinkSettings();
    for (const [key, route] of directRoutes) {
      if (!settings.remoteControlEnabled || settings.revokedControllers.includes(route.executorDeviceId)) {
        revokeDirectRoute(key, route);
      }
    }
    void reconcileDirectJournal();
  });
  directRouteSweep = setInterval(() => {
    void reconcileDirectJournal();
    for (const [id, receipt] of pendingUsage) {
      if (receipt.at + 30 * 60_000 <= Date.now()) pendingUsage.delete(id);
      else sendPendingUsage(id);
    }
    const now = Date.now();
    for (const [key, route] of directRoutes) {
      const access = getProviderShareHostLoadedSnapshot()
        ? providerShareGuestAccess(providerShareGuestPeer(route.shareId, route.memberId, route.guestDeviceId)) : null;
      const disallowed = !liveDirectTargetAllowed(route)
        || (getProviderShareHostLoadedSnapshot() && (!access || access.providerId !== route.groupProviderId
          || !remoteModelAccess.allowsDelegatedExecution(route.groupProviderId, route.model, route.memberId)));
      if (disallowed) {
        revokeDirectRoute(key, route);
      } else if (route.expiresAt <= now) {
        if (!allocations.has(key) && !directSwitchPending.has(key)) {
          directRoutes.delete(key);
          route.load?.release();
          enqueueExpiredRevocation(route);
        }
      } else if (now - route.lastStatusAt > 150_000) route.load?.setRunning(false);
    }
  }, 60_000);
  (directRouteSweep as { unref?: () => void }).unref?.();
  const runsRoot = path.join(options.userDataDir, 'remote-agent');
  const listGuestHostedModels = async <Model extends { id: string; providerId: string }>(
    controller: string,
    isAllowed: (providerId: string, model: string) => boolean,
    options: { relay?: string } | undefined,
    source: {
      listLocal(providerId: string, isAllowed: (providerId: string, model: string) => boolean): Model[];
      supportsMember(caps: RemoteAgentCaps): boolean;
      listMember(invoke: (command: RemoteAgentRequest) => Promise<unknown>, options: { relay: string; reshareKey?: string }): Promise<Model[]>;
    },
  ): Promise<Model[]> => {
    const access = guestAccessForTask(controller);
    if (!access) return [];
    const group = !options?.relay ? readProviderGroup(access.providerId) : null;
    if (!group) return source.listLocal(access.providerId, isAllowed);
    const reshareKey = reshareKeyForGuest(controller);
    const relay = relayKeyFor(controller);
    const memberResults = await Promise.all(group.members.map(async (member): Promise<Model[]> => {
      if (member.paused) return [];
      if (member.kind === 'local' || !member.agentDeviceId) {
        return source.listLocal(member.providerId, (_providerId, model) => isAllowed(access.providerId, model));
      }
      if (member.kind === 'share' && !providerGroupReshare.allows(member.agentDeviceId, reshareKey)) return [];
      const { invoke } = groupRelay.connect(member.agentDeviceId);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const listed = await Promise.race([
          RemoteAgentRunClient.caps(invoke).then(caps => source.supportsMember(caps)
            ? source.listMember(command => invoke([command]), {
              relay,
              ...(member.kind === 'share' && reshareKey ? { reshareKey } : {}),
            })
            : []),
          new Promise<Model[]>(resolve => { timer = setTimeout(() => resolve([]), 4_000); }),
        ]);
        return listed.filter(item => item.providerId === member.providerId);
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    }));
    return memberResults.flat()
      .filter(model => isAllowed(access.providerId, model.id))
      .map(model => ({ ...model, providerId: access.providerId }));
  };

  host = createRemoteAgentHost({
    getTextGenerator: options.getTextGenerator,
    textReservePercent: providerId => resolveDesktopHostedReservePercent({ providerId, guest: false }),
    runtimeSelectionDeviceId: getSelfDeviceId,
    nativeHistory: createNativeHistoryTransfer(path.join(options.userDataDir, 'native-history-transfers'), nativeHistoryStorage(options.userDataDir)),
    fastPolicy: receiveGroupFastPolicy,
    prepareImageEvent: (sessionId, event, upstream, retainForRecovery) => prepareGeneratedImageTransport(`remote:${sessionId}`, event, { upstream, retainForRecovery, invoke: remoteBackgroundInvoke }),
    imageArtifacts: async (sessionId, request) => {
      try { return await handleGeneratedImageArtifacts(sessionId, request, remoteBackgroundInvoke); }
      catch (error) { throw new Error(generatedImageErrorCode(error)); }
    },
    readLimits: () => readRemoteAgentLimitsState().value,
    isAgentAvailable: (kind) => {
      try {
        return options.getMaker().listAvailableAgents().includes(kind);
      } catch {
        return false;
      }
    },
    pluginEngines: {
      supportsHostToolsOnly: supportsPluginEngineHostToolsOnly,
      canUse: (controller) => {
        if (!isProviderSharePeer(controller)) return isControllerAuthorized(controller);
        const access = ownedProviderShareGuestAccess(controller);
        return !!access && isControllerAuthorized(controller) && isPluginEngineOfferedToGuests(access.providerId);
      },
      isOffered: (providerId, controller, model) => {
        if (!isControllerAuthorized(controller)) return false;
        if (isPluginEngineModelTurnedOff(providerId, model)) return false;
        if (isProviderSharePeer(controller)) {
          const access = ownedProviderShareGuestAccess(controller);
          return !!access
            && access.providerId === providerId
            && isPluginEngineOfferedToGuests(providerId)
            && (model === undefined || remoteModelAccess.allows(providerId, model, access.memberId));
        }
        return isPluginEngineOfferedRemotely(providerId)
          && (model === undefined || remoteModelAccess.allows(providerId, model));
      },
      isSessionCurrent: (providerId, hostSessionId) =>
        isHostedPluginEngineSessionDispatchable(providerId, hostSessionId),
      assertBudget: (providerId, controller) => {
        if (!isProviderSharePeer(controller)) return;
        const access = ownedProviderShareGuestAccess(controller);
        if (access?.providerId === providerId) assertMemberTokenLimit(providerId, access.memberId);
      },
      start: (input) => options.getMaker().startHostedAgentSession(REMOTE_AGENT_PLUGIN_ENGINE_KIND,
        hostedStartOptions(input)),
    },
    ...(options.managedSkills ? { managedSkills: options.managedSkills } : {}),
    startHosted: (input) => startHostedAfterFastPolicy(input, bindLocalHostedGroupFastPolicy,
      () => options.getMaker().startHostedAgentSession(input.kind, {
        ...hostedStartOptions(input),
        ...(input.options.contextWindowBudget !== undefined ? { contextWindowBudget: input.options.contextWindowBudget } : {}),
        fastModePolicy: createSubscriptionFastPolicy(input.hostSessionId,
          () => getSessionProvider(input.hostSessionId) ?? input.options.providerId, input.requireGroupFastPolicy),
      })),
    settleContextWindowBudget: options.settleContextWindowBudget,
    readHostedSessionProvider: (hostSessionId) => getSessionProvider(hostSessionId),
    forkHosted: (kind, opts) => options.getMaker().forkSdkSession(kind, opts),
    bindOwnerProviderRoute: bindHostedSessionProvider,
    ownerModelAllowed: (hostSessionId, providerId, kind, model) => hasHostedSessionModelAccess(hostSessionId)
      && hostedProviderOffersModel(hostSessionId, providerId, kind, model),
    isControllerAuthorized,
    withPollAuthorizationSnapshot: withProviderShareGuestAccessSnapshot,
    controllerTrust: (controller) => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    providerAccess: {
      models: async (kind, providerId, controller, sessionId) => {
        const views = await getDesktopProviderService().listProviders({ allowSideEffects: false });
        const access = isProviderSharePeer(controller) ? guestAccessForTask(controller, sessionId) : null;
        if (isProviderSharePeer(controller) && access?.providerId !== providerId) return [];
        return guestProviderModelIds(views, providerId, kind)
          .filter(model => isControllerAuthorized(controller) && providerOpenTo(controller, providerId)
            && shareTaskModelAllowed(controller, model, sessionId)
            && remoteModelAccess.allows(providerId, model, access?.memberId));
      },
      restricted: (providerId, controller, sessionId) => {
        try {
          if (isAgentNetPoolGuest(controller) || delegatedProviderShareGuestAccess(controller)) return true;
          const access = isProviderSharePeer(controller) ? guestAccessForTask(controller, sessionId) : null;
          const rule = remoteModelAccess.read(providerId, access?.memberId);
          return rule.models !== null || rule.providerModels !== null || hasActiveMemberBudgetRestriction(rule);
        } catch { return true; }
      },
      resolve: async (kind, model, providerId, controller, sessionId, context) => {
        const views = await getDesktopProviderService().listProviders({ allowSideEffects: false });
        const access = isProviderSharePeer(controller) ? guestAccessForTask(controller, sessionId) : null;
        const memberId = access?.memberId;
        const baseAllowed = (id: string) =>
          providerOpenTo(controller, id)
          && shareTaskModelAllowed(controller, model, sessionId)
          && remoteModelAccess.allows(id, model, memberId);
        if (isProviderSharePeer(controller)) {
          const delegated = sessionId ? delegatedProviderShareTaskAccess(controller, sessionId) : null;
          return resolveGuestProviderId(
            views,
            access?.providerId,
            (id) => {
              if (!guestAllows(controller, id, sessionId) || !baseAllowed(id)) return false;
              assertMemberBudget(id, model, memberId);
              return true;
            },
            kind,
            model,
            delegated || isAgentNetPoolGuest(controller) ? undefined : providerId,
            context,
          );
        }
        return resolveSharedProviderId(views, baseAllowed, kind, model, providerId, {
          ...context,
          quotaAllows: ownerTokenLimitAllows,
          assertQuota: assertOwnerTokenLimit,
        });
      },
      isAllowed: (providerId, controller, model, sessionId, purpose) => {
        const access = isProviderSharePeer(controller) ? guestAccessForTask(controller, sessionId) : null;
        const guest = isProviderSharePeer(controller);
        if (!(guest ? guestAllows(controller, providerId, sessionId) : isRemoteProviderInvocationAllowed(providerId))
          || !shareTaskModelAllowed(controller, model ?? '', sessionId)
          || !remoteModelAccess.allows(providerId, model ?? '', access?.memberId)) return false;
        if (guest) assertMemberBudget(providerId, model ?? '', access?.memberId);
        else if (purpose !== 'text-result') assertOwnerTokenLimit(providerId);
        return true;
      },
    },
    bindGuestProviderRoute: createGuestProviderRouteBinder({
      readProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
      guestAccess: guestAccessForTask,
      modelAllowed: shareTaskModelAllowed,
      modelRestricted: (controller, sessionId) => isAgentNetPoolGuest(controller) || delegatedProviderShareTaskAccess(controller, sessionId) !== null,
      ownerAllowed: isControllerAuthorized,
      providerAllowed: isRemoteProviderInvocationAllowed,
      modelAccess: remoteModelAccess,
      memberBudgetAllows,
      memberBudgetDenial,
      receiptMeteringAllowed: (controller, sessionId) => delegatedProviderShareTaskAccess(controller, sessionId) === null,
      recordRequestUsage: (controller, providerId, kind, sample) => {
        const pool = agentNetPoolGuest(controller);
        const peer = parseProviderSharePeer(pool?.grant.upstream ?? controller);
        if (isAgentNetPoolGuest(controller) && !pool) return;
        if (peer?.role === 'guest' && peer.memberId) usage.record(peer.shareId, peer.memberId,
          { providerId, kind, memberKey: 'local', samples: [{ ...sample, turns: 0, sdkCostUsd: 0 }] });
      },
    }),
    purgeHostedTranscripts: async (hostSessionIds, nativeIds) => {
      const assertCurrent = captureProviderManagementScope();
      const images = captureGeneratedImageStorage();
      for (const id of hostSessionIds) {
        for (const record of await images.journal.list(`remote:${id}`)) await images.release(record.scope, record.id);
      }
      await purgeClaudeHostedTranscripts(hostSessionIds);
      await purgeClaudeHostedSessionArtifacts(nativeIds);
      await purgePiHostedSubagentRuns(hostSessionIds, path.join(options.userDataDir, 'pi-agent-home'));
      await groupFastPolicyStore.forgetSessions(hostSessionIds, assertCurrent);
    },
    capturePoolGuestExecution: controller => capturePoolExecution(controller,
      (shareId, memberId, sample) => usage.record(shareId, memberId, sample)),
    recordGuestUsage: (controller, sample, sessionId) => {
      const peer = parseProviderSharePeer(controller);
      if (peer?.role === 'guest' && peer.memberId) {
        const authority = sessionId ? delegatedProviderShareReceiptAuthority(controller, sessionId) : null;
        if (authority?.availability && sessionId) {
          const upstream = authority.upstream && parseProviderSharePeer(authority.upstream);
          if (upstream && upstream.role === 'guest') usage.record(upstream.shareId, upstream.memberId, sample);
          void recordStandbyUsage({ shareId: peer.shareId, memberId: peer.memberId, guestDeviceId: peer.deviceId,
            sessionId, generation: authority.generation }, sample.samples).then(flushStandbyUsage)
            .catch(error => log.warn('standby usage persistence/upload unavailable', { error: String(error) }));
        } else if (authority && sessionId && sample.kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
          for (let i = 0; i < sample.samples.length; i += 64) {
            const usageId = randomUUID();
            const request: Extract<RemoteAgentRequest, { op: 'direct-usage' }> = {
              op: 'direct-usage', shareId: peer.shareId, memberId: peer.memberId,
              guestDeviceId: peer.deviceId, sessionId: authority.receiptSessionId ?? sessionId, generation: authority.generation, usageId,
              agentKind: sample.kind, samples: sample.samples.slice(i, i + 64),
            };
            if (pendingUsage.size >= 20_000) pendingUsage.delete(pendingUsage.keys().next().value!);
            pendingUsage.set(usageId, { owner: authority.ownerDeviceId, request, at: Date.now(), sending: false });
            sendPendingUsage(usageId);
          }
        } else if (ownedProviderShareGuestAccess(controller)) {
          usage.record(peer.shareId, peer.memberId, sample);
        } else {
          log.warn('provider share delegated usage could not be attributed to owner', {
            shareId: peer.shareId, memberId: peer.memberId,
          });
        }
      }
      else if (!peer) recordDeviceUsage(controller, sample, 'relay');
    },
    recordOwnerUsage: (controller, sample) => recordDeviceUsage(controller, sample, 'device'),
    groupRelay: {
      ...groupRelay,
      canSwitchMemberAccount: input => canSwitchRelayMemberAccount(getSelfDeviceId(), remoteBackgroundInvoke, input),
    },
    generateSharedImage: generateSharedSubscriptionImage,
    sharedImageMemberAllowed: (providerId, member, reshareKey) => {
      const current = readProviderGroup(providerId)?.members.find(candidate => candidate.key === member.memberKey);
      return !!current && !current.paused && current.providerId === member.providerId
        && (current.kind === 'local' ? !member.agentDeviceId :
          current.agentDeviceId === member.agentDeviceId
          && (current.kind === 'device' || providerGroupReshare.allows(member.agentDeviceId, reshareKey)));
    },
    decisions: {
      list: async (controller, isGuest, isAllowed, options) => {
        if (!isGuest) return listHostedDecisionModels({ isGuest: false, isAllowed });
        const merged = new Map<string, RemoteHostedDecisionModel>();
        for (const model of await listGuestHostedModels(controller, isAllowed, options, {
          listLocal: (guestProviderId, allowed) => listHostedDecisionModels({ isGuest: true, guestProviderId, isAllowed: allowed }),
          supportsMember: caps => caps.decisions === true,
          listMember: listRemoteHostedDecisions,
        })) {
          const key = unprefixDecisionModelId(model.id);
          const previous = merged.get(key);
          if (previous && (decisionsNativeFirst(previous, model) < 0
            || (previous.execution_mode === model.execution_mode && (previous.id === key || model.id !== key)))) continue;
          merged.set(key, { ...model, name: model.modelName });
        }
        return [...merged.values()].sort(decisionsNativeFirst);
      },
      supportsLocalModel: (providerId, model, executionMode) => listHostedDecisionModels({
        isGuest: true,
        guestProviderId: providerId,
        isAllowed: () => true,
      }).some(item => unprefixDecisionModelId(item.id) === unprefixDecisionModelId(model)
        && (!executionMode || item.execution_mode === executionMode)),
      run: (request, assertAllowed, signal, onUsage, ownComputer) =>
        runHostedDecision({ ...request, assertAllowed, signal, onUsage, ownComputer }),
    },
    utilityText: {
      list: async (controller, isGuest, isAllowed, options) => {
        if (!isGuest) return listHostedUtilityModels({ isGuest: false, isAllowed });
        const merged = new Map<string, RemoteHostedUtilityModel>();
        for (const { providerName: _providerName, ...model } of await listGuestHostedModels(controller, isAllowed, options, {
          listLocal: (guestProviderId, allowed) => listHostedUtilityModels({ isGuest: true, guestProviderId, isAllowed: allowed }),
          supportsMember: caps => caps.utilityText === true,
          listMember: listRemoteHostedUtilityModels,
        })) {
          const key = `${model.agentKind}\n${unprefixDecisionModelId(model.id)}`;
          if (!merged.has(key)) merged.set(key, model);
        }
        return [...merged.values()];
      },
      supportsLocalModel: (providerId, model, agentKind) => !!pickHostedUtilityModel(
        listHostedUtilityModels({ isGuest: true, guestProviderId: providerId, isAllowed: () => true }),
        { model, agentKind },
      ),
      run: (request, assertAllowed, signal, onUsage, ownComputer) =>
        runHostedUtilityText({ request, assertAllowed, signal, onUsage, ownComputer }),
    },
    decisionMemberAllowed: (providerId, member, reshareKey) => {
      const current = readProviderGroup(providerId)?.members.find(candidate => candidate.key === member.memberKey);
      return !!current && !current.paused && current.providerId === member.providerId
        && (current.kind === 'local' ? !member.agentDeviceId :
          current.agentDeviceId === member.agentDeviceId
          && (current.kind === 'device' || providerGroupReshare.allows(member.agentDeviceId, reshareKey)));
    },
    canSwitchLocalAccount: async ({ providerId, hostSessionId, model, nativeSessionId, trust, controllerReservePercent }) => {
      let reservePercent: number;
      try {
        reservePercent = await requireDesktopHostedReservePercent({
          providerId,
          controllerReserve: controllerReservePercent,
          guest: trust === 'guest',
          refreshCatalog: options.refreshModelCatalog,
        }) ?? 0;
      } catch {
        reportReserveFailure('replacement-reserve-setting', 'UNREADABLE');
        return false;
      }
      if (isPluginEngineProviderIdShape(providerId)) {
        return canSwitchHostedPluginEngineAccount(providerId, hostSessionId, model, nativeSessionId, reservePercent);
      }
      if (readProviderGroup(providerId)?.autoSwitch === false) return false;
      return await canSwitchHostedSubscriptionAccount(providerId, hostSessionId, model, reservePercent, nativeSessionId)
        && readProviderGroup(providerId)?.autoSwitch !== false;
    },
    checkHostedReserve: async ({ trust, providerId, hostSessionId, model, nativeSessionId, controllerReservePercent }) => {
      let effectiveReserve: number | undefined;
      let settingUnreadable = false;
      try {
        effectiveReserve = await requireDesktopHostedReservePercent({
          providerId,
          controllerReserve: controllerReservePercent,
          guest: trust === 'guest',
          refreshCatalog: options.refreshModelCatalog,
        });
      } catch {
        reportReserveFailure('reserve-setting', 'UNREADABLE');
        settingUnreadable = true;
        effectiveReserve = UNKNOWN_RESERVE_HOLD_PERCENT;
      }
      if (!effectiveReserve) return 'ok';
      let stage = 'plugin-account';
      try {
        let hold: Awaited<ReturnType<typeof readBoundPluginEngineReserveHold>> | null;
        if (isPluginEngineProviderIdShape(providerId)) {
          hold = await readBoundPluginEngineReserveHold(providerId, hostSessionId, model, effectiveReserve, nativeSessionId);
        } else {
          stage = 'account-pool-lookup';
          const pooled = resolveSubscriptionPoolProvider(providerId);
          stage = pooled ? 'pool-account' : 'separate-login';
          hold = await (pooled
            ? readBoundSubscriptionReserveHold(providerId, hostSessionId, model, effectiveReserve, nativeSessionId)
            : readStandaloneCodexReserveHold(providerId, model, effectiveReserve, reportReserveFailure));
        }
        if (!hold) return 'ok';
        if (settingUnreadable) return 'check-failed';
        return hold === 'quotaUnreadable' ? 'quota-unreadable' : 'below-reserve';
      } catch {
        reportReserveFailure(stage, 'FAILED');
        return 'check-failed';
      }
    },
    groupContinuity: hasProviderGroupContinuityHandler,
    directGuestExecution: {
      async prepareDelegatedOpen(controller, sessionId) {
        if (!delegatedProviderShareGuestAccess(controller) || locallyProvenProviderShareDelegation(controller)) return;
        await prepareShareAvailability(controller, { opportunistic: true, sessionId });
      },
      acceptDelegated: acceptShareAvailability,
      async beginDelegatedTurn(controller, sessionId, executionId, complete) {
        if (isAgentNetPoolGuest(controller)) return beginPoolTurn(controller, complete);
        await beginShareAvailabilityTurn(controller, sessionId, executionId, complete);
        await beginAgentNetStandbyTurn(controller, sessionId, readProviderRunningTurnsByProvider, complete);
      },
      admitStandby: (controller, request) => admitAgentNetProviderStandby(controller, request, readProviderRunningTurnsByProvider),
      releaseStandby: (controller, request) => releaseUnusedAgentNetStandby(controller, request.sessionId, request.generation),
      ownerScope: providerShareOwnerKey,
      async locate(controller, request) {
        const key = JSON.stringify([controller, request.sessionId]);
        while (allocations.has(key)) await allocations.get(key);
        const { location } = directTaskContext(controller, request.sessionId);
        return location ? { deviceId: location.executorDeviceId } : null;
      },
      async acceptRelay(controller, sessionId, hasNativeHistory) {
        const key = JSON.stringify([controller, sessionId]);
        while (allocations.has(key)) await allocations.get(key);
        let finish!: () => void;
        const turn = new Promise<void>((resolve) => { finish = resolve; });
        allocations.set(key, turn);
        let releaseLocation: (() => void) | null = null;
        try {
          const { identity, location } = directTaskContext(controller, sessionId);
          if (!location) return;
          if (hasNativeHistory) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Native history belongs to its original executor');
          releaseLocation = await usage.reserveDirectTaskLocation(location);
          if (!releaseLocation) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Provider share assignment changed');
          await withDelegationGrant(JSON.stringify([identity.shareId, identity.memberId,
            identity.guestDeviceId, location.executorDeviceId]), async () => {
            const current = directTaskContext(controller, sessionId);
            if (current.identity.ownerScope !== identity.ownerScope
              || current.identity.ownerDeviceId !== identity.ownerDeviceId
              || current.location?.generation !== location.generation) {
              throw new Error('[REMOTE_AGENT_UNAVAILABLE] Provider share assignment changed');
            }
            const routes = usage.listActiveDirectReceiptRoutes(identity.ownerScope).filter((route) =>
              route.ownerDeviceId === identity.ownerDeviceId && route.shareId === identity.shareId
              && route.memberId === identity.memberId && route.guestDeviceId === identity.guestDeviceId
              && route.sessionId === sessionId);
            for (const route of routes) await usage.markDirectReceiptRouteRevoked(route);
            if (!await usage.markDirectTaskRelayed(identity, location.generation)) {
              throw new Error('[REMOTE_AGENT_UNAVAILABLE] Provider share assignment changed');
            }
            void revokeRetiredDirectReceiptRoutes(key, routes);
          });
        } finally {
          releaseLocation?.();
          if (allocations.get(key) === turn) allocations.delete(key);
          finish();
        }
      },
      async allocate(controller, request, onPolicy) {
        await usage.preload?.();
        const preparing = request.op === 'standby-prepare';
        const requestedExecutor = request.op === 'allocate' ? request.preferredExecutorDeviceId : undefined;
        const unavailable = (reason: SharedTaskRecoveryReason, stage: SharedTaskRecoveryStage = 'allocation'): null => {
          if (requestedExecutor) throw sharedTaskRecoveryError(stage, reason);
          return null;
        };
        const routeKey = JSON.stringify([controller, request.sessionId]);
        while (allocations.has(routeKey)) await allocations.get(routeKey);
        const countStandbyByExecutor = (at: number) => {
          const counts = new Map<string, number>(standbyInFlightByExecutor);
          const seenStandbyKeys = new Set<string>();
          let liveTotal = 0;
          for (const [key, route] of directRoutes) {
            if (route.standbyOnly && route.expiresAt > at) {
              seenStandbyKeys.add(key);
              liveTotal += 1;
              counts.set(route.executorDeviceId, (counts.get(route.executorDeviceId) ?? 0) + 1);
            }
          }
          const self = getSelfDeviceId();
          if (self) {
            for (const saved of usage.listActiveDirectReceiptRoutes(providerShareOwnerKey())) {
              if (saved.ownerDeviceId !== self || !saved.standbyOnly || saved.committedAt === undefined || saved.expiresAt <= at) continue;
              const key = JSON.stringify([providerShareGuestPeer(saved.shareId, saved.memberId, saved.guestDeviceId), saved.sessionId]);
              if (seenStandbyKeys.has(key)) continue;
              seenStandbyKeys.add(key);
              liveTotal += 1;
              counts.set(saved.executorDeviceId, (counts.get(saved.executorDeviceId) ?? 0) + 1);
            }
          }
          return { total: liveTotal + standbyPreparations, liveTotal, counts };
        };
        let releaseLocation: (() => void) | null = null;
        let reservedRouteSlot = false;
        const releaseDirectRouteReservation = () => {
          if (!reservedRouteSlot) return;
          reservedDirectRoutes.delete(routeKey);
          reservedRouteSlot = false;
        };
        let reservedStandbyExecutor: string | undefined;
        const releaseStandbyReservation = () => {
          if (!reservedStandbyExecutor) return;
          const next = (standbyInFlightByExecutor.get(reservedStandbyExecutor) ?? 0) - 1;
          if (next > 0) standbyInFlightByExecutor.set(reservedStandbyExecutor, next);
          else standbyInFlightByExecutor.delete(reservedStandbyExecutor);
          reservedStandbyExecutor = undefined;
        };
        if (preparing) {
          const now = Date.now();
          const expiredPurged = purgeExpiredDirectRoutes(now);
          const { total: standbyCount } = countStandbyByExecutor(now);
          if (standbyPreparations >= maxStandbyPreparations || standbyCount >= maxDirectStandbyRoutes) {
            warnCapacity('standby_routes', 'provider group direct standby capacity reached', {
              stage: 'allocation',
              reason: 'standby_capacity',
              op: request.op,
              activeCount: directRoutes.size,
              expiredPurged,
              standbyCount,
              limit: maxDirectStandbyRoutes,
              inFlightPreparations: standbyPreparations,
              inFlightLimit: maxStandbyPreparations,
            });
            return null;
          }
          standbyPreparations++;
        }
        let finish!: () => void;
        const turn = new Promise<void>((resolve) => { finish = resolve; });
        allocations.set(routeKey, turn);
        try {
        const peer = parseProviderSharePeer(controller);
        const access = ownedProviderShareGuestAccess(controller);
        if (peer?.role !== 'guest' || !access || !isRemoteProviderInvocationAllowed(access.providerId)) return unavailable('denied');
        if (!remoteModelAccess.allowsDelegatedExecution(access.providerId, request.model, access.memberId)) {
          if (!remoteModelAccess.allows(access.providerId, request.model, access.memberId)) return unavailable('model');
          onPolicy?.(false);
          return unavailable('policy');
        }
        onPolicy?.(true);
        if (!directRoutes.has(routeKey)) {
          if (directRoutes.size + reservedDirectRoutes.size >= maxDirectRoutes) {
            const now = Date.now();
            const expiredPurged = purgeExpiredDirectRoutes(now);
            if (!directRoutes.has(routeKey) && directRoutes.size + reservedDirectRoutes.size >= maxDirectRoutes) {
              let standbyCount = 0;
              for (const route of directRoutes.values()) {
                if (route.standbyOnly && route.expiresAt > now) standbyCount += 1;
              }
              warnCapacity('direct_routes', 'provider group direct route table is full', {
                stage: 'allocation',
                reason: 'capacity',
                op: request.op,
                activeCount: directRoutes.size + reservedDirectRoutes.size,
                expiredPurged,
                standbyCount,
                limit: maxDirectRoutes,
              });
              return unavailable('capacity');
            }
          }
          reservedDirectRoutes.add(routeKey);
          reservedRouteSlot = true;
        }
        const { identity, location, joinedAt } = directTaskContext(controller, request.sessionId);
        const old = restoreDirectRoute(controller, request.sessionId) ?? undefined;
        if (directRoutes.has(routeKey)) releaseDirectRouteReservation();
        const group = readProviderGroup(access.providerId);
        const shareRoute = readDeviceLinkSettings().agentNetEnabled
          && (agentNetSharingRoute('provider-share', peer.shareId)
            || (request.linkedShareExecutor === true && hasHostedLinkedProviderShare(peer.shareId)));
        if (preparing && (!shareRoute || !group || location || old)) return null;
        if (old?.standbyOnly) return unavailable('history');
        const canPrepare = (selectedDevice?: string) => !!shareRoute && request.op === 'allocate' && request.prepareStandby
          && group?.members.some(member => member.kind === 'device' && !member.paused && member.agentDeviceId !== selectedDevice);
        if (location && (location.agentKind !== request.agentKind
          || (requestedExecutor && requestedExecutor !== location.executorDeviceId))) return unavailable('history');
        const activeDeviceMember = (
          candidateGroup: ReturnType<typeof readProviderGroup>,
          deviceId: string,
          providerId?: string,
          memberKey?: string,
        ) => candidateGroup?.members.some((member) => member.kind === 'device'
          && !member.paused
          && member.agentDeviceId === deviceId
          && (providerId === undefined || member.providerId === providerId)
          && (memberKey === undefined || member.key === memberKey)) === true;
        if (location && !activeDeviceMember(group, location.executorDeviceId, location.executorProviderId, location.memberKey)) {
          return unavailable('history');
        }
        const preferred = location?.executorDeviceId ?? requestedExecutor;
        if (preferred && !location && !activeDeviceMember(group, preferred)) return unavailable('history');
        if (preferred && readDeviceLinkSettings().revokedControllers.includes(preferred)) return unavailable('denied');
        const retained = old && old.expiresAt > Date.now() && old.groupProviderId === access.providerId
          && old.agentKind === request.agentKind && old.model === request.model
          && (!preferred || old.executorDeviceId === preferred)
          && liveDirectTargetAllowed(old);
        const standbyByExecutor = preparing ? countStandbyByExecutor(Date.now()).counts : undefined;
        if (preparing) {
          const hasStandbyHeadroom = group!.members.some(member => member.kind === 'device' && !member.paused
            && member.agentDeviceId !== null
            && member.agentDeviceId !== request.excludeExecutorDeviceId
            && (standbyByExecutor!.get(member.agentDeviceId) ?? 0) < maxStandbyRoutesPerExecutor);
          if (!hasStandbyHeadroom) {
            warnCapacity('standby_executor_routes', 'provider group executor standby headroom reached', {
              stage: 'allocation',
              reason: 'standby_executor_capacity',
              op: request.op,
              activeCount: directRoutes.size,
              standbyCount: [...standbyByExecutor!.values()].reduce((sum, count) => sum + count, 0),
              perExecutorLimit: maxStandbyRoutesPerExecutor,
            });
            return null;
          }
        }
        const canFallbackExecutor = !location && !retained && !preferred && !!group && group.autoSwitch !== false;
        const baseExclude = request.op === 'standby-prepare'
          ? new Set(group!.members.filter(member =>
              member.kind !== 'device' || member.agentDeviceId === request.excludeExecutorDeviceId
              || (member.agentDeviceId !== null && (standbyByExecutor!.get(member.agentDeviceId) ?? 0) >= maxStandbyRoutesPerExecutor)).map(member => member.key))
          : preferred
            ? new Set(group!.members.filter((member) => member.kind !== 'device'
              || member.agentDeviceId !== preferred).map((member) => member.key))
            : new Set<string>();
        const attemptedFailedDevices = new Set<string>();
        const failedMemberKeys = () => {
          const currentGroup = readProviderGroup(access.providerId) ?? group;
          return currentGroup
            ? currentGroup.members
              .filter((member) => member.kind === 'device' && !!member.agentDeviceId
                && attemptedFailedDevices.has(member.agentDeviceId))
              .map((member) => member.key)
            : [];
        };
        if (location) {
          releaseLocation = await usage.reserveDirectTaskLocation(location);
          if (!releaseLocation) return unavailable('history');
        }
        const maxAttempts = canFallbackExecutor ? DIRECT_ALLOCATION_MAX_ATTEMPTS : 1;
        const planSelected = async () => {
          if (location) {
            return { agentDeviceId: location.executorDeviceId, providerId: location.executorProviderId,
              memberKey: location.memberKey, sameAccount: true as const };
          }
          if (retained) {
            return { agentDeviceId: old.executorDeviceId, providerId: old.providerId,
              memberKey: old.memberKey, sameAccount: true as const };
          }
          const exclude = new Set([...baseExclude, ...failedMemberKeys()]);
          return groupRelay.plan({ kind: request.agentKind, model: request.model,
            direct: true, providerId: access.providerId, exclude, reserve: !preparing });
        };
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const selected = await planSelected();
        if (!selected || !('sameAccount' in selected) || !selected.sameAccount
          || (preferred && selected.agentDeviceId !== preferred)
          || attemptedFailedDevices.has(selected.agentDeviceId)) {
          if (selected && 'load' in selected) selected.load?.release();
          if (attempt > 1) return null;
          if (!preferred && canPrepare()) return { canPrepareStandby: true as const };
          return unavailable('history');
        }
        if (preparing) {
          const currentStandby = countStandbyByExecutor(Date.now()).counts;
          if ((currentStandby.get(selected.agentDeviceId) ?? 0) >= maxStandbyRoutesPerExecutor) {
            warnCapacity('standby_executor_routes', 'provider group executor standby headroom reached', {
              stage: 'allocation',
              reason: 'standby_executor_capacity',
              op: request.op,
              activeCount: directRoutes.size,
              standbyCount: [...currentStandby.values()].reduce((sum, count) => sum + count, 0),
              perExecutorLimit: maxStandbyRoutesPerExecutor,
            });
            return null;
          }
          reservedStandbyExecutor = selected.agentDeviceId;
          standbyInFlightByExecutor.set(
            reservedStandbyExecutor,
            (standbyInFlightByExecutor.get(reservedStandbyExecutor) ?? 0) + 1,
          );
        }
        let recoveryStage: SharedTaskRecoveryStage = 'capability';
        const allocationProgress: {
          step: 'caps' | 'cleanup' | 'server-grant' | 'server-verify'
            | 'journal-register' | 'fast-policy' | 'bind-fast-policy' | 'delegate-grant'
            | 'journal-commit' | 'finalize';
          hadPreviousReceipt: boolean;
          rollbackRateLimited: boolean;
        } = { step: 'caps', hadPreviousReceipt: false, rollbackRateLimited: false };
        try {
          const assertCurrent = (generation = location?.generation) => {
            const current = directTaskContext(controller, request.sessionId);
            const live = current.access;
            const currentGroup = readProviderGroup(access.providerId);
            if (current.identity.ownerScope !== identity.ownerScope || current.identity.ownerDeviceId !== identity.ownerDeviceId
              || current.joinedAt !== joinedAt
              || current.location?.generation !== generation
              || readDeviceLinkSettings().revokedControllers.includes(selected.agentDeviceId)
              || live.providerId !== access.providerId || !remoteModelAccess.allowsDelegatedExecution(live.providerId, request.model, live.memberId)) {
              throw sharedTaskRecoveryError('authorization', 'denied');
            }
            if (!activeDeviceMember(currentGroup, selected.agentDeviceId, selected.providerId, selected.memberKey)) {
              throw sharedTaskRecoveryError('allocation', 'history');
            }
          };
          const { invoke } = groupRelay.connect(selected.agentDeviceId);
          const caps = await RemoteAgentRunClient.caps(invoke);
          allocationProgress.step = 'cleanup';
          assertCurrent();
          if (!caps.directGuestExecution || !caps.guestRelay || (preparing && !caps.directGuestStandby)) {
            if (!requestedExecutor && 'load' in selected) selected.load?.release();
            if (!preferred && canPrepare(selected.agentDeviceId)) return { canPrepareStandby: true as const };
            return unavailable('unsupported', 'capability');
          }
          const delegation = { shareId: peer.shareId, memberId: peer.memberId,
            guestDeviceId: peer.deviceId, executorDeviceId: selected.agentDeviceId };
          const preparedShare = caps.directGuestStandby && shareRoute;
          recoveryStage = 'authorization';
          return await withDelegationGrant(JSON.stringify([delegation.shareId, delegation.memberId,
            delegation.guestDeviceId, delegation.executorDeviceId]), async () => {
          const ownerDeviceId = getSelfDeviceId();
          if (!ownerDeviceId) {
            if (!requestedExecutor && 'load' in selected) selected.load?.release();
            return unavailable('authorization', 'authorization');
          }
          const ownerScope = providerShareOwnerKey();
          const cleaned = await settlePendingDirectCleanup(delegation, invoke);
          assertCurrent();
          if (getSelfDeviceId() !== ownerDeviceId || providerShareOwnerKey() !== ownerScope) {
            throw new Error('Provider share owner changed');
          }
          const effectiveOld = directRoutes.get(routeKey) === old ? old : undefined;
          const effectiveRetained = !!(retained && effectiveOld && !cleaned);
          const previousReceipt = effectiveOld?.executorDeviceId === selected.agentDeviceId
            ? usage.listActiveDirectReceiptRoutes(providerShareOwnerKey()).find((saved) =>
              saved.ownerDeviceId === ownerDeviceId && saved.shareId === peer.shareId
              && saved.memberId === peer.memberId && saved.guestDeviceId === peer.deviceId
              && saved.sessionId === request.sessionId && saved.executorDeviceId === selected.agentDeviceId
              && saved.generation === effectiveOld.generation && saved.committedAt !== undefined)
            : undefined;
          allocationProgress.hadPreviousReceipt = Boolean(previousReceipt);
          const canUseStandby = (error: unknown) => shareRoute && request.op === 'allocate' && request.prepareStandby && !old && !preferred
            && (isTemporaryProviderMetadataFailure(error) || error instanceof TypeError
              || error instanceof Error && error.message === 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
          const allowLinkedExecutor = request.linkedShareExecutor === true && caps.linkedShareExecutor === true;
          allocationProgress.step = 'server-grant';
          let granted;
          try {
            granted = await grantProviderShareDelegation(delegation,
              allowLinkedExecutor ? { linkedShareExecutor: true } : undefined);
          }
          catch (error) {
            if (!canUseStandby(error)) throw error;
            assertCurrent();
            if ('load' in selected) selected.load?.release();
            return { standbyRetry: true as const };
          }
          const standbyLimit = preparedShare
            ? standbyLimitFor(access.providerId, selected.memberKey, selected.agentDeviceId, selected.providerId) : undefined;
          const standby = standbyLimit !== undefined
            ? { agentKind: request.agentKind, limit: standbyLimit, ...(preparing ? { only: true as const } : {}) } : undefined;
          const receiptRoute: ProviderShareDirectReceiptRoute = {
            ownerScope, ownerDeviceId,
            memberJoinedAt: joinedAt,
            ...delegation, sessionId: request.sessionId, agentKind: request.agentKind,
            executorProviderId: selected.providerId,
            providerId: access.providerId, memberKey: selected.memberKey,
            model: request.model, generation: granted.generation, expiresAt: granted.expiresAt,
            ...(granted.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
            ...(preparing ? { standbyOnly: true as const } : {}), standbyLimit,
          };
          let memberGrantAttempted = false;
          try {
            allocationProgress.step = 'server-verify';
            try { await verifyProviderShareMemberGeneration({ ...delegation, joinedAt }); }
            catch (error) {
              if (!canUseStandby(error)) throw error;
              assertCurrent();
              if ('load' in selected) selected.load?.release();
              return { standbyRetry: true as const };
            }
            assertCurrent();
            allocationProgress.step = 'journal-register';
            const cleanupEpoch = await usage.registerDirectReceiptRoute(receiptRoute);
            allocationProgress.step = 'fast-policy';
            const fastPolicy = caps.subscriptionFastPolicyCache ? await groupFastPolicyForGrant(access.providerId) : undefined;
            if (!caps.subscriptionFastPolicyCache) {
              allocationProgress.step = 'bind-fast-policy';
              await bindGroupFastPolicy({ group: access.providerId, deviceId: selected.agentDeviceId,
                sessionId: request.sessionId,
                providerShareGuest: { shareId: peer.shareId, memberId: peer.memberId, guestDeviceId: peer.deviceId } });
            }
            assertCurrent();
            if (preparing && !standby) throw new Error('Shared standby provider is no longer available');
            allocationProgress.step = 'delegate-grant';
            memberGrantAttempted = true;
            await invoke([{ op: 'delegate', action: 'grant', shareId: peer.shareId,
              memberId: peer.memberId, guestDeviceId: peer.deviceId, providerId: selected.providerId,
              model: request.model, sessionId: request.sessionId, generation: granted.generation, cleanupEpoch,
              ...(granted.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
              ...(fastPolicy ? { fastPolicy } : {}), ...(standby ? { standby } : {}) }]);
            allocationProgress.step = 'journal-commit';
            assertCurrent();
            await usage.commitDirectReceiptRoute(receiptRoute);
            allocationProgress.step = 'finalize';
            assertCurrent(preparing ? undefined : receiptRoute.generation);
            assertCommittedDirectRoute(receiptRoute);
            if (effectiveOld && !effectiveRetained) {
              if (effectiveOld.executorDeviceId !== selected.agentDeviceId) revokeDirectRoute(routeKey, effectiveOld);
              else effectiveOld.load?.release();
            }
            const load = preparing ? undefined : ('load' in selected ? selected.load : effectiveRetained ? effectiveOld?.load : undefined)
              ?? groupRelay.trackRun(access.providerId, selected.memberKey);
            if (!effectiveRetained) load?.setRunning(false);
            directRoutes.set(routeKey, { ...delegation, providerId: selected.providerId,
              groupProviderId: access.providerId, memberKey: selected.memberKey,
              agentKind: request.agentKind, model: request.model, sessionId: request.sessionId,
              expiresAt: granted.expiresAt, generation: granted.generation,
              load, standbyLimit, standbyOnly: receiptRoute.standbyOnly,
              ...(granted.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
              lastStatusAt: effectiveRetained ? effectiveOld!.lastStatusAt : Date.now() });
            releaseDirectRouteReservation();
            releaseStandbyReservation();
            const standbyCurrent = standby && standbyLimit === standbyLimitFor(access.providerId, selected.memberKey,
              selected.agentDeviceId, selected.providerId);
            if (standby && !standbyCurrent) {
              await disarmDirectStandby(directRoutes.get(routeKey)!);
            }
            if (previousReceipt) await retireDirectReceiptRoutes([previousReceipt]);
            assertCurrent(preparing ? undefined : receiptRoute.generation);
            assertCommittedDirectRoute(receiptRoute);
            return { deviceId: selected.agentDeviceId, generation: granted.generation,
              ...(granted.linkedShareAgentNet ? { linkedShareExecutor: true as const } : {}),
              ...(standbyCurrent ? { standby: true as const } : {}),
              ...(canPrepare(selected.agentDeviceId) ? { canPrepareStandby: true as const } : {}),
              leaseDurationMs: Math.min(30 * 60_000, Math.max(0, Math.floor(granted.expiresAt - Date.now()))) };
          } catch (error) {
            dropLiveDirectReceiptRoute(receiptRoute);
            let previousRestored = false;
            if (previousReceipt && previousDirectRouteAllowed(previousReceipt)) {
              try {
                const restored = await restorePreviousDirectGrant(previousReceipt);
                if (effectiveOld && directRoutes.get(routeKey) === effectiveOld) directRoutes.set(routeKey, {
                  ...effectiveOld, generation: restored.generation, expiresAt: restored.expiresAt, standbyLimit: restored.standbyLimit,
                  linkedShareAgentNet: restored.linkedShareAgentNet,
                });
                await retireDirectReceiptRoutes([previousReceipt, receiptRoute]);
                previousRestored = true;
              } catch (restoreError) {
                log.warn('provider group previous direct route restoration failed', {
                  executorDeviceId: selected.agentDeviceId, error: String(restoreError),
                });
              }
            }
            if (previousRestored) throw error;
            if (previousReceipt) dropLiveDirectReceiptRoute(previousReceipt);
            else if (effectiveOld && effectiveOld.executorDeviceId === selected.agentDeviceId
              && directRoutes.get(routeKey) === effectiveOld) {
              directRoutes.delete(routeKey);
              effectiveOld.load?.release();
              directSwitchIssued.delete(routeKey);
            }
            const revoked = await Promise.allSettled([
              invoke([{ op: 'delegate', action: 'revoke', shareId: peer.shareId,
                memberId: peer.memberId, guestDeviceId: peer.deviceId, providerId: selected.providerId,
                model: request.model, sessionId: request.sessionId, generation: granted.generation }]),
              revokeUnusedDirectPair(receiptRoute),
            ]);
            if (revoked.some((result) => result.status === 'rejected'
              && sharedTaskFailureReason(result.reason) === 'rate')) {
              allocationProgress.rollbackRateLimited = true;
            }
            if (revoked.every((result) => result.status === 'fulfilled')) {
              if (memberGrantAttempted && previousReceipt && previousDirectRouteAllowed(previousReceipt)) {
                log.warn('provider group previous direct route restoration will retry', {
                  executorDeviceId: selected.agentDeviceId,
                });
              } else {
                try {
                  if (memberGrantAttempted && previousReceipt) {
                    await usage.markDirectReceiptRouteRevoked(previousReceipt);
                  }
                  await usage.markDirectReceiptRouteRevoked(receiptRoute);
                } catch (revokeError) {
                  log.warn('provider group direct route journal revocation will retry', {
                    error: String(revokeError),
                  });
                }
              }
            } else {
              log.warn('provider group failed allocation revocation will retry', {
                executorDeviceId: selected.agentDeviceId,
              });
            }
            throw error;
          }
          });
        } catch (error) {
          if ('load' in selected) selected.load?.release();
          releaseStandbyReservation();
          log.warn('provider group direct allocation failed', {
            op: request.op,
            stage: allocationProgress.step,
            executorDeviceId: selected.agentDeviceId,
            pinned: Boolean(preferred),
            attempt,
            error: String(error),
          });
          const isExecutorFailure = (() => {
            if (allocationProgress.hadPreviousReceipt || allocationProgress.rollbackRateLimited) return false;
            if (allocationProgress.step !== 'caps'
              && allocationProgress.step !== 'bind-fast-policy'
              && allocationProgress.step !== 'delegate-grant') {
              return false;
            }
            const message = error instanceof Error ? error.message : String(error);
            if (sharedTaskRecoveryReason(message) || /\[REMOTE_AGENT_INVALID\]/.test(message)) return false;
            const reason = sharedTaskFailureReason(error);
            if (reason === 'rate' || reason === 'denied' || reason === 'policy' || reason === 'model'
              || reason === 'budget' || reason === 'history' || reason === 'authorization') {
              return false;
            }
            if (allocationProgress.step === 'bind-fast-policy') {
              const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
              return /^\[(?:REMOTE_AGENT_[A-Z_]+|DEVICE_OFFLINE|TIMEOUT|INVOKE_TIMEOUT|DEVICE_UNRESPONSIVE|NOT_CONNECTED|LINK_NOT_OPEN|LINK_CLOSED|PEER_RESET)\]/.test(message)
                || (typeof code === 'string' && [
                  'DEVICE_OFFLINE', 'TIMEOUT', 'INVOKE_TIMEOUT', 'DEVICE_UNRESPONSIVE',
                  'NOT_CONNECTED', 'LINK_NOT_OPEN', 'LINK_CLOSED', 'PEER_RESET',
                ].includes(code));
            }
            return true;
          })();
          if (canFallbackExecutor && isExecutorFailure
            && readProviderGroup(access.providerId)?.autoSwitch !== false) {
            attemptedFailedDevices.add(selected.agentDeviceId);
            if (attempt < maxAttempts) continue;
          }
          if (requestedExecutor) {
            if (error instanceof Error && sharedTaskRecoveryReason(error.message)) throw error;
            throw sharedTaskRecoveryError(recoveryStage, sharedTaskFailureReason(error), error);
          }
          return null;
        }
        }
        return null;
        } catch (error) {
          if (requestedExecutor) {
            if (error instanceof Error && sharedTaskRecoveryReason(error.message)) throw error;
            throw sharedTaskRecoveryError('allocation', sharedTaskFailureReason(error), error);
          }
          throw error;
        } finally {
          releaseLocation?.();
          releaseDirectRouteReservation();
          releaseStandbyReservation();
          if (preparing) standbyPreparations--;
          if (allocations.get(routeKey) === turn) allocations.delete(routeKey);
          finish();
          if (reconcileAfterAllocation) {
            reconcileAfterAllocation = false;
            void reconcileDirectJournal();
          }
        }
      },
      status(controller, request) {
        const route = restoreDirectRoute(controller, request.sessionId);
        if (!route || route.standbyOnly || route.expiresAt <= Date.now() || !ownedProviderShareGuestAccess(controller)
          || (request.generation !== undefined && request.generation !== route.generation)) return;
        route.load?.setRunning(request.running);
        route.lastStatusAt = Date.now();
      },
      async release(controller, request) {
        await usage.preload?.();
        const peer = parseProviderSharePeer(controller);
        const ownerDeviceId = getSelfDeviceId();
        if (peer?.role !== 'guest' || !ownerDeviceId) return;
        const key = JSON.stringify([controller, request.sessionId]);
        while (allocations.has(key)) await allocations.get(key);
        let finish!: () => void;
        const turn = new Promise<void>((resolve) => { finish = resolve; });
        allocations.set(key, turn);
        try {
          const ownerScope = providerShareOwnerKey();
          const current = () => usage.listActiveDirectReceiptRoutes(ownerScope)
            .filter((route) => route.ownerDeviceId === ownerDeviceId
              && route.shareId === peer.shareId && route.memberId === peer.memberId
              && route.guestDeviceId === peer.deviceId && route.sessionId === request.sessionId);
          const candidate = current().at(-1);
          if (!candidate || candidate.committedAt === undefined
            || candidate.generation !== request.generation) return;
          const linkKey = JSON.stringify([peer.shareId, peer.memberId, peer.deviceId,
            candidate.executorDeviceId]);
          await withDelegationGrant(linkKey, async () => {
            const routes = current();
            const saved = routes.at(-1);
            if (!saved || saved.committedAt === undefined || saved.generation !== request.generation
              || ownerScope !== providerShareOwnerKey() || ownerDeviceId !== getSelfDeviceId()) return;
            for (const route of routes) await usage.markDirectReceiptRouteRevoked(route);
            await revokeRetiredDirectReceiptRoutes(key, routes);
          });
        } finally {
          if (allocations.get(key) === turn) allocations.delete(key);
          finish();
        }
      },
      switch(controller, request) {
        const key = JSON.stringify([controller, request.sessionId]);
        const resolveSwitchTarget = () => {
          const live = restoreDirectRoute(controller, request.sessionId);
          if (live && live.expiresAt > Date.now()) {
            return {
              kind: 'live' as const,
              route: live,
              shareId: live.shareId,
              memberId: live.memberId,
              guestDeviceId: live.guestDeviceId,
              executorDeviceId: live.executorDeviceId,
              providerId: live.providerId,
              groupProviderId: live.groupProviderId,
              memberKey: live.memberKey,
              agentKind: live.agentKind,
              model: live.model,
              generation: live.generation,
            };
          }
          let ctx: ReturnType<typeof directTaskContext>;
          try { ctx = directTaskContext(controller, request.sessionId); }
          catch { return null; }
          const loc = ctx.location;
          if (!loc || loc.standbyOnly) return null;
          const existingLive = directRoutes.get(key);
          if (existingLive && (existingLive.expiresAt > Date.now()
            || existingLive.generation !== loc.generation
            || existingLive.executorDeviceId !== loc.executorDeviceId)) return null;
          const sameTaskRoutes = usage.listActiveDirectReceiptRoutes(ctx.identity.ownerScope)
            .filter((route) => route.ownerDeviceId === ctx.identity.ownerDeviceId
              && route.shareId === ctx.identity.shareId && route.memberId === ctx.identity.memberId
              && route.guestDeviceId === ctx.identity.guestDeviceId && route.sessionId === request.sessionId)
            .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
          const committedRoutes = sameTaskRoutes.filter((route) => route.committedAt !== undefined);
          if (committedRoutes.length && committedRoutes.at(-1)?.generation !== loc.generation) return null;
          if (sameTaskRoutes.some((route) => route.committedAt === undefined
            && route.executorDeviceId !== loc.executorDeviceId)) return null;
          return {
            kind: 'historical' as const,
            location: loc,
            ownerScope: ctx.identity.ownerScope,
            ownerDeviceId: ctx.identity.ownerDeviceId,
            joinedAt: ctx.joinedAt,
            existingLive,
            shareId: loc.shareId,
            memberId: loc.memberId,
            guestDeviceId: loc.guestDeviceId,
            executorDeviceId: loc.executorDeviceId,
            providerId: loc.executorProviderId,
            groupProviderId: loc.providerId,
            memberKey: loc.memberKey,
            agentKind: loc.agentKind,
            model: loc.model,
            generation: loc.generation,
          };
        };
        const current = resolveSwitchTarget();
        if (request.generation !== undefined && current?.generation !== request.generation) return Promise.resolve({});
        const pending = directSwitchPending.get(key);
        if (pending) return pending;
        if (allocations.has(key)) return Promise.resolve({});
        const previous = directSwitchIssued.get(key);
        if (current && previous?.generation === current.generation && previous.ownerScope === providerShareOwnerKey()
          && Date.now() - previous.at < 2 * 60_000
          && ownedProviderShareGuestAccess(controller)?.providerId === current.groupProviderId
          && isRemoteProviderInvocationAllowed(current.groupProviderId)
          && remoteModelAccess.allowsDelegatedExecution(current.groupProviderId, current.model, current.memberId)
          && readProviderGroup(current.groupProviderId)?.autoSwitch === true) {
          return Promise.resolve({ token: previous.token, generation: current.generation });
        }
        const lastAttempt = directSwitchAttempts.get(key) ?? 0;
        if (Date.now() - lastAttempt < 10_000 || directSwitchPending.size >= 32) return Promise.resolve({});
        directSwitchAttempts.set(key, Date.now());
        for (const [id, at] of directSwitchAttempts) {
          if (Date.now() - at >= 2 * 60_000) directSwitchAttempts.delete(id);
        }
        if (directSwitchAttempts.size > 512) directSwitchAttempts.delete(directSwitchAttempts.keys().next().value!);
        let releaseLocation: (() => void) | null = null;
        const work = (async (): Promise<{ token?: string; generation?: string }> => {
          const peer = parseProviderSharePeer(controller);
          const target = resolveSwitchTarget();
          if (peer?.role !== 'guest' || !target
            || (request.generation !== undefined && target.generation !== request.generation)
            || target.shareId !== peer.shareId || target.memberId !== peer.memberId
            || target.guestDeviceId !== peer.deviceId) return {};
          const valid = () => {
            if (allocations.has(key)) return false;
            const access = ownedProviderShareGuestAccess(controller);
            const group = readProviderGroup(target.groupProviderId);
            if (access?.providerId !== target.groupProviderId
              || !isRemoteProviderInvocationAllowed(target.groupProviderId)
              || !remoteModelAccess.allowsDelegatedExecution(target.groupProviderId, target.model, target.memberId)
              || group?.autoSwitch !== true) return false;
            if (target.kind === 'live') {
              const live = directRoutes.get(key);
              return live === target.route
                && (request.generation === undefined || live.generation === request.generation)
                && target.route.expiresAt > Date.now();
            }
            const nowTarget = resolveSwitchTarget();
            return nowTarget?.kind === 'historical'
              && nowTarget.ownerScope === target.ownerScope
              && nowTarget.ownerDeviceId === target.ownerDeviceId
              && nowTarget.joinedAt === target.joinedAt
              && nowTarget.existingLive === target.existingLive
              && nowTarget.generation === target.generation
              && nowTarget.executorDeviceId === target.executorDeviceId
              && nowTarget.groupProviderId === target.groupProviderId
              && nowTarget.model === target.model
              && nowTarget.memberId === target.memberId;
          };
          if (!valid()) return {};
          const issued = directSwitchIssued.get(key);
          if (issued?.generation === target.generation && issued.ownerScope === providerShareOwnerKey()
            && Date.now() - issued.at < 2 * 60_000) {
            return { token: issued.token, generation: target.generation };
          }
          for (const [id, item] of directSwitchIssued) {
            if (Date.now() - item.at >= (item.confirmed ? 10 : 2) * 60_000) directSwitchIssued.delete(id);
          }
          if (directSwitchIssued.size >= 512) return {};
          if (target.kind === 'historical') {
            releaseLocation = await usage.reserveDirectTaskLocation(target.location);
            if (!releaseLocation || !valid()) return {};
          }
          const group = readProviderGroup(target.groupProviderId);
          const matchedKeys = group?.members.filter((member) => member.kind === 'device'
            && member.agentDeviceId === target.executorDeviceId).map((member) => member.key) ?? [];
          const exclude = new Set(matchedKeys.length > 0 ? matchedKeys : [target.memberKey]);
          let canChangeAccount = false;
          if (target.kind === 'live' && liveDirectTargetAllowed(target.route)
            && (target.providerId === 'openai' || target.providerId === 'anthropic')) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const reply = await Promise.race([
                remoteBackgroundInvoke(target.executorDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{
                  action: 'session', providerId: target.providerId,
                   routeProviderId: target.providerId,
                   sessionId: hostSessionIdFor(controller, request.sessionId), model: target.model,
                }]),
                new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2000); }),
              ]);
              const view = reply?.ok ? parseSubscriptionSessionAccountView(reply.result, target.providerId) : null;
              canChangeAccount = view?.state === 'bound'
                ? (view.account.blocked === true || view.account.paused === true)
                  && view.account.switchAvailable === true
                  && (!view.replacementProviderId || view.replacementProviderId === target.providerId)
                : view?.state === 'unavailable' && view.routeProviderId === target.providerId
                  && view.replacementProviderId === target.providerId;
            } catch { }
            finally { if (timer) clearTimeout(timer); }
          }
          if (!valid()) return {};
          const plan = (avoid: ReadonlySet<string>) => groupRelay.plan({ kind: target.agentKind as 'claude-code' | 'codex' | 'pi',
            model: target.model, providerId: target.groupProviderId,
            exclude: avoid, reshareKey: reshareKeyForGuest(controller) }).catch(() => null);
          const protectSwitch = () => usage.protectDirectTaskSwitch(
            directTaskContext(controller, request.sessionId).identity, target.generation);
          let next = await plan(canChangeAccount ? new Set() : exclude);
          if (canChangeAccount) {
            if (!valid()) return {};
            if (next?.kind === 'member' && next.agentDeviceId === target.executorDeviceId) {
              const issueBy = await protectSwitch();
              if (!valid() || Date.now() >= issueBy) return {};
              const token = target.kind === 'live' && next.providerId === target.providerId && liveDirectTargetAllowed(target.route)
                ? host?.issueDirectGroupSwitchToken(controller, request.sessionId, exclude, true)
                : undefined;
              if (token) {
                directSwitchIssued.set(key, { generation: target.generation,
                  executorDeviceId: target.executorDeviceId, at: Date.now(), token, ownerScope: providerShareOwnerKey() });
                return { token, generation: target.generation };
              }
              next = await plan(exclude);
            }
          }
          const canMove = next?.kind === 'member' || (next?.kind === 'local'
            && options.getMaker().listAvailableAgents().includes(target.agentKind as 'claude-code' | 'codex' | 'pi'));
          if (!valid() || !next || !canMove || (next.kind === 'member' && exclude.has(next.memberKey))) return {};
          const issueBy = await protectSwitch();
          if (!valid() || Date.now() >= issueBy) return {};
          const token = host?.issueDirectGroupSwitchToken(controller, request.sessionId, exclude);
          if (!token) return {};
          directSwitchIssued.set(key, { generation: target.generation,
            executorDeviceId: target.executorDeviceId, at: Date.now(), token, ownerScope: providerShareOwnerKey() });
          return { token, generation: target.generation };
        })().finally(() => {
          releaseLocation?.();
          directSwitchPending.delete(key);
        });
        directSwitchPending.set(key, work);
        return work;
      },
      async switched(controller, sessionId, token) {
        await usage.preload?.();
        const key = JSON.stringify([controller, sessionId]);
        while (allocations.has(key)) await allocations.get(key);
        let finish!: () => void;
        const turn = new Promise<void>((resolve) => { finish = resolve; });
        allocations.set(key, turn);
        try {
        const peer = parseProviderSharePeer(controller);
        const issued = directSwitchIssued.get(key);
        if (peer?.role !== 'guest' || !issued || issued.token !== token || issued.ownerScope !== providerShareOwnerKey()) return false;
        const delegation = { shareId: peer.shareId, memberId: peer.memberId,
          guestDeviceId: peer.deviceId, executorDeviceId: issued.executorDeviceId };
        const ownerScope = providerShareOwnerKey();
        const ownerDeviceId = getSelfDeviceId();
        if (!ownerDeviceId) throw new Error('Provider share owner is unavailable');
        return await withDelegationGrant(JSON.stringify([delegation.shareId, delegation.memberId,
          delegation.guestDeviceId, delegation.executorDeviceId]), async () => {
          if (directSwitchIssued.get(key) !== issued) return false;
          const sameTaskRoutes = usage.listActiveDirectReceiptRoutes(ownerScope)
            .filter((route) => route.ownerDeviceId === ownerDeviceId
              && route.shareId === delegation.shareId && route.memberId === delegation.memberId
              && route.guestDeviceId === delegation.guestDeviceId && route.sessionId === sessionId);
          const routes = sameTaskRoutes
            .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
          const committedRoutes = routes.filter((route) => route.committedAt !== undefined);
          const uncommittedOtherExecutor = routes.some((route) => route.committedAt === undefined
            && route.executorDeviceId !== issued.executorDeviceId);
          const live = directRoutes.get(key);
          const location = directTaskContext(controller, sessionId).location;
          if ((live && (live.generation !== issued.generation
              || live.executorDeviceId !== issued.executorDeviceId))
            || (committedRoutes.length && committedRoutes.at(-1)?.generation !== issued.generation)
            || uncommittedOtherExecutor
            || (location && location.generation !== issued.generation)
            || providerShareOwnerKey() !== ownerScope || getSelfDeviceId() !== ownerDeviceId) {
            throw new Error('Provider share direct assignment changed during switch');
          }
          if (!live && !location && !committedRoutes.length) return issued.confirmed === true;
          for (const route of committedRoutes) await usage.markDirectReceiptRouteRevoked(route);
          if (location && !await usage.markDirectTaskRelayed(location, issued.generation)) {
            throw new Error('Provider share direct assignment changed during switch');
          }
          void revokeRetiredDirectReceiptRoutes(key, committedRoutes);
          directSwitchIssued.set(key, { ...issued, confirmed: true });
          directSwitchAttempts.delete(key);
          return true;
        });
        } finally {
          if (allocations.get(key) === turn) allocations.delete(key);
          finish();
        }
      },
      sessionAllowed: (controller, sessionId, agentKind) => !!agentNetPoolGuest(controller) || ownedProviderShareGuestAccess(controller) !== null
        || delegatedProviderShareSessionAllowed(controller, sessionId, agentKind),
      sessionDelegated: (controller, sessionId) => isAgentNetPoolGuest(controller) || delegatedProviderShareTaskAccess(controller, sessionId) !== null,
      async usage(controller, request) {
        const ownerDeviceId = getSelfDeviceId();
        if (!ownerDeviceId) throw new Error('REMOTE_AGENT_INVALID');
        await usage.recordDirectReceipt(providerShareOwnerKey(), ownerDeviceId, controller, request);
      },
      delegate(controller, request) { return applyProviderShareDelegation(controller, request); },
      forget: revokeDelegatedProviderShareGuest,
    },
    reshare: { canUse: (controller) => ownedProviderShareGuestAccess(controller) !== null,
      sync: handleProviderShareReshare, allows: (controller, key) => !isAgentNetPoolGuest(controller) && providerShareReshareAllows(controller, key) },
    captureOwner: captureDataOwnerBroadcastScope,
    isOwnerCurrent: (owner) => isDataOwnerBroadcastScopeCurrent(owner as DataOwnerBroadcastScope),
    runsRoot,
    log,
  });
  const current = host;
  guestHomeRetentionSweeper = createGuestHomeRetentionSweeper({
    runsRoot,
    readLimits: () => readRemoteAgentLimitsState().value,
    activeGuestScopes: () => current.activeGuestScopes(),
    withGuestHomeLock: (guestDirName, fn) => current.withGuestHomeLock(guestDirName, fn),
    log,
  });
  stopLimitsRetentionWatch = onRemoteAgentLimitsChanged(() => {
    if (host !== current) return;
    if (effectiveGuestHomeRetentionDays(readRemoteAgentLimitsState().value) !== null) {
      void guestHomeRetentionSweeper?.trigger();
    }
  });
  stopPluginAccountWatch?.();
  stopPluginAccountWatch = onPluginEngineAccountsChanged((_providerId, change) => {
    if (!change && host === current) void current.revalidateModelAccess();
  });
  const purgeMemberControllers = createProviderShareMemberPurger({
    userDataDir: options.userDataDir, usage, current,
    ownerScope: providerShareOwnerKey,
    ownerDeviceId: () => getSelfDeviceId() ?? (getDeviceId() || null),
    isCurrent: () => host === current, hasAccess: (controller) => ownedProviderShareGuestAccess(controller) !== null,
  });
  stopFastPolicySync = startGroupFastPolicySync();
  setRemoteAgentHandler({
    handle: async (controller, raw) => {
      await previousHostDisposal;
      if (host !== current) throw new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent host has been replaced');
      if (isAgentNetPoolGuest(controller)) {
        const op = (raw as { op?: unknown } | null)?.op;
        if (!agentNetPoolGuest(controller) || typeof op !== 'string'
          || !['caps', 'open', 'call', 'close', 'poll', 'reply', 'push', 'upload', 'images',
            'worker-archive', 'company-reporting-challenge', 'company-reporting-grant'].includes(op)) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] Pool request not authorized');
        }
      }
      return current.handle(controller, raw);
    },
    abortAll: (reason) => {
      void current.abortAll(reason);
    },
    abortControllers: (match) => current.abortControllers(match),
    abortSessions: sessions => current.abortSessions(sessions),
    revalidateModelAccess: () => current.revalidateModelAccess(),
    abortReshare: (match, reshareKey) => current.abortReshare(match, reshareKey),
    purgeControllers: purgeMemberControllers,
    activeControllers: () => current.activeControllers(),
    limitUsage: () => current.limitUsage(),
    turnRunningControllers: () => current.turnRunningControllers(),
    sharedGroupStatus: (providerId, guestController) => groupRelay.sharedStatus(providerId, guestController),
  });
}

export function remoteAgentHostRunningProviders(): string[] {
  return host?.turnRunningProviders() ?? [];
}

export function resolveRemoteAgentHostClaudeSessionId(sdkSessionId: string): string | null {
  return host?.resolveClaudeSessionId(sdkSessionId) ?? null;
}

export function disposeRemoteAgentHost(): void {
  journalLifetime?.abort(new Error('Remote agent host disposed'));
  journalLifetime = undefined;
  clearTimeout(journalFollowup);
  journalFollowup = undefined;
  stopDelegationChecks?.();
  stopDelegationChecks = undefined;
  clearProviderShareDelegationChecks();
  if (directRouteSweep) clearInterval(directRouteSweep);
  directRouteSweep = undefined;
  stopDirectRouteWatch?.();
  stopDirectRouteWatch = undefined;
  stopDirectModelWatch?.();
  stopDirectModelWatch = undefined;
  stopDirectGroupWatch?.();
  stopDirectGroupWatch = undefined;
  stopDirectSettingsWatch?.();
  stopDirectSettingsWatch = undefined;
  stopLimitsRetentionWatch?.();
  stopLimitsRetentionWatch = undefined;
  stopPluginAccountWatch?.();
  stopPluginAccountWatch = undefined;
  guestHomeRetentionSweeper?.dispose();
  guestHomeRetentionSweeper = undefined;
  stopFastPolicySync?.();
  stopFastPolicySync = undefined;
  setRemoteAgentHandler(null);
  if (host) hostDisposal = Promise.all([hostDisposal, host.dispose()]).then(() => undefined);
  host = null;
  clearProviderShareDelegations();
  void flushProviderShareUsage().catch(() => log.warn('Provider share usage checkpoint failed during teardown'));
}

function flushProviderShareUsage(): Promise<void> {
  return Promise.all([getProviderShareUsageStore()?.flush(), flushProviderPartyUsage()]).then(() => undefined);
}

function recordDeviceUsage(controller: string, sample: RunUsageRecord, via: 'device' | 'relay'): void {
  if (!sample.providerId) return;
  currentProviderPartyUsageStore().record(
    { kind: via, deviceId: controller },
    { kind: sample.kind, providerId: sample.providerId, memberKey: sample.memberKey, samples: sample.samples },
  );
}
