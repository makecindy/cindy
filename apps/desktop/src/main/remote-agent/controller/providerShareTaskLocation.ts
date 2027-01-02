import { allocateShareAvailability, lookupShareAvailability, reportShareAvailabilityStatus } from '../../device-link/providerShareAvailability.js';
import { parseProviderSharePeer, providerShareHostPeer, type RemoteAgentKind } from '@cindy/device-link';

import { getRemoteLinkCloseEpoch, isPeerRestarting, notePeerRestartAuthorized, onPeerRestartRecovered, openRemoteLink, remoteBackgroundInvoke, wasPeerRecentlyRestarted } from '../../device-link/index.js';
import { isCrossRegionProviderShareTarget, renewCrossRegionProviderShareLink } from '../../device-link/providerShareCrossRegion.js';
import { parseProviderShareAgentDeviceId } from '../../device-link/providerShareGuest.js';
import { RemoteAgentRunClient, remoteAgentInvoker } from './runClient.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { getClientEndpoint } from '../../clientEndpointsService.js';
import { createLogger } from '../../logger.js';
import {
  findReceivedShare,
  findReceivedShareForExecution,
  getConfirmedReceivedShareIds,
  isReceivedShareExplicitlyLeft,
  providerShareAccessEpoch,
} from '../../device-link/providerShareGuest.js';
import { hasLinkedProviderShareGuest, noteLinkedProviderShareExecutor } from '../../device-link/agentNetLinkedShares.js';
import {
  attachStartupReplayScope,
  probeSharedTask,
  sharedTaskFailureReason,
  sharedTaskRecoveryError,
  sharedTaskRecoveryReason,
} from '../../../shared/sharedTaskRecovery.js';
import { readAgentNetStandbyPlacement, type AgentNetStandbyPlacement } from './agentNetStandbyPlacement.js';
import { readAgentNetPoolPlacement } from './agentNetPoolPlacement.js';
import { poolTargetFor } from '../../device-link/agentNetPoolTarget.js';

type SharedTaskAuthorization = { availability?: boolean; standby?: boolean; directStatusBatch?: boolean; target: string; direct: boolean; reused?: boolean; generation?: string; leaseDeadline?: number; wallDeadline?: number; authorizedUntil?: number; renewAt?: number };
const GRANT_ID = /^[0-9a-f-]{36}$/;
const SHARED_TASK_LOCATION_RETRY_BUDGET_MS = 120_000;
type RetainedTask = SharedTaskAuthorization & { agentKind: RemoteAgentKind; model: string; current(): boolean };
const retainedTasks = new Map<string, RetainedTask>();
const taskKey = (ownerRoute: string, sessionId: string) => JSON.stringify([ownerRoute, sessionId]);
const isShareStateError = (error: unknown) => error instanceof Error && /^\[REMOTE_AGENT_SHARE_(?:PAUSED|REMOVED|LEGACY_DISABLED)\]/.test(error.message);

const log = createLogger('remote-agent:shared-task-location');

function sharedTaskLocationCode(error: unknown): string | undefined {
  const explicit = (error as { code?: unknown } | null)?.code;
  if (typeof explicit === 'string' && explicit !== 'IPC_ERROR') return explicit;
  if (!(error instanceof Error)) return undefined;
  return /^(?:\[REMOTE_AGENT_(?:UNAVAILABLE|OFFLINE|ACCESS_DENIED|TIMEOUT|UNRESPONSIVE)\]\s+)?\[([A-Z_]+)\]/.exec(error.message)?.[1];
}

function locateRelayFailure(code: string | undefined) {
  switch (code) {
    case 'DEVICE_LINK_NOT_CONNECTED': return 'NOT_CONNECTED';
    case 'DEVICE_LINK_DEVICE_OFFLINE': case 'REMOTE_AGENT_OFFLINE': return 'DEVICE_OFFLINE';
    case 'NOT_CONNECTED': case 'LINK_NOT_OPEN': case 'LINK_CLOSED': case 'PEER_RESET': case 'DEVICE_OFFLINE': return code;
    default: return undefined;
  }
}

