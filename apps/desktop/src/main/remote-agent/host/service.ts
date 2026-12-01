import { recordStandbyUsage, flushStandbyUsage } from '../../device-link/providerShareAvailabilityUsage.js';
import { prepareShareAvailability, acceptShareAvailability, beginShareAvailabilityTurn } from '../../device-link/providerShareAvailability.js';
import { assertMemberBudget, memberBudgetDenial, memberBudgetAllows } from '../../device-link/providerShareBudgetRuntime.js';
import { generateSharedSubscriptionImage } from '../../cindy-media/providerMediaRuntime.js';
import { onRemoteAgentLimitsChanged, readRemoteAgentLimitsState } from './limitsStore.js';
import { createGuestHomeRetentionSweeper, type GuestHomeRetentionSweeper } from './guestHomeRetention.js';
import { effectiveGuestHomeRetentionDays } from '../../../shared/remoteAgentLimits.js';
/**
 * 远程 Agent 运行服务的被控端接线：把 `maker:remote-agent:v1` 接到本机 Maker 的 Agent。
 * 准入：本机打开了「允许远程控制」且没有撤销该控制端；账号切换后进行中的任务全部结束。
 * 供应商分享的受邀者(其他账号)另按分享快照准入，只能用分享给它的那个供应商。
 */
import path from 'node:path';
import { sharedTaskFailureReason, sharedTaskRecoveryError, sharedTaskRecoveryReason, type SharedTaskRecoveryReason, type SharedTaskRecoveryStage } from '../../../shared/sharedTaskRecovery.js';
import { createNativeHistoryTransfer } from '../nativeHistoryTransfer';
import { nativeHistoryStorage } from '../nativeHistoryStorage';
import fsp from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

import { isProviderSharePeer, parseProviderSharePeer, providerShareGuestPeer, REMOTE_AGENT_KINDS, REMOTE_AGENT_PLUGIN_ENGINE_KIND, type RemoteAgentRequest } from '@cindy/device-link';
import {
  isPluginEngineModelTurnedOff,
  isPluginEngineOfferedRemotely,
  isPluginEngineOfferedToGuests,
} from '../../maker-host/pluginEngineRemoteUse.js';
import type { Maker } from '@cindy/maker-core';
import { hostedStartOptions } from './hostedStartOptions.js';
export { hostedStartOptions } from './hostedStartOptions.js';

import { createLogger } from '../../logger.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../../device-link/broadcast-tap.js';
import { revokeProviderShareControllers, setRemoteAgentHandler } from '../../device-link/dispatch.desktop.js';
import { getSelfDeviceId, remoteBackgroundInvoke } from '../../device-link/index.js';
import { withProviderShareGuestAccessSnapshot, getProviderShareHostLoadedSnapshot, onProviderShareHostChanged, ownedProviderShareGuestAccess, ownedProviderShareGuestDenial, providerShareGuestAccess, verifyProviderShareMemberGeneration } from '../../device-link/providerShareHost.js';
import { admitAgentNetProviderStandby, applyProviderShareDelegation, beginAgentNetStandbyTurn, clearProviderShareDelegations, delegatedProviderShareGuestAccess, delegatedProviderShareLeases, delegatedProviderShareModelAllowed, delegatedProviderShareReceiptAuthority, delegatedProviderShareSessionAllowed, delegatedProviderShareTaskAccess, invalidateProviderShareDelegation, releaseUnusedAgentNetStandby, revokeDelegatedProviderShareGuest } from '../../device-link/providerShareDelegatedAccess.js';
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
import { SUBSCRIPTION_ACCOUNTS_CHANNEL, parseSubscriptionSessionAccountView } from '../../../shared/subscriptionAccounts.js';
import { canSwitchHostedSubscriptionAccount } from '../../subscription-accounts/runtime.js';
import { hostSessionIdFor } from './sessionIdentity.js';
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
import { createRemoteAgentHost, type GroupRelayLoad, type HostedStartInput, type RemoteAgentHost, type RunUsageRecord } from './runHost';
import { reshareKeyForGuest } from './groupRelay.js';
import { purgeClaudeHostedSessionArtifacts, purgeClaudeHostedTranscripts, purgePiHostedSubagentRuns } from './transcripts';
import { captureGeneratedImageStorage, generatedImageErrorCode, handleGeneratedImageArtifacts, prepareGeneratedImageTransport } from '../../cindy-media/generatedImageStorage';

const log = createLogger('remote-agent:host');

/**
 * In-memory live direct-route cap on the sharing owner (O).
 * Sized for 65–200+ member provider groups (well below providerShareUsageStore's
 * MAX_DIRECT_RECEIPT_ROUTES = 20_000) while remaining strictly bounded against OOM/DoS.
 * Routes stay in memory across idle turns within their 30-minute lease so follow-up
 * turns reuse `retained`, live policy/settings watchers can revoke active leases on M,
 * `hasValidDirectSibling` protects sibling G→M pairs, and `direct-status`/`direct-switch`
 * can observe active routes. Usage receipt verification reads the persisted ledger
 * (with its 30-minute post-expiry grace window) rather than `directRoutes`.
 */
export const MAX_DIRECT_ROUTES = 4096;
/** Bounded standby-only subset cap (12.5% of MAX_DIRECT_ROUTES) so background standby cannot starve primary allocations. */
export const MAX_DIRECT_STANDBY_ROUTES = 512;
/**
 * Per-executor standby ceiling (25% of executor M's MAX_LEASES = 512).
 * Guarantees every executor keeps at least 75% (384 leases) of its shared lease table
 * reserved for primary tasks even in 1–2 machine provider groups.
 */
export const MAX_DIRECT_STANDBY_ROUTES_PER_EXECUTOR = 128;
/** Concurrent in-flight background standby-prepare requests on O. */
export const MAX_STANDBY_PREPARATIONS = 16;
const CAPACITY_WARN_INTERVAL_MS = 30_000;
const MAX_EXPIRED_REVOCATIONS = MAX_DIRECT_ROUTES;
const EXPIRED_REVOCATION_CONCURRENCY = 4;

