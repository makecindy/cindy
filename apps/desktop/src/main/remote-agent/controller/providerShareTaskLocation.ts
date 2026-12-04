import { allocateShareAvailability, lookupShareAvailability, reportShareAvailabilityStatus } from '../../device-link/providerShareAvailability.js';
import { parseProviderSharePeer, providerShareHostPeer, type RemoteAgentKind } from '@cindy/device-link';

import { getRemoteLinkCloseEpoch, isPeerRestarting, notePeerRestartAuthorized, onPeerRestartRecovered, openRemoteLink, remoteBackgroundInvoke, wasPeerRecentlyRestarted } from '../../device-link/index.js';
import { isCrossRegionProviderShareTarget, renewCrossRegionProviderShareLink } from '../../device-link/providerShareCrossRegion.js';
import { parseProviderShareAgentDeviceId } from '../../device-link/providerShareGuest.js';
import { RemoteAgentRunClient, remoteAgentInvoker } from './runClient.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { getClientEndpoint } from '../../clientEndpointsService.js';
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

type SharedTaskAuthorization = { availability?: boolean; standby?: boolean; directStatusBatch?: boolean; target: string; direct: boolean; reused?: boolean; generation?: string; leaseDeadline?: number; wallDeadline?: number; authorizedUntil?: number; renewAt?: number };
const GRANT_ID = /^[0-9a-f-]{36}$/;
type RetainedTask = SharedTaskAuthorization & { agentKind: RemoteAgentKind; model: string; current(): boolean };
const retainedTasks = new Map<string, RetainedTask>();
const taskKey = (ownerRoute: string, sessionId: string) => JSON.stringify([ownerRoute, sessionId]);
/** The owner paused or removed the share, or this computer's encrypted-only switch blocks an older one:
 * that reason already has precise copy and a model-switch action. Wrapping it as an unknown machine-recovery failure would hide why the task cannot run. */
const isShareStateError = (error: unknown) => error instanceof Error && /^\[REMOTE_AGENT_SHARE_(?:PAUSED|REMOVED|LEGACY_DISABLED)\]/.test(error.message);

/**
 * True only when the underlying transport explicitly proved the request never
 * entered flight (never written to the socket). Any other error (e.g. timeout,
 * link-close, or opaque failure) is uncertain delivery for non-idempotent writes.
 */