function locateFailureLogCode(code: string | undefined): string {
  switch (code) {
    case 'ACCESS_REVOKED': case 'PERMISSION_DENIED': case 'REMOTE_DISABLED': case 'UNAUTHORIZED':
    case 'DEVICE_LINK_ACCESS_REVOKED': case 'DEVICE_LINK_REMOTE_DISABLED':
    case 'REMOTE_AGENT_SHARE_PAUSED': case 'REMOTE_AGENT_SHARE_REMOVED': case 'REMOTE_AGENT_SHARE_LEGACY_DISABLED':
    case 'TIMEOUT': case 'INVOKE_TIMEOUT': case 'DEVICE_UNRESPONSIVE': return code;
    default: return locateRelayFailure(code) ?? 'UNKNOWN';
  }
}

function transportProvedNotInFlight(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    if ((current as { inFlight?: unknown }).inFlight === false) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function captureShareAuthorizationFence(
  shareId: string,
  options?: {
    signal?: AbortSignal;
    retainedWindow?: RetainedTask;
    target?: string;
    targetCloseEpoch?: number;
  },
): () => void {
  const signal = options?.signal;
  const retainedWindow = options?.retainedWindow;
  const target = options?.target;
  const targetCloseEpoch = options?.targetCloseEpoch;
  const owner = activeOwnerScopeKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const accessEpoch = providerShareAccessEpoch(shareId);
  const initialShare = findReceivedShare(shareId, { retainUnavailable: true });
  const memberId = initialShare?.status === 'active' ? initialShare.memberId : undefined;
  return () => {
    signal?.throwIfAborted();
    if (retainedWindow && !retainedWindow.current()) {
      throw sharedTaskRecoveryError('authorization', 'history');
    }
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner
      || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint) {
      throw sharedTaskRecoveryError('authorization', 'denied');
    }
    if (providerShareAccessEpoch(shareId) !== accessEpoch) {
      throw sharedTaskRecoveryError('authorization', 'denied');
    }
    const retainedShare = findReceivedShare(shareId, { retainUnavailable: true });
    if (retainedShare) {
      if (retainedShare.status !== 'active'
        || (memberId !== undefined && retainedShare.memberId !== memberId)) {
        throw sharedTaskRecoveryError('authorization', 'denied');
      }
    } else {
      const left = typeof isReceivedShareExplicitlyLeft === 'function' && isReceivedShareExplicitlyLeft(shareId);
      const confirmed = typeof getConfirmedReceivedShareIds === 'function' ? getConfirmedReceivedShareIds() : null;
      if (left || (confirmed !== null && !confirmed.has(shareId))) {
        throw sharedTaskRecoveryError('authorization', 'denied');
      }
    }
    if (target !== undefined && targetCloseEpoch !== undefined
      && getRemoteLinkCloseEpoch(target) !== targetCloseEpoch) {
      throw sharedTaskRecoveryError('executor', 'relay');
    }
  };
}

export function rememberSharedTaskAuthorization(ownerRoute: string, sessionId: string, agentKind: RemoteAgentKind,
  model: string, grant: SharedTaskAuthorization): void {
  if (!grant.direct || grant.leaseDeadline === undefined || grant.wallDeadline === undefined || grant.authorizedUntil === undefined) return;
  const wallUntil = Math.min(grant.authorizedUntil, grant.wallDeadline), monoUntil = grant.leaseDeadline;
  const owner = activeOwnerScopeKey(), endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const closeEpoch = getRemoteLinkCloseEpoch(grant.target);
  const ownerEpoch = getRemoteLinkCloseEpoch(ownerRoute);
  const shareId = parseProviderShareAgentDeviceId(ownerRoute);
  const findShare = grant.standby ? findReceivedShareForExecution : findReceivedShare;
  const share = shareId ? findShare(shareId, { existingLease: true }) : null;
  if (!share || share.status !== 'active') return;
  const accessEpoch = providerShareAccessEpoch(shareId!);
  const ownerTarget = share.hostDeviceId ? providerShareHostPeer(shareId!, share.hostDeviceId) : ownerRoute;
  const hostEpoch = getRemoteLinkCloseEpoch(ownerTarget);
  const identity = JSON.stringify([share.memberId, share.hostDeviceId, share.providerId]);
  const key = taskKey(ownerRoute, sessionId);
  const current = () => {
    if (Date.now() >= wallUntil || performance.now() >= monoUntil) {
      if (retainedTasks.get(key) === entry) retainedTasks.delete(key);
      return false;
    }
    const now = shareId ? findShare(shareId, { existingLease: true }) : null;
    return retainedTasks.get(key) === entry && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner
      && getClientEndpoint('deviceLinkApiBaseUrl') === endpoint
      && getRemoteLinkCloseEpoch(grant.target) === closeEpoch && getRemoteLinkCloseEpoch(ownerRoute) === ownerEpoch
      && getRemoteLinkCloseEpoch(ownerTarget) === hostEpoch && providerShareAccessEpoch(shareId!) === accessEpoch
      && now?.status === 'active' && JSON.stringify([now.memberId, now.hostDeviceId, now.providerId]) === identity
      && Date.now() < wallUntil && performance.now() < monoUntil;
  };
  const entry = { ...grant, agentKind, model, current };
  for (const [key, entry] of retainedTasks) if (!entry.current()) retainedTasks.delete(key);
  if (retainedTasks.size >= 512) retainedTasks.delete(retainedTasks.keys().next().value!);
  retainedTasks.set(key, entry);
}