let host: RemoteAgentHost | null = null;
// resetMaker can install a replacement while the previous host is still deleting
// its shadow workspaces. Preserve that boundary across repeated resets.
let hostDisposal: Promise<void> = Promise.resolve();
let stopFastPolicySync: (() => void) | undefined;
let stopDirectRouteWatch: (() => void) | undefined;
let stopDirectModelWatch: (() => void) | undefined;
let stopDirectGroupWatch: (() => void) | undefined;
let stopDirectSettingsWatch: (() => void) | undefined;
let stopLimitsRetentionWatch: (() => void) | undefined;
let guestHomeRetentionSweeper: GuestHomeRetentionSweeper | undefined;
let directRouteSweep: ReturnType<typeof setInterval> | undefined;
let stopDelegationChecks: (() => void) | undefined;
let journalLifetime: AbortController | undefined;
let journalFollowup: ReturnType<typeof setTimeout> | undefined;
// Keys are scoped receipt generations, bounded by the durable journal. Keep
// failed attempts across same-process host rebuilds, without persisting identities.
const journalRetries = new Map<string, { failures: number; retryAt: number }>();

/** M's per-task delegated lease takes precedence over any other task's lease. */
function guestAccessForTask(controller: string, sessionId?: string) {
  return delegatedProviderShareGuestAccess(controller)
    ? sessionId ? delegatedProviderShareTaskAccess(controller, sessionId) : null
    : providerShareGuestAccess(controller);
}

/** 这个控制端能否用本机的供应商：自己的其他电脑与受邀者都只看「允许被远程调用」。 */
function providerOpenTo(_controller: string, providerId: string): boolean {
  return isRemoteProviderInvocationAllowed(providerId);
}

/** 受邀者能用的供应商：分享的那一个，且本机仍开放「允许被远程调用」。 */
function guestAllows(controller: string, providerId: string, sessionId?: string): boolean {
  const access = guestAccessForTask(controller, sessionId);
  return !!access && access.providerId === providerId && isRemoteProviderInvocationAllowed(providerId);
}

/** An undelegated guest is allowed only on the computer that owns its share. */
function shareTaskModelAllowed(controller: string, model: string, sessionId?: string): boolean {
  if (!isProviderSharePeer(controller)) return true;
  if (delegatedProviderShareGuestAccess(controller)) {
    return delegatedProviderShareModelAllowed(controller, model, sessionId);
  }
  return ownedProviderShareGuestAccess(controller) !== null;
}