function transportProvedNotInFlight(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    if ((current as { inFlight?: unknown }).inFlight === false) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Capture the caller's full ownership tuple `(owner/account, endpoint, shareAccessEpoch,
 * memberId, target/closeEpoch, signal)` at entry so every `await`, RPC, and response
 * immediately aborts on boundary transitions — even when callers pass no AbortSignal.
 */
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
  // Unconditionally capture `accessEpoch` at entry even if the share list is
  // transiently unavailable, so any subsequent pause/removal/memberId change
  // still trips the fence. Check retained shares (not `findReceivedShare`) so
  // transient list refresh outages or O restarting are never misclassified as
  // permanent `'denied'`.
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

/** Process-local affinity + an existing task grant. Restart, expiry or explicit link close cannot create a grant. */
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

/** Capture the exact existing grant, without renewing it or keeping a live handle open. */
export function captureSharedTaskAuthorizationCheck(ownerRoute: string, sessionId: string,
  agentKind: RemoteAgentKind, model: string, target: string): (() => boolean) | null {
  const retained = retainedTasks.get(taskKey(ownerRoute, sessionId));
  return retained?.agentKind === agentKind && retained.model === model && retained.target === target
    && retained.current() ? retained.current : null;
}

/** O reports remaining time, so G never compares clocks on different computers. Missing means legacy O. */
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

/** Release only this task's allocation generation; a source/sibling lease is never selected. */
export async function releaseSharedTaskAuthorization(ownerRoute: string, sessionId: string, generation?: string): Promise<void> {
  const retained = retainedTasks.get(taskKey(ownerRoute, sessionId));
  if (retained?.generation === generation) forgetSharedTaskAuthorization(ownerRoute, sessionId);
  if (generation && retained?.availability) {
    const shareId = parseProviderShareAgentDeviceId(ownerRoute);
    if (shareId) await reportShareAvailabilityStatus(shareId, sessionId, generation, false);
    return;
  }
  if (generation) await remoteAgentInvoker(ownerRoute, remoteBackgroundInvoke)([{
    op: 'direct-release', sessionId, generation,
  }]);
}

/** Pinned allocation: neither a null response nor another executor can accept existing native history. */
export async function authorizeSharedTaskExecutor(
  ownerRoute: string, sessionId: string, agentKind: RemoteAgentKind, model: string,
  deviceId: string, releaseOnFailure = false, signal?: AbortSignal,
  retainedHistory?: SharedTaskAuthorization,
  deadlineAt?: number,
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
  // `op: 'allocate'` is a non-idempotent write on O that mints a new server generation.
  // Never replay `allocate` on uncertain delivery (INVOKE_TIMEOUT / LINK_CLOSED). When O
  // is known to be restarting, wait read-only via idempotent `caps` until O recovers,
  // then send a single `allocate`.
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
  const requestAllocate = () => (saved ? allocateShareAvailability(shareId, sessionId, agentKind, model)
    : remoteAgentInvoker(ownerRoute, remoteBackgroundInvoke)([{
      op: 'allocate', sessionId, agentKind, model, preferredExecutorDeviceId: deviceId,
      ...(hasLinkedProviderShareGuest(shareId) ? { linkedShareExecutor: true as const } : {}),
    }]));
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
      // A legacy O returns null without a reason. Never invent an offline verdict.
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
    // A restarted M can lose its transport while G still considers the peer
    // ready. Reconfirm only this pinned peer after its fresh grant, before native IDs
    // or task contents are sent. Preserve the share's existing regional relay.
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
      // A failed probe is not a renewal. Even a successful O/M replacement
      // remains bounded by this history's original wall/monotonic window.
      for (const key of ['leaseDeadline', 'wallDeadline', 'authorizedUntil', 'renewAt'] as const) {
        const previous = retainedWindow[key];
        if (previous !== undefined) grant[key] = Math.min(grant[key] ?? previous, previous);
      }
      grant.reused = true;
    }
    rememberSharedTaskAuthorization(ownerRoute, sessionId, agentKind, model, grant);
    return grant;
  } catch (error) {
    // Terminal cancellation owns only this attempt's returned generation, including
    // a late allocation/caps failure. Never wait for the expired route to release it.
    if (signal?.aborted) {
      void releaseSharedTaskAuthorization(ownerRoute, sessionId, generation).catch(() => undefined);
      signal.throwIfAborted();
    }
    // Only a newly authorized child opts into other failure cleanup; source history can still be live.
    if (releaseOnFailure) await releaseSharedTaskAuthorization(ownerRoute, sessionId, generation).catch(() => undefined);
    // Allocation already succeeded (a server generation was minted): never replay full bootstrap.
    if (error instanceof Error) attachStartupReplayScope(error, 'none');
    throw error;
  }
}

/** Durable location is not authorization. Reuse only this process's unexpired original grant, with M's live check. */
export async function authorizeSharedTaskHistory(
  agentDeviceId: string, sessionId: string, agentKind: RemoteAgentKind, model: string, signal?: AbortSignal,
  knownPlacement?: AgentNetStandbyPlacement | null,
  deadlineAt?: number,
): Promise<SharedTaskAuthorization> {
  signal?.throwIfAborted();
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (!shareId) return { target: agentDeviceId, direct: false };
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
      // After an M restart the scoped handshake can fail before caps/open
      // can report a missing task grant (either via timeout/breaker or fast
      // LINK_NOT_OPEN when M closes the unleased link-open with 'user'). Ask O
      // for a real replacement, pinned to the same M, then require M's fresh
      // handshake and caps. Local close bumps openLinkCloseEpochs so
      // retained.current() rejects it; explicit denials and offline propagate.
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
      return authorizeSharedTaskExecutor(agentDeviceId, sessionId, agentKind, model, peer.deviceId, false, signal, retained, deadlineAt);
    }
  }
  const placement = knownPlacement === undefined ? await readAgentNetStandbyPlacement(shareId, sessionId) : knownPlacement;
  assertHistoryCurrent();
  if (placement) {
    const share = findReceivedShare(shareId), target = parseProviderSharePeer(placement.target);
    if (share?.status !== 'active' || share.memberId !== placement.memberId || share.hostDeviceId !== placement.ownerDeviceId
      || target?.role !== 'host' || target.shareId !== shareId) throw sharedTaskRecoveryError('authorization', 'denied');
    return authorizeSharedTaskExecutor(agentDeviceId, sessionId, agentKind, model, target.deviceId, false, signal, undefined, deadlineAt);
  }
  let location: unknown;
  try {
    const saved = await lookupShareAvailability(shareId, sessionId);
    assertHistoryCurrent();
    const locateOnce = () => {
      assertHistoryCurrent();
      return remoteAgentInvoker(agentDeviceId, remoteBackgroundInvoke)([{ op: 'direct-locate', sessionId }]);
    };
    location = saved
      ? { deviceId: saved.executorDeviceId }
      : isPeerRestarting(agentDeviceId)
        ? await probeSharedTask(
            'owner',
            async () => {
              try {
                return await locateOnce();
              } catch (err) {
                const transportCode = (err as { code?: unknown })?.code;
                const code = transportCode === undefined || transportCode === 'IPC_ERROR'
                  ? (err instanceof Error ? /^\[([A-Z_]+)\]/.exec(err.message)?.[1] : undefined)
                  : transportCode;
                if (code === 'REMOTE_AGENT_INVALID' || code === 'REMOTE_AGENT_PEER_TOO_OLD' || code === 'PEER_TOO_OLD') {
                  return null;
                }
                throw err;
              }
            },
            assertHistoryCurrent,
            signal,
            {
              isRestarting: () => isPeerRestarting(agentDeviceId),
              onRecovered: (wake) => onPeerRestartRecovered(agentDeviceId, wake),
              ...(deadlineAt !== undefined ? { deadlineAt } : {}),
              shouldRetryError: (err) => !isShareStateError(err),
            },
          )
        : await locateOnce();
    assertHistoryCurrent();
  } catch (error) {
    // An aborted lookup is never the legacy-server fallback, whatever its late error.
    signal?.throwIfAborted();
    if (isShareStateError(error)) throw error;
    if (error instanceof Error && sharedTaskRecoveryReason(error.message)) throw error;
    assertHistoryCurrent();
    const transportCode = (error as { code?: unknown })?.code;
    // Desktop dispatch wraps explicit domain codes in IPC_ERROR. A transport
    // timeout/denial must still outrank any message text and must never fall back.
    const code = transportCode === undefined || transportCode === 'IPC_ERROR'
      ? (error instanceof Error ? /^\[([A-Z_]+)\]/.exec(error.message)?.[1] : undefined)
      : transportCode;
    if (code === 'REMOTE_AGENT_INVALID' || code === 'REMOTE_AGENT_PEER_TOO_OLD' || code === 'PEER_TOO_OLD') {
      return { target: agentDeviceId, direct: false };
    }
    throw attachStartupReplayScope(sharedTaskRecoveryError('owner', sharedTaskFailureReason(error), error), 'full-bootstrap');
  }
  if (location === null) return { target: agentDeviceId, direct: false };
  const deviceId = location && typeof location === 'object' ? (location as { deviceId?: unknown }).deviceId : undefined;
  if (typeof deviceId !== 'string') throw new Error('[REMOTE_AGENT_INVALID] invalid shared task location');
  assertHistoryCurrent();
  return authorizeSharedTaskExecutor(agentDeviceId, sessionId, agentKind, model, deviceId, false, signal, undefined, deadlineAt);
}

const liveTargets = new Map<string, { target: string; authorized(): boolean }>();
const activeTargetProbes = new Map<string, number>();

/** Track an in-flight direct executor open/caps probe while an O-issued lease is being confirmed. */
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

/** A live handle owns this entry; late close cannot clear a replacement handle. */
export function trackLiveSharedTaskTarget(sessionId: string, ownerRoute: string, target: string, authorized: () => boolean): () => void {
  const key = JSON.stringify([ownerRoute, sessionId]);
  const entry = { target, authorized };
  liveTargets.set(key, entry);
  return () => { if (liveTargets.get(key) === entry) liveTargets.delete(key); };
}

/** Only an open, unexpired handle can reuse its current lease for live artifact delivery. */
export function liveSharedTaskTarget(sessionId: string, ownerRoute: string): string | null {
  const entry = liveTargets.get(JSON.stringify([ownerRoute, sessionId]));
  return entry?.authorized() ? entry.target : null;
}

/** Whether any live direct task, unexpired retained authorization, or in-flight recovery probe targets this executor. */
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