export function forgetSharedTaskAuthorization(ownerRoute: string, sessionId: string, expectedGeneration?: string): void {
  if (expectedGeneration !== undefined && retainedTasks.get(taskKey(ownerRoute, sessionId))?.generation !== expectedGeneration) return;
  retainedTasks.delete(taskKey(ownerRoute, sessionId));
}

export function captureSharedTaskAuthorizationCheck(ownerRoute: string, sessionId: string,
  agentKind: RemoteAgentKind, model: string, target: string): (() => boolean) | null {
  const retained = retainedTasks.get(taskKey(ownerRoute, sessionId));
  return retained?.agentKind === agentKind && retained.model === model && retained.target === target
    && retained.current() ? retained.current : null;
}

export function sharedTaskLeaseDeadline(value: unknown, requestedAt: number): number | undefined {
  const duration = value && typeof value === 'object' ? (value as { leaseDurationMs?: unknown }).leaseDurationMs : undefined;
  if (duration === undefined) return undefined;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > 30 * 60_000) {
    throw new Error('[REMOTE_AGENT_INVALID] shared task authorization has an invalid lifetime');
  }
  const deadline = requestedAt + duration;
  if (deadline <= performance.now()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
  return deadline;
}

export async function releaseSharedTaskAuthorization(
  ownerRoute: string, sessionId: string, generation?: string, preSend?: () => void,
): Promise<void> {
  const retained = retainedTasks.get(taskKey(ownerRoute, sessionId));
  if (retained?.generation === generation) forgetSharedTaskAuthorization(ownerRoute, sessionId);
  if (generation && retained?.availability) {
    const shareId = parseProviderShareAgentDeviceId(ownerRoute);
    if (shareId) await reportShareAvailabilityStatus(shareId, sessionId, generation, false, preSend);
    return;
  }
  if (generation) await remoteAgentInvoker(ownerRoute, remoteBackgroundInvoke)([{
    op: 'direct-release', sessionId, generation,
  }], preSend ? { preSend } : undefined);
}