/** Durable admission fence around legacy best-effort guest cleanup. */
export function createProviderShareMemberPurger(options: {
  userDataDir: string;
  usage: ReturnType<typeof installProviderShareUsageStore>;
  current: Pick<RemoteAgentHost, 'purgeControllers' | 'activeControllers'>;
  ownerScope: () => string;
  ownerDeviceId: () => string | null | undefined;
  isCurrent: () => boolean;
  hasAccess: (controller: string) => boolean;
}): (match: (controller: string) => boolean, requireComplete?: boolean) => Promise<void> {
  const { usage, current } = options;
  let memberPurgeWork: Promise<void> = Promise.resolve();
  const purgeMemberControllers = (match: (controller: string) => boolean, requireComplete = false): Promise<void> => {
    const work = memberPurgeWork.then(async () => {
      const ownerScope = options.ownerScope();
      const ownerDeviceId = options.ownerDeviceId();
      if (!ownerDeviceId) throw new Error('Provider share owner device is unavailable');
      const assertCurrent = () => {
        if (!options.isCurrent() || options.ownerScope() !== ownerScope || options.ownerDeviceId() !== ownerDeviceId) {
          throw new Error('Provider share cleanup owner changed');
        }
      };
      const pending = usage.listPendingMemberCleanup(ownerScope, ownerDeviceId).filter((member) =>
        match(providerShareGuestPeer(member.shareId, member.memberId, 'membership-cleanup')));
      const belongs = (controller: string, member: typeof pending[number]) => {
        const peer = parseProviderSharePeer(controller);
        return peer?.role === 'guest' && peer.shareId === member.shareId && peer.memberId === member.memberId;
      };
      // A delayed duplicate purge must not delete a newly admitted incarnation.
      const guarded = (controller: string) => match(controller)
        && (pending.some((member) => belongs(controller, member)) || !options.hasAccess(controller));
      const indexFile = path.join(options.userDataDir, 'remote-agent', 'guest-sessions.json');
      const readIndex = async (): Promise<Array<Record<string, unknown>>> => {
        let raw: string;
        try { raw = await fsp.readFile(indexFile, 'utf8'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
          throw error;
        }
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid guest cleanup index');
        const records = Object.values(parsed);
        if (records.some((record) => !record || typeof record !== 'object' || Array.isArray(record)
          || typeof (record as Record<string, unknown>).controller !== 'string')) {
          throw new Error('Invalid guest cleanup index record');
        }
        return records as Array<Record<string, unknown>>;
      };
      const before = pending.length ? await readIndex() : [];
      for (const member of pending) {
        const scopes = before.filter((record) => belongs(record.controller as string, member)).map((record) => ({
          controller: record.controller as string,
          ...(typeof record.relay === 'string' && record.relay ? { relay: record.relay } : {}),
        }));
        for (const controller of current.activeControllers()) {
          if (belongs(controller, member)) scopes.push({ controller });
        }
        assertCurrent();
        await usage.rememberMemberCleanupScopes(member, scopes);
      }
      await current.purgeControllers(guarded, requireComplete);
      assertCurrent();
      // runHost's legacy cleanup is best effort. Retain the membership fence
      // until its durable index and pending relay forgets are actually empty.
      // Scope receipts survive index deletion, so failed directory removal can
      // be retried after an O restart without reviving the old relay tombstone.
      const directoryKey = (scope: string) => createHash('sha256').update(scope).digest('hex').slice(0, 16);
      const scopes = usage.listPendingMemberCleanup(ownerScope, ownerDeviceId)
        .filter((member) => pending.some((item) => item.shareId === member.shareId && item.memberId === member.memberId
          && item.joinedAt === member.joinedAt && item.present === member.present))
        .flatMap((member) => member.cleanupScopes ?? []);
      for (const scope of scopes) {
        assertCurrent();
        const controllerKey = directoryKey(scope.controller);
        const guestKey = directoryKey(scope.relay ? `${scope.controller}\0relay:${scope.relay}` : scope.controller);
        const cleanupRoot = path.resolve(options.userDataDir, 'remote-agent');
        for (const [directory, key] of [['workspaces', controllerKey], ['attachments', controllerKey], ['guest-homes', guestKey]] as const) {
          const target = path.resolve(cleanupRoot, directory, key);
          const relative = path.relative(cleanupRoot, target);
          if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid guest cleanup directory');
          await fsp.rm(target, { recursive: true, force: true });
        }
      }
      const after = pending.length ? await readIndex() : [];
      for (const member of pending) {
        const unfinished = after.some((record) => belongs(record.controller as string, member)
          && ['hostSessionIds', 'nativeIds', 'members', 'relayDevices', 'forgetPending', 'forkWorkspaces', 'attachmentRunIds']
            .some((field) => record[field] !== undefined && (record[field] === null
              || typeof record[field] !== 'object' || Object.keys(record[field] as object).length > 0)));
        if (unfinished) throw new Error('Provider share legacy history cleanup is still pending');
        assertCurrent();
        await usage.acknowledgeMemberCleanup(member);
      }
    });
    memberPurgeWork = work.catch(() => undefined);
    return work;
  };
  return purgeMemberControllers;
}

export function installRemoteAgentHost(options: {
  getMaker: () => Maker;
  userDataDir: string;
  /** 这台自己启用中的 Cindy 托管 Skill(与本机任务同一来源)。 */
  managedSkills?: () => Promise<Array<{ command: string; dir: string }>>;
  /** Optional bounded overrides for direct-route capacity governance (clamped to production ceilings). */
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
  // 同一份受邀者分配器同时提供匿名状态，沿用实际分配时记录的版本兼容情况。
  const groupRelay = createProviderGroupGuestRelay({
    bindFastPolicy: bindGroupFastPolicy,
    scope: getProviderGroupOwnerScope,
    readGroup: readProviderGroup,
    connect: (agentDeviceId) => {
      const poller = remoteAgentPollerFor(agentDeviceId, remoteBackgroundInvoke, log);
      return { invoke: poller.invoke, poller };
    },
    // 组内电脑的报错用那台机器的本地时间：不带时区的钟点不按本机时区理解。
    readResetAt: (failure) => readTurnUsageResetAt(failure, Date.now(), { localTimeZoneTrusted: false }),
    // 转分享(provider-sharing.md §4.3)：分享来的电脑只给它的主人同意过的人。
    reshareAllows: providerGroupReshare.allows,
    noteReshareDenied: providerGroupReshare.noteDenied,
    reshareNeedsUpdate: providerGroupReshare.needsUpdate,
    now: () => Date.now(),
    log,
  });
  stopDelegationChecks = startProviderShareDelegationRechecks({
    leases: delegatedProviderShareLeases,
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
  // The executor can finish a turn while O's socket is reconnecting. Retry the same
  // receipt ID; O persists recent IDs so an ambiguous acknowledgement is harmless.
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
  const DIRECT_EXECUTOR_COOLDOWN_MS = 30_000;
  const DIRECT_EXECUTOR_COOLDOWN_MAX_ENTRIES = 256;
  const DIRECT_ALLOCATION_MAX_ATTEMPTS = 3;
  const directExecutorCooldowns = new Map<string, number>();
  lifetime.signal.addEventListener('abort', () => directExecutorCooldowns.clear(), { once: true });
  const directExecutorCooldownKey = (groupProviderId: string, executorDeviceId: string) =>
    JSON.stringify([providerShareOwnerKey(), groupProviderId, executorDeviceId]);
  const pruneDirectExecutorCooldowns = (now: number) => {
    for (const [key, until] of directExecutorCooldowns) {
      if (until <= now) directExecutorCooldowns.delete(key);
    }
  };
  const markDirectExecutorCooldown = (groupProviderId: string, executorDeviceId: string) => {
    const now = Date.now();
    pruneDirectExecutorCooldowns(now);
    const key = directExecutorCooldownKey(groupProviderId, executorDeviceId);
    directExecutorCooldowns.delete(key);
    while (directExecutorCooldowns.size >= DIRECT_EXECUTOR_COOLDOWN_MAX_ENTRIES) {
      const oldest = directExecutorCooldowns.keys().next().value;
      if (oldest === undefined) break;
      directExecutorCooldowns.delete(oldest);
    }
    directExecutorCooldowns.set(key, now + DIRECT_EXECUTOR_COOLDOWN_MS);
  };
  const clearDirectExecutorCooldown = (groupProviderId: string, executorDeviceId: string) => {
    directExecutorCooldowns.delete(directExecutorCooldownKey(groupProviderId, executorDeviceId));
  };
  const cooledDirectMemberKeys = (
    groupProviderId: string,
    members: ReadonlyArray<{ kind: string; key: string; agentDeviceId?: string | null }>,
  ) => {
    const now = Date.now();
    pruneDirectExecutorCooldowns(now);
    const cooled = new Set<string>();
    for (const member of members) {
      if (member.kind !== 'device' || !member.agentDeviceId) continue;
      const until = directExecutorCooldowns.get(directExecutorCooldownKey(groupProviderId, member.agentDeviceId));
      if (until !== undefined && until > now) cooled.add(member.key);
    }
    return cooled;
  };
  const directTaskContext = (controller: string, sessionId: string) => {
    lifetime.signal.throwIfAborted();
    const peer = parseProviderSharePeer(controller);
    const access = ownedProviderShareGuestAccess(controller);
    const settings = readDeviceLinkSettings();
    const ownerDeviceId = getSelfDeviceId();
    const snapshot = getProviderShareHostLoadedSnapshot();
    if (!ownerDeviceId || !snapshot) throw sharedTaskRecoveryError('owner', 'authorization');
    if (!access) {
      // Null also covers an unready snapshot or cleanup fence. Keep the local
      // verdict private and publish only an existing, bounded recovery reason.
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
  // Removing M from the new-task pool does not move its native history. The
  // durable location can retain only this exact guest/task/provider on M;
  // current share, model, device and server/M authorization remain separate.
  const directTargetAllowed = (route: Pick<ProviderShareDirectReceiptRoute,
    'ownerScope' | 'ownerDeviceId' | 'shareId' | 'memberId' | 'guestDeviceId' | 'sessionId'
    | 'providerId' | 'executorDeviceId' | 'executorProviderId' | 'memberKey'>): boolean => {
    if (readProviderGroup(route.providerId)?.members.some((member) => member.kind === 'device'
      && member.key === route.memberKey && member.agentDeviceId === route.executorDeviceId
      && member.providerId === route.executorProviderId)) return true;
    const saved = usage.findDirectTaskLocation(route);
    return !!saved && saved.providerId === route.providerId && saved.memberKey === route.memberKey
      && saved.executorDeviceId === route.executorDeviceId && saved.executorProviderId === route.executorProviderId;
  };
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
  // The server has one generation per G→M link. Two different task IDs may
  // renew together, so grant and M's confirmation must be serialized per link.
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
  /**
   * Enqueue a generation-fenced remote revocation for an evicted expired route.
   * Frees `directRoutes` capacity synchronously while ensuring that if O's wall clock
   * jumped ahead of M's monotonic lease, M still receives the revoke without firing
   * an unbounded concurrent RPC/HTTP storm.
   */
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
  /**
   * Synchronously evict expired direct routes from `directRoutes` to reclaim capacity
   * immediately, while handing their exact generation to the bounded async revocation
   * queue so forward clock skew on O cannot strand a live lease on M.
   * Entries with an in-flight allocation/release/switch are skipped so we never race with
   * `effectiveOld`, `previousReceipt`, or `existingLive` checks.
   */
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
    // O may have restarted without restoring A into memory. Only the latest
    // task assignment counts: an old executor or a provisional row is not A.
    const latest = new Map<string, ProviderShareDirectReceiptRoute>();
    for (const saved of usage.listActiveDirectReceiptRoutes(providerShareOwnerKey())) {
      if (sameGuest(saved) && saved.sessionId !== route.sessionId
        && saved.ownerDeviceId === getSelfDeviceId()) latest.set(saved.sessionId, saved);
    }
    return [...latest.values()].some((saved) => saved.committedAt !== undefined
      && saved.executorDeviceId === route.executorDeviceId && previousDirectRouteAllowed(saved));
  };
  const revokeUnusedDirectPair = (route: DirectPairTask): Promise<void> => {
    // A server generation belongs to G/M, even when B's allocation created it.
    // Removing B's local lease must not disconnect a still-authorized sibling A.
    return hasValidDirectSibling(route) ? Promise.resolve() : revokeProviderShareDelegation({
      shareId: route.shareId, memberId: route.memberId, guestDeviceId: route.guestDeviceId,
      executorDeviceId: route.executorDeviceId, generation: route.generation,
      ...(route.linkedShareAgentNet ? { linkedShareAgentNet: true } : {}),
    });
  };
  /** A new M grant replaces the session lease without closing its run. Restore
   * the last committed model with another grant before retiring a failed one. */
  const restorePreviousDirectGrant = async (previous: ProviderShareDirectReceiptRoute) => {
    if (!previousDirectRouteAllowed(previous)) throw new Error('Previous provider share route is no longer allowed');
    const delegation = { shareId: previous.shareId, memberId: previous.memberId,
      guestDeviceId: previous.guestDeviceId, executorDeviceId: previous.executorDeviceId };
    // A delete/rejoin boundary cannot resurrect the task that preceded it.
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
    // Keep the cleanup pending until all pre-delete routes have been retired
    // durably. A crash can then retry the idempotent forget before any grant.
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
        // Elapsed retry time is monotonic; a wall-clock adjustment cannot reset
        // the wait. Server wall deadlines are converted once at observation.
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
        // Only the newest provisional route can describe M's current lease.
        // Retiring an older one first can expose an obsolete committed route.
        if (route.committedAt === undefined && latestSession.get(sessionKey(route)) !== route) return;
        // A provisional grant may already have replaced M's old lease. Resolve
        // that generation first; old committed rows cannot clear its journal.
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
              // g2 may have crashed before M saw it. Revoke only g2, keep g1's
              // committed evidence for a later restoration attempt, and stop O
              // from advertising g1 until M has confirmed a fresh grant.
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
        // A provisional generation may never have reached M. Revoking only it
        // then retiring g1's evidence would leave M's committed g1 executable.
        // Revoke known generations sequentially before acknowledging cleanup;
        // M's generation fence protects any concurrent newer allocation.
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
            // Local permission revocation is immediate even while remote repair
            // waits. Snapshot callbacks and sweeps cannot bypass this retry date.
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
  host = createRemoteAgentHost({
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
    // 插件提供的引擎：给同账号电脑和声明了 guestWorkspace 的直连分享受邀者使用，用引擎自己的登录直连厂商。
    pluginEngines: {
      canUse: (controller) => {
        if (!isProviderSharePeer(controller)) return isControllerAuthorized(controller);
        const access = ownedProviderShareGuestAccess(controller);
        return !!access && isControllerAuthorized(controller) && isPluginEngineOfferedToGuests(access.providerId);
      },
      isOffered: (providerId, controller, model) => {
        if (!isControllerAuthorized(controller)) return false;
        // A model the user turned off here (Settings → Model providers) is off for everyone.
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
      start: (input) => options.getMaker().startHostedAgentSession(REMOTE_AGENT_PLUGIN_ENGINE_KIND,
        hostedStartOptions(input)),
    },
    ...(options.managedSkills ? { managedSkills: options.managedSkills } : {}),
    startHosted: async (input) => {
      if (input.groupProviderId) await bindLocalHostedGroupFastPolicy(input.groupProviderId, input.hostSessionId);
      return options.getMaker().startHostedAgentSession(input.kind, {
        ...hostedStartOptions(input),
        fastModePolicy: createSubscriptionFastPolicy(input.hostSessionId,
          () => getSessionProvider(input.hostSessionId) ?? input.options.providerId, input.requireGroupFastPolicy),
      });
    },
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
          if (delegatedProviderShareGuestAccess(controller)) return true;
          const access = isProviderSharePeer(controller) ? guestAccessForTask(controller, sessionId) : null;
          const rule = remoteModelAccess.read(providerId, access?.memberId);
          return rule.models !== null || rule.providerModels !== null || !!(rule.memberBudget?.enabled && rule.memberBudget.rules.length);
        } catch { return true; }
      },
      resolve: async (kind, model, providerId, controller, sessionId, context) => {
        const views = await getDesktopProviderService().listProviders({ allowSideEffects: false });
        const access = isProviderSharePeer(controller) ? guestAccessForTask(controller, sessionId) : null;
        const memberId = access?.memberId;
        const allowed = (id: string) => {
          if (!providerOpenTo(controller, id) || !shareTaskModelAllowed(controller, model, sessionId) || !remoteModelAccess.allows(id, model, memberId)) return false;
          assertMemberBudget(id, model, memberId);
          return true;
        };
        // 受邀者：来源钉在分享的供应商上，且要它提供所选模型(启动与每次换模型都核对)。
        if (isProviderSharePeer(controller)) {
          // G still names O's shared provider; M resolves that alias to its own group member provider.
          const delegated = sessionId ? delegatedProviderShareTaskAccess(controller, sessionId) : null;
          return resolveGuestProviderId(
            views,
            access?.providerId,
            (id) => guestAllows(controller, id, sessionId) && allowed(id),
            kind,
            model,
            delegated ? undefined : providerId,
            context,
          );
        }
        return resolveSharedProviderId(views, allowed, kind, model, providerId);
      },
      isAllowed: (providerId, controller, model, sessionId) => {
        const access = isProviderSharePeer(controller) ? guestAccessForTask(controller, sessionId) : null;
        return (isProviderSharePeer(controller) ? guestAllows(controller, providerId, sessionId) : isRemoteProviderInvocationAllowed(providerId))
          && shareTaskModelAllowed(controller, model ?? '', sessionId)
          && remoteModelAccess.allows(providerId, model ?? '', access?.memberId)
          && (assertMemberBudget(providerId, model ?? '', access?.memberId), true);
      },
    },
    // 受邀者任务的出站登记：本机 proxy 只让它经分享的供应商、用它提供的模型。
    bindGuestProviderRoute: createGuestProviderRouteBinder({
      readProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
      guestAccess: guestAccessForTask,
      modelAllowed: shareTaskModelAllowed,
      modelRestricted: (controller, sessionId) => delegatedProviderShareTaskAccess(controller, sessionId) !== null,
      ownerAllowed: isControllerAuthorized,
      providerAllowed: isRemoteProviderInvocationAllowed,
      modelAccess: remoteModelAccess,
      memberBudgetAllows,
      memberBudgetDenial,
      receiptMeteringAllowed: (controller, sessionId) => delegatedProviderShareTaskAccess(controller, sessionId) === null,
      recordRequestUsage: (controller, providerId, kind, sample) => {
        const peer = parseProviderSharePeer(controller);
        if (peer?.role === 'guest' && peer.memberId) usage.record(peer.shareId, peer.memberId,
          { providerId, kind, memberKey: 'local', samples: [{ ...sample, turns: 0, sdkCostUsd: 0 }] });
      },
    }),
    // Codex 与 Pi 的会话历史在受邀者目录里，随它整体删除；这里清 Claude Code 的项目记录与 Pi 子代理运行目录。
    purgeHostedTranscripts: async (hostSessionIds, nativeIds) => {
      const assertCurrent = captureProviderManagementScope();
      const images = captureGeneratedImageStorage();
      for (const id of hostSessionIds) {
        for (const record of await images.journal.list(`remote:${id}`)) await images.release(record.scope, record.id);
      }
      await purgeClaudeHostedTranscripts(hostSessionIds);
      await purgeClaudeHostedSessionArtifacts(nativeIds);
      await purgePiHostedSubagentRuns(hostSessionIds, path.join(options.userDataDir, 'pi-agent-home'));
      // These histories have been permanently revoked and purged. Ordinary
      // task close/idle retains bindings so resuming cannot restore Fast.
      await groupFastPolicyStore.forgetSessions(hostSessionIds, assertCurrent);
    },
    recordGuestUsage: (controller, sample, sessionId) => {
      const peer = parseProviderSharePeer(controller);
      if (peer?.role === 'guest' && peer.memberId) {
        // O receives only model/counter data for the matching delegated task.
        const authority = sessionId ? delegatedProviderShareReceiptAuthority(controller, sessionId) : null;
        if (authority?.availability && sessionId) {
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
      // 同账号的组所在电脑替它的受邀者转过来的任务：记在那台电脑名下(经那台使用)。
      else if (!peer) recordDeviceUsage(controller, sample, 'relay');
    },
    recordOwnerUsage: (controller, sample) => recordDeviceUsage(controller, sample, 'device'),
    // 供应商组(本机是组所在电脑)：受邀者的任务按组分给组内电脑，本机中转(provider-groups.md §4)。
    groupRelay,
    generateSharedImage: generateSharedSubscriptionImage,
    sharedImageMemberAllowed: (providerId, member, reshareKey) => {
      const current = readProviderGroup(providerId)?.members.find(candidate => candidate.key === member.memberKey);
      return !!current && !current.paused && current.providerId === member.providerId
        && (current.kind === 'local' ? !member.agentDeviceId :
          current.agentDeviceId === member.agentDeviceId
          && (current.kind === 'device' || providerGroupReshare.allows(member.agentDeviceId, reshareKey)));
    },
    canSwitchLocalAccount: async ({ providerId, hostSessionId, model }) => {
      if (readProviderGroup(providerId)?.autoSwitch === false) return false;
      return await canSwitchHostedSubscriptionAccount(providerId, hostSessionId, model)
        && readProviderGroup(providerId)?.autoSwitch !== false;
    },
    groupContinuity: hasProviderGroupContinuityHandler,
    directGuestExecution: {
      acceptDelegated: acceptShareAvailability,
      async beginDelegatedTurn(controller, sessionId, executionId, complete) {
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
        try {
          const { identity, location } = directTaskContext(controller, sessionId);
          if (!location) return;
          if (hasNativeHistory) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Native history belongs to its original executor');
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
            // Remote revocation is best effort; the durable handoff must finish
            // before O accepts history, even if the failed executor is offline.
            void revokeRetiredDirectReceiptRoutes(key, routes);
          });
        } finally {
          if (allocations.get(key) === turn) allocations.delete(key);
          finish();
        }
      },
      async allocate(controller, request) {
        const preparing = request.op === 'standby-prepare';
        const requestedExecutor = request.op === 'allocate' ? request.preferredExecutorDeviceId : undefined;
        // New tasks may select the legacy relay path. Pinned history must
        // retain its executor and expose a bounded, public failure reason.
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
          return unavailable(remoteModelAccess.allows(access.providerId, request.model, access.memberId) ? 'policy' : 'model');
        }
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
        const preferred = location?.executorDeviceId ?? requestedExecutor;
        // A live G→M task cannot be renewed on a newly selected M: its run and
        // reliable link remain on the original executor, including after O restarts.
        if (preferred && !location && !group?.members.some((member) => member.kind === 'device'
          && member.agentDeviceId === preferred)) return unavailable('history');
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
        const canFallbackExecutor = !location && !retained && !preferred && !!group;
        const baseExclude = request.op === 'standby-prepare'
          ? new Set(group!.members.filter(member =>
              member.kind !== 'device' || member.agentDeviceId === request.excludeExecutorDeviceId
              || (member.agentDeviceId !== null && (standbyByExecutor!.get(member.agentDeviceId) ?? 0) >= maxStandbyRoutesPerExecutor)).map(member => member.key))
          : preferred
            ? new Set(group!.members.filter((member) => member.kind !== 'device'
              || member.agentDeviceId !== preferred).map((member) => member.key))
            : new Set<string>();
        const attemptedFailedDevices = new Set<string>();
        const failedMemberKeys = () => group
          ? group.members
            .filter((member) => member.kind === 'device' && !!member.agentDeviceId
              && attemptedFailedDevices.has(member.agentDeviceId))
            .map((member) => member.key)
          : [];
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
          const cooled = canFallbackExecutor ? cooledDirectMemberKeys(access.providerId, group!.members) : new Set<string>();
          const failedMembers = failedMemberKeys();
          const exclude = new Set([...baseExclude, ...failedMembers, ...cooled]);
          const planned = await groupRelay.plan({ kind: request.agentKind, model: request.model,
            direct: true, providerId: access.providerId, exclude, reserve: !preparing });
          const hasSelectedMember = Boolean(planned && 'sameAccount' in planned && planned.sameAccount);
          if (hasSelectedMember || !canFallbackExecutor || cooled.size === 0) return planned;
          if (planned && 'load' in planned) planned.load?.release();
          // Real `groupRelay.plan()` returns `{ kind: 'unavailable' }` (not `null`)
          // when every remaining member is excluded. Retry once without the cooldown
          // exclusion so a single-executor group can recover instead of blackholing.
          const fallbackExclude = new Set([...baseExclude, ...failedMembers]);
          return groupRelay.plan({ kind: request.agentKind, model: request.model,
            direct: true, providerId: access.providerId, exclude: fallbackExclude, reserve: !preparing });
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
        } = { step: 'caps', hadPreviousReceipt: false };
        try {
          const assertCurrent = (generation = location?.generation) => {
            const current = directTaskContext(controller, request.sessionId);
            const live = current.access;
            const currentGroup = readProviderGroup(access.providerId);
            if (current.identity.ownerScope !== identity.ownerScope || current.identity.ownerDeviceId !== identity.ownerDeviceId
              || current.joinedAt !== joinedAt
              || current.location?.generation !== generation
              || readDeviceLinkSettings().revokedControllers.includes(selected.agentDeviceId)
              || live.providerId !== access.providerId || !remoteModelAccess.allowsDelegatedExecution(live.providerId, request.model, live.memberId)
              || (!location && !currentGroup?.members.some((member) => member.kind === 'device'
                && member.key === selected.memberKey && member.agentDeviceId === selected.agentDeviceId
                && member.providerId === selected.providerId))) {
              throw sharedTaskRecoveryError('authorization', 'denied');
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
          // The executor checks this server grant before installing a local
          // guest lease. Never lengthen its lease ahead of server confirmation.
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
              // No task lease or process was installed. A rotated transport
              // entry may still serve another task, so leave it to expire.
              if ('load' in selected) selected.load?.release();
              return { standbyRetry: true as const };
            }
            assertCurrent();
            allocationProgress.step = 'journal-register';
            // Persist a provisional route before M can execute. A crash before
            // commit leaves recovery enough information to revoke M's lease.
            const cleanupEpoch = await usage.registerDirectReceiptRoute(receiptRoute);
            // Modern M authenticates O once for both the lease and speed policy.
            // Old M retains its original prebinding handshake.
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
            // The committed route is now counted in directRoutes; release in-flight reservations.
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
            clearDirectExecutorCooldown(access.providerId, selected.agentDeviceId);
            return { deviceId: selected.agentDeviceId, generation: granted.generation,
              ...(granted.linkedShareAgentNet ? { linkedShareExecutor: true as const } : {}),
              ...(standbyCurrent ? { standby: true as const } : {}),
              ...(canPrepare(selected.agentDeviceId) ? { canPrepareStandby: true as const } : {}),
              leaseDurationMs: Math.min(30 * 60_000, Math.max(0, Math.floor(granted.expiresAt - Date.now()))) };
          } catch (error) {
            dropLiveDirectReceiptRoute(receiptRoute);
            // M's new grant may have replaced an active A lease. Re-grant A with
            // a fresh server generation, keeping its run alive and its journal
            // current. This also rolls back a failed B model authorization.
            let previousRestored = false;
            if (previousReceipt && previousDirectRouteAllowed(previousReceipt)) {
              try {
                const restored = await restorePreviousDirectGrant(previousReceipt);
                if (effectiveOld && directRoutes.get(routeKey) === effectiveOld) directRoutes.set(routeKey, {
                  ...effectiveOld, generation: restored.generation, expiresAt: restored.expiresAt, standbyLimit: restored.standbyLimit,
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
            // M may never have accepted the new grant. Quarantine O's old route
            // until a fresh grant confirms its state, without revoking g1's
            // committed evidence merely because g2 was sent.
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
            if (revoked.every((result) => result.status === 'fulfilled')) {
              if (memberGrantAttempted && previousReceipt && previousDirectRouteAllowed(previousReceipt)) {
                // g2 could have missed M entirely. Keep the provisional marker
                // so restart/reconciliation retries g1 without advertising it.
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
          log.warn('provider group direct allocation failed', {
            op: request.op,
            stage: allocationProgress.step,
            executorDeviceId: selected.agentDeviceId,
            pinned: Boolean(preferred),
            attempt,
            error: String(error),
          });
          const isExecutorFailure = (() => {
            if (allocationProgress.hadPreviousReceipt) return false;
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
              // `bindGroupFastPolicy` prepares owner-local storage before contacting M.
              // Only retry when the failure carries a remote/transport error marker.
              const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
              return /^\[(?:REMOTE_AGENT_[A-Z_]+|DEVICE_OFFLINE|TIMEOUT|INVOKE_TIMEOUT|DEVICE_UNRESPONSIVE|NOT_CONNECTED|LINK_NOT_OPEN|LINK_CLOSED|PEER_RESET)\]/.test(message)
                || (typeof code === 'string' && [
                  'DEVICE_OFFLINE', 'TIMEOUT', 'INVOKE_TIMEOUT', 'DEVICE_UNRESPONSIVE',
                  'NOT_CONNECTED', 'LINK_NOT_OPEN', 'LINK_CLOSED', 'PEER_RESET',
                ].includes(code));
            }
            return true;
          })();
          if (canFallbackExecutor && isExecutorFailure) {
            markDirectExecutorCooldown(access.providerId, selected.agentDeviceId);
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
        const peer = parseProviderSharePeer(controller);
        const ownerDeviceId = getSelfDeviceId();
        if (peer?.role !== 'guest' || !ownerDeviceId) return;
        const key = JSON.stringify([controller, request.sessionId]);
        // A failed g1 open can report after g2 has already been allocated.
        // Serialize with allocation before comparing the durable generation.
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
            // The journal is the restart boundary. A failed write leaves the
            // assignment intact so reconciliation can still find it.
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
          && readProviderGroup(current.groupProviderId)?.autoSwitch === true
          && (current.kind === 'historical' || liveDirectTargetAllowed(current.route))) {
          return Promise.resolve({ token: previous.token, generation: current.generation });
        }
        const lastAttempt = directSwitchAttempts.get(key) ?? 0;
        if (Date.now() - lastAttempt < 10_000 || directSwitchPending.size >= 32) return Promise.resolve({});
        directSwitchAttempts.set(key, Date.now());
        for (const [id, at] of directSwitchAttempts) {
          if (Date.now() - at >= 2 * 60_000) directSwitchAttempts.delete(id);
        }
        if (directSwitchAttempts.size > 512) directSwitchAttempts.delete(directSwitchAttempts.keys().next().value!);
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
                && target.route.expiresAt > Date.now()
                && liveDirectTargetAllowed(target.route);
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
          // The guest's error is only a request to move its own task. It never
          // cools an executor or changes group health without an owner-side signal.
          const group = readProviderGroup(target.groupProviderId);
          const matchedKeys = group?.members.filter((member) => member.kind === 'device'
            && member.agentDeviceId === target.executorDeviceId).map((member) => member.key) ?? [];
          const exclude = new Set(matchedKeys.length > 0 ? matchedKeys : [target.memberKey]);
          // O may inspect its own M, but never expose the private account view to G.
          // A blocked bound account plus a real replacement admission allows one
          // fresh, isolated handoff on M. It never resumes the old account's ID.
          // Historical (expired-lease) restores failed before opening on M, so
          // always move off M instead of probing M for a same-machine account swap.
          let canChangeAccount = false;
          if (target.kind === 'live' && (target.providerId === 'openai' || target.providerId === 'anthropic')) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const reply = await Promise.race([
                remoteBackgroundInvoke(target.executorDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{
                  action: 'session', providerId: target.providerId,
                  sessionId: hostSessionIdFor(controller, request.sessionId), model: target.model,
                }]),
                new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2000); }),
              ]);
              const view = reply?.ok ? parseSubscriptionSessionAccountView(reply.result, target.providerId) : null;
              canChangeAccount = view?.state === 'bound' && view.account.blocked === true
                && view.account.switchAvailable === true;
            } catch { /* Old/unreachable M: keep the established machine-switch path. */ }
            finally { if (timer) clearTimeout(timer); }
          }
          if (!valid()) return {};
          const plan = (avoid: ReadonlySet<string>) => groupRelay.plan({ kind: target.agentKind as 'claude-code' | 'codex' | 'pi',
            model: target.model, providerId: target.groupProviderId,
            exclude: avoid, reshareKey: reshareKeyForGuest(controller) }).catch(() => null);
          let next = await plan(canChangeAccount ? new Set() : exclude);
          if (canChangeAccount) {
            if (!valid()) return {};
            if (next?.kind === 'member' && next.agentDeviceId === target.executorDeviceId) {
              const token = host?.issueDirectGroupSwitchToken(controller, request.sessionId, exclude, true);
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
          const token = host?.issueDirectGroupSwitchToken(controller, request.sessionId,
            exclude);
          if (!token) return {};
          directSwitchIssued.set(key, { generation: target.generation,
            executorDeviceId: target.executorDeviceId, at: Date.now(), token, ownerScope: providerShareOwnerKey() });
          return { token, generation: target.generation };
        })().finally(() => { directSwitchPending.delete(key); });
        directSwitchPending.set(key, work);
        return work;
      },
      async switched(controller, sessionId, token) {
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
          // Disk is the restart boundary. A failed write leaves the token and
          // live route intact, so this open fails and can retry with the token.
          // Uncommitted provisional routes on the old executor stay queued for
          // reconcileDirectJournal to finish revoking once that executor is reachable.
          for (const route of committedRoutes) await usage.markDirectReceiptRouteRevoked(route);
          if (location && !await usage.markDirectTaskRelayed(location, issued.generation)) {
            throw new Error('Provider share direct assignment changed during switch');
          }
          void revokeRetiredDirectReceiptRoutes(key, committedRoutes);
          // A lost open response or local placement write must be able to
          // retry the same handoff after this direct route has been retired.
          directSwitchIssued.set(key, { ...issued, confirmed: true });
          directSwitchAttempts.delete(key);
          return true;
        });
        } finally {
          if (allocations.get(key) === turn) allocations.delete(key);
          finish();
        }
      },
      sessionAllowed: (controller, sessionId, agentKind) => ownedProviderShareGuestAccess(controller) !== null
        || delegatedProviderShareSessionAllowed(controller, sessionId, agentKind),
      sessionDelegated: (controller, sessionId) => delegatedProviderShareTaskAccess(controller, sessionId) !== null,
      async usage(controller, request) {
        const ownerDeviceId = getSelfDeviceId();
        if (!ownerDeviceId) throw new Error('REMOTE_AGENT_INVALID');
        await usage.recordDirectReceipt(providerShareOwnerKey(), ownerDeviceId, controller, request);
      },
      delegate(controller, request) { return applyProviderShareDelegation(controller, request); },
      forget: revokeDelegatedProviderShareGuest,
    },
    // 转分享(本机是分享者)：受邀者的组替它分享的人转来的任务，只在本机主人同意过那个人时运行。
    reshare: { canUse: (controller) => ownedProviderShareGuestAccess(controller) !== null,
      sync: handleProviderShareReshare, allows: providerShareReshareAllows },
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
  const purgeMemberControllers = createProviderShareMemberPurger({
    userDataDir: options.userDataDir, usage, current,
    ownerScope: providerShareOwnerKey, ownerDeviceId: getSelfDeviceId,
    isCurrent: () => host === current, hasAccess: (controller) => ownedProviderShareGuestAccess(controller) !== null,
  });
  stopFastPolicySync = startGroupFastPolicySync();
  setRemoteAgentHandler({
    handle: async (controller, raw) => {
      await previousHostDisposal;
      if (host !== current) throw new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent host has been replaced');
      return current.handle(controller, raw);
    },
    abortAll: (reason) => {
      void current.abortAll(reason);
    },
    abortControllers: (match) => current.abortControllers(match),
    revalidateModelAccess: () => current.revalidateModelAccess(),
    abortReshare: (match, reshareKey) => current.abortReshare(match, reshareKey),
    purgeControllers: purgeMemberControllers,
    activeControllers: () => current.activeControllers(),
    limitUsage: () => current.limitUsage(),
    turnRunningControllers: () => current.turnRunningControllers(),
    sharedGroupStatus: (providerId, guestController) => groupRelay.sharedStatus(providerId, guestController),
  });
}

/** 本机替其他电脑运行、正在运行一轮的远程 Agent 任务用的本机供应商(每个任务一项)；服务没起来时为空。 */
export function remoteAgentHostRunningProviders(): string[] {
  return host?.turnRunningProviders() ?? [];
}

export function resolveRemoteAgentHostClaudeSessionId(sdkSessionId: string): string | null {
  return host?.resolveClaudeSessionId(sdkSessionId) ?? null;
}

/** 退出时结束全部远程 Agent 任务。 */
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

/**
 * 同账号另一台电脑在本机运行的这一轮(远程与分享页按使用方的用量)：那台自己的任务记在「我的其他电脑」下，
 * 那台作为组所在电脑替受邀者转来的记在「经其他电脑转来」下。
 */
function recordDeviceUsage(controller: string, sample: RunUsageRecord, via: 'device' | 'relay'): void {
  if (!sample.providerId) return;
  currentProviderPartyUsageStore().record(
    { kind: via, deviceId: controller },
    { kind: sample.kind, providerId: sample.providerId, memberKey: sample.memberKey, samples: sample.samples },
  );
}