export async function authorizeSharedTaskExecutor(
  ownerRoute: string, sessionId: string, agentKind: RemoteAgentKind, model: string,
  deviceId: string, releaseOnFailure: boolean | (() => void) = false, signal?: AbortSignal,
  retainedHistory?: SharedTaskAuthorization,
  deadlineAt?: number,
  preSend = typeof releaseOnFailure === 'function' ? releaseOnFailure : undefined,
): Promise<SharedTaskAuthorization> {
  signal?.throwIfAborted();
  const shareId = parseProviderShareAgentDeviceId(ownerRoute);
  if (!shareId) throw new Error('[REMOTE_AGENT_INVALID] a shared task owner is required');
  const target = providerShareHostPeer(shareId, deviceId);
  const retainedWindow = retainedHistory ? retainedTasks.get(taskKey(ownerRoute, sessionId)) : undefined;
  if (retainedHistory && (!retainedWindow || !retainedWindow.current()
    || retainedWindow.target !== target || retainedWindow.agentKind !== agentKind || retainedWindow.model !== model
    || (['generation', 'leaseDeadline', 'wallDeadline', 'authorizedUntil', 'renewAt'] as const)
      .some(key => retainedHistory[key] !== retainedWindow[key]))) {
    throw sharedTaskRecoveryError('authorization', 'history');
  }
  const closeEpoch = getRemoteLinkCloseEpoch(target);
  const assertAllocationCurrent = captureShareAuthorizationFence(shareId, {
    signal,
    retainedWindow,
    target,
    targetCloseEpoch: closeEpoch,
  });
  const saved = await lookupShareAvailability(shareId, sessionId);
  assertAllocationCurrent();
  if (saved && saved.executorDeviceId !== deviceId) throw sharedTaskRecoveryError('authorization', 'history');
  if (isPeerRestarting(ownerRoute) && !saved) {
    await probeSharedTask(
      'owner',
      () => RemoteAgentRunClient.caps(remoteAgentInvoker(ownerRoute, remoteBackgroundInvoke)),
      assertAllocationCurrent,
      signal,
      {
        isRestarting: () => isPeerRestarting(ownerRoute),
        onRecovered: (wake) => onPeerRestartRecovered(ownerRoute, wake),
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
        shouldRetryError: (err) => !isShareStateError(err),
      },
    ).catch(error => {
      signal?.throwIfAborted();
      if (isShareStateError(error)) throw error;
      if (error instanceof Error && sharedTaskRecoveryReason(error.message)) {
        throw attachStartupReplayScope(error, 'full-bootstrap');
      }
      throw attachStartupReplayScope(sharedTaskRecoveryError('owner', sharedTaskFailureReason(error), error), 'full-bootstrap');
    });
    assertAllocationCurrent();
  }
  const requestedAt = performance.now();
  const requestedWall = Date.now();
  const requestAllocate = () => (saved ? allocateShareAvailability(shareId, sessionId, agentKind, model, preSend)
    : remoteAgentInvoker(ownerRoute, remoteBackgroundInvoke)([{
      op: 'allocate', sessionId, agentKind, model, preferredExecutorDeviceId: deviceId,
      ...(hasLinkedProviderShareGuest(shareId) ? { linkedShareExecutor: true as const } : {}),
    }], preSend ? { preSend } : undefined));
  const value = await requestAllocate().catch(error => {
    signal?.throwIfAborted();
    const replayScope = transportProvedNotInFlight(error) ? 'full-bootstrap' : 'none';
    if (isShareStateError(error)) throw attachStartupReplayScope(error, 'none');
    if (error instanceof Error && sharedTaskRecoveryReason(error.message)) {
      throw attachStartupReplayScope(error, replayScope);
    }
    throw attachStartupReplayScope(
      sharedTaskRecoveryError('allocation', sharedTaskFailureReason(error), error),
      replayScope,
    );
  });
  const row = value && typeof value === 'object'
    ? value as { deviceId?: unknown; generation?: unknown; linkedShareExecutor?: unknown } : null;
  const generation = typeof row?.generation === 'string' && GRANT_ID.test(row.generation) ? row.generation : undefined;
  try {
    assertAllocationCurrent();
    if (row?.deviceId !== deviceId) {
      throw attachStartupReplayScope(sharedTaskRecoveryError('allocation', row?.deviceId ? 'history' : 'unknown'), 'none');
    }
    const leaseDeadline = sharedTaskLeaseDeadline(value, requestedAt);
    if (row.linkedShareExecutor === true) {
      noteLinkedProviderShareExecutor(shareId, deviceId,
        requestedWall + Math.max(0, (leaseDeadline ?? requestedAt + 30 * 60_000) - requestedAt));
    }
    const requireCurrentLink = (): void => {
      assertAllocationCurrent();
      if (leaseDeadline !== undefined && performance.now() >= leaseDeadline) {
        throw sharedTaskRecoveryError('authorization', 'history');
      }
    };
    requireCurrentLink();
    const releaseProbe = trackActiveSharedTaskProbe(target);
    const targetProbeOptions = {
      isRestarting: () => isPeerRestarting(target),
      onRecovered: (wake: () => void) => onPeerRestartRecovered(target, wake),
      ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    };
    let caps: Awaited<ReturnType<typeof RemoteAgentRunClient.caps>>;
    try {
      await probeSharedTask('executor', async () => {
        if (isCrossRegionProviderShareTarget(target)) await renewCrossRegionProviderShareLink(target);
        else await openRemoteLink(target);
      }, requireCurrentLink, signal, targetProbeOptions);
      requireCurrentLink();
      caps = await probeSharedTask(
        'capability',
        () => RemoteAgentRunClient.caps(remoteAgentInvoker(target, remoteBackgroundInvoke)),
        requireCurrentLink,
        signal,
        targetProbeOptions,
      );
      requireCurrentLink();
      notePeerRestartAuthorized(target);
    } finally {
      releaseProbe();
    }
    requireCurrentLink();
    if (!caps.directGuestExecution || !caps.agents.some(agent => agent.kind === agentKind && agent.available)) {
      throw attachStartupReplayScope(sharedTaskRecoveryError('capability', 'unsupported'), 'none');
    }
    const grant: SharedTaskAuthorization = { target, direct: true, ...(saved ? { availability: true } : {}), ...(generation ? { generation } : {}),
      ...((value as { directStatusBatch?: unknown } | null)?.directStatusBatch === true ? { directStatusBatch: true } : {}),
      ...(leaseDeadline !== undefined ? { leaseDeadline, wallDeadline: requestedWall + leaseDeadline - requestedAt,
        renewAt: requestedWall + Math.min(20 * 60_000, (leaseDeadline - requestedAt) * 2 / 3),
        authorizedUntil: requestedWall + Math.min(29 * 60_000, leaseDeadline - requestedAt) } : {}) };
    if (retainedWindow) {
      for (const key of ['leaseDeadline', 'wallDeadline', 'authorizedUntil', 'renewAt'] as const) {
        const previous = retainedWindow[key];
        if (previous !== undefined) grant[key] = Math.min(grant[key] ?? previous, previous);
      }
      grant.reused = true;
    }
    rememberSharedTaskAuthorization(ownerRoute, sessionId, agentKind, model, grant);
    return grant;
  } catch (error) {
    preSend?.();
    if (signal?.aborted) {
      void releaseSharedTaskAuthorization(ownerRoute, sessionId, generation, preSend).catch(() => undefined);
      signal.throwIfAborted();
    }
    if (releaseOnFailure) await releaseSharedTaskAuthorization(ownerRoute, sessionId, generation, preSend).catch(() => undefined);
    if (error instanceof Error) attachStartupReplayScope(error, 'none');
    throw error;
  }
}

export async function authorizeSharedTaskHistory(
  agentDeviceId: string, sessionId: string, agentKind: RemoteAgentKind, model: string, signal?: AbortSignal,
  knownPlacement?: AgentNetStandbyPlacement | null,
  deadlineAt?: number,
  preSend?: () => void,
): Promise<SharedTaskAuthorization> {
  signal?.throwIfAborted();
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (!shareId) return { target: agentDeviceId, direct: false };
  const poolPlacement = readAgentNetPoolPlacement(shareId, sessionId);
  if (poolPlacement && providerShareHostPeer(poolPlacement.resourceId, poolPlacement.hostDeviceId) === poolPlacement.target) {
    const share = findReceivedShare(shareId, { retainUnavailable: true });
    const projected = share ? poolTargetFor(share) : undefined;
    if (share?.status !== 'active' || share.memberId !== poolPlacement.memberId
      || (projected?.shareHostDeviceId ?? share.hostDeviceId) !== poolPlacement.shareHostDeviceId
      || (projected?.shareProviderId ?? share.providerId) !== poolPlacement.shareProviderId) {
      throw sharedTaskRecoveryError('authorization', 'denied');
    }
    return { target: poolPlacement.target, direct: false };
  }
  const assertHistoryCurrent = captureShareAuthorizationFence(shareId, { signal });
  const retained = retainedTasks.get(taskKey(agentDeviceId, sessionId));
  if (retained?.current() && retained.agentKind === agentKind && retained.model === model) {
    try {
      const caps = await RemoteAgentRunClient.caps(remoteAgentInvoker(retained.target, remoteBackgroundInvoke));
      assertHistoryCurrent();
      if (!retained.current()) throw sharedTaskRecoveryError('authorization', 'history');
      if (!caps.directGuestExecution || !caps.agents.some(agent => agent.kind === agentKind && agent.available)) {
        throw sharedTaskRecoveryError('capability', 'unsupported');
      }
      notePeerRestartAuthorized(retained.target);
      return { target: retained.target, direct: true, reused: true, availability: retained.availability, standby: retained.standby,
        directStatusBatch: retained.directStatusBatch, generation: retained.generation,
        leaseDeadline: retained.leaseDeadline, wallDeadline: retained.wallDeadline,
        authorizedUntil: retained.authorizedUntil, renewAt: retained.renewAt };
    } catch (error) {
      assertHistoryCurrent();
      const code = (error as { code?: unknown })?.code;
      const peer = parseProviderSharePeer(retained.target);
      const restartReauthorizeCodes = wasPeerRecentlyRestarted(retained.target)
        ? ['TIMEOUT', 'INVOKE_TIMEOUT', 'DEVICE_UNRESPONSIVE', 'LINK_NOT_OPEN', 'ACCESS_REVOKED', 'REMOTE_AGENT_SHARE_UNAVAILABLE', 'DEVICE_OFFLINE', 'LINK_CLOSED', 'PEER_RESET', 'NOT_CONNECTED', 'AGENT_NET_SOCKET_CLOSED', 'AGENT_NET_SESSION_CLOSED', 'NATIVE_CONNECTION_CLOSED']
        : ['TIMEOUT', 'INVOKE_TIMEOUT', 'DEVICE_UNRESPONSIVE', 'LINK_NOT_OPEN'];
      if (!retained.current() || !peer || peer.role !== 'host'
        || !restartReauthorizeCodes.includes(String(code))) {
        if (error instanceof Error && sharedTaskRecoveryReason(error.message)) throw error;
        throw sharedTaskRecoveryError('capability', sharedTaskFailureReason(error), error);
      }
      return authorizeSharedTaskExecutor(agentDeviceId, sessionId, agentKind, model, peer.deviceId, false, signal, retained, deadlineAt, preSend);
    }
  }
  const placement = knownPlacement === undefined ? await readAgentNetStandbyPlacement(shareId, sessionId) : knownPlacement;
  assertHistoryCurrent();
  if (placement) {
    const share = findReceivedShare(shareId), target = parseProviderSharePeer(placement.target);
    if (share?.status !== 'active' || share.memberId !== placement.memberId || share.hostDeviceId !== placement.ownerDeviceId
      || target?.role !== 'host' || target.shareId !== shareId) throw sharedTaskRecoveryError('authorization', 'denied');
    return authorizeSharedTaskExecutor(agentDeviceId, sessionId, agentKind, model, target.deviceId, false, signal, undefined, deadlineAt, preSend);
  }
  let location: unknown;
  let locateFailure: unknown;
  let waitedAfterDisconnect = false;
  try {
    const saved = await lookupShareAvailability(shareId, sessionId);
    assertHistoryCurrent();
    const locateDeadlineAt = Math.min(deadlineAt ?? Infinity, performance.now() + SHARED_TASK_LOCATION_RETRY_BUDGET_MS);
    const locateOnce = async () => {
      assertHistoryCurrent();
      try {
        return await remoteAgentInvoker(agentDeviceId, remoteBackgroundInvoke)([{ op: 'direct-locate', sessionId }]);
      } catch (error) {
        locateFailure = error;
        const code = sharedTaskLocationCode(error);
        if (code === 'REMOTE_AGENT_INVALID' || code === 'REMOTE_AGENT_PEER_TOO_OLD' || code === 'PEER_TOO_OLD') {
          return null;
        }
        const relayFailure = locateRelayFailure(code);
        if (relayFailure) throw Object.assign(new Error(), { code: relayFailure });
        throw error;
      }
    };
    const waitForLocation = (retryOfflineWithoutRestart: boolean) => probeSharedTask(
      'owner',
      locateOnce,
      assertHistoryCurrent,
      signal,
      {
        isRestarting: () => isPeerRestarting(agentDeviceId),
        onRecovered: (wake) => onPeerRestartRecovered(agentDeviceId, wake),
        retryOfflineWithoutRestart,
        deadlineAt: retryOfflineWithoutRestart ? locateDeadlineAt : deadlineAt,
        shouldRetryError: (error) => retryOfflineWithoutRestart
          ? locateRelayFailure(sharedTaskLocationCode(error)) !== undefined
          : !isShareStateError(error),
      },
    );
    location = saved
      ? { deviceId: saved.executorDeviceId }
      : isPeerRestarting(agentDeviceId)
        ? await waitForLocation(false)
        : await locateOnce().catch((error: unknown) => {
            if (!locateRelayFailure(sharedTaskLocationCode(error))) throw error;
            waitedAfterDisconnect = true;
            return waitForLocation(true);
          });
    assertHistoryCurrent();
  } catch (error) {
    signal?.throwIfAborted();
    if (locateFailure !== undefined) {
      log.warn('Shared task location failed', { stage: 'owner', code: locateFailureLogCode(sharedTaskLocationCode(locateFailure)) });
    }
    if (isShareStateError(error)) throw error;
    if (isShareStateError(locateFailure)) throw locateFailure;
    const reason = error instanceof Error ? sharedTaskRecoveryReason(error.message) : undefined;
    if (waitedAfterDisconnect && reason) {
      const code = locateRelayFailure(sharedTaskLocationCode(locateFailure));
      throw attachStartupReplayScope(sharedTaskRecoveryError('owner', reason, code ? { code } : undefined), 'none');
    }
    if (reason) throw error;
    assertHistoryCurrent();
    const code = sharedTaskLocationCode(error);
    if (code === 'REMOTE_AGENT_INVALID' || code === 'REMOTE_AGENT_PEER_TOO_OLD' || code === 'PEER_TOO_OLD') {
      return { target: agentDeviceId, direct: false };
    }
    throw attachStartupReplayScope(sharedTaskRecoveryError('owner', sharedTaskFailureReason(error), error), 'full-bootstrap');
  }
  if (location === null) return { target: agentDeviceId, direct: false };
  const deviceId = location && typeof location === 'object' ? (location as { deviceId?: unknown }).deviceId : undefined;
  if (typeof deviceId !== 'string') throw new Error('[REMOTE_AGENT_INVALID] invalid shared task location');
  assertHistoryCurrent();
  return authorizeSharedTaskExecutor(agentDeviceId, sessionId, agentKind, model, deviceId, false, signal, undefined, deadlineAt, preSend);
}

const liveTargets = new Map<string, { target: string; authorized(): boolean }>();
const activeTargetProbes = new Map<string, number>();

export function trackActiveSharedTaskProbe(target: string): () => void {
  activeTargetProbes.set(target, (activeTargetProbes.get(target) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (activeTargetProbes.get(target) ?? 1) - 1;
    if (remaining <= 0) activeTargetProbes.delete(target);
    else activeTargetProbes.set(target, remaining);
  };
}

export function trackLiveSharedTaskTarget(sessionId: string, ownerRoute: string, target: string, authorized: () => boolean): () => void {
  const key = JSON.stringify([ownerRoute, sessionId]);
  const entry = { target, authorized };
  liveTargets.set(key, entry);
  return () => { if (liveTargets.get(key) === entry) liveTargets.delete(key); };
}

export function liveSharedTaskTarget(sessionId: string, ownerRoute: string): string | null {
  const entry = liveTargets.get(JSON.stringify([ownerRoute, sessionId]));
  return entry?.authorized() ? entry.target : null;
}

export function hasActiveSharedTaskTarget(target: string): boolean {
  if ((activeTargetProbes.get(target) ?? 0) > 0) return true;
  for (const entry of liveTargets.values()) {
    if (entry.target === target && entry.authorized()) return true;
  }
  for (const [key, entry] of retainedTasks) {
    if (!entry.current()) {
      retainedTasks.delete(key);
      continue;
    }
    if (entry.target === target) return true;
  }
  return false;
}
