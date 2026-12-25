import { addAbortListener } from 'node:events';
import {
  isScopedPeer,
  providerShareHostPeer,
  type InvokeResultPayload,
} from '@cindy/device-link';
import { parseProviderShareAgentDeviceId } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { ProviderShareGuestInvoke } from '../../../../desktop/src/main/device-link/providerShareGuestReadCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createIpcError, isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../../desktop/src/shared/providerShareInsights.js';
import type { createHostCrossRegionInvokePorts } from './providerShareCrossRegionInvokeCore.js';
import type {
  HostCrossRegionLinkClient,
  HostCrossRegionPeerInspection,
} from './providerShareCrossRegionLiveCore.js';

const MAX_HOST_DEVICE_ID_LENGTH = 256;
const DEFAULT_CROSS_REGION_INSIGHTS_TIMEOUT_MS = 15_000;

export interface CrossRegionShareInsightsSession {
  hasShare(shareId: string): boolean;
  inspectExecutorPeer(peerKey: string): HostCrossRegionPeerInspection | null;
  onStateChanged?(listener: () => void): () => void;
  onPeerClosed?(listener: (wirePeer: string | null) => void): () => void;
}

export interface CrossRegionShareInsightsInvokePorts {
  readonly session: CrossRegionShareInsightsSession;
  readonly invokePorts: Pick<
    ReturnType<typeof createHostCrossRegionInvokePorts>,
    'isCrossRegionShare' | 'crossRegionInvoke' | 'renewCrossRegionProviderShareLink'
  >;
  current(): boolean;
  assertWritable(): void;
  ownerScopeKey(): string;
  holdGeneration(): number | undefined;
  isSameRegionShare?(shareId: string): boolean;
  timeoutMs?: number;
  readonly extraChanges?: readonly ((listener: () => void) => () => void)[];
}

export interface CrossRegionShareInsightsPort {
  isCrossRegionShare(shareId: string): boolean;
  readonly invoke: ProviderShareGuestInvoke;
}

interface OpeningWaiter {
  readonly cancel: AbortSignal;
  readonly waitCheck: () => void;
  readonly readyCheck: () => void;
}

interface OpeningEntry {
  readonly waiters: Set<OpeningWaiter>;
  readonly abort: AbortController;
  readonly work: Promise<void>;
  settled: boolean;
  failedByGuard: boolean;
}

function denied(message: string): Error {
  return createIpcError('PERMISSION_DENIED', message);
}

function toError(reason: unknown, fallback: string): Error {
  if (isIpcError(reason) || reason instanceof Error) return reason;
  return denied(fallback);
}

function validHostDeviceId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_HOST_DEVICE_ID_LENGTH
    && value.trim() === value
    && !isScopedPeer(value)
  );
}

function parseCrossRegionInsightsArgs(args: unknown): [{ version: 1; includeUsage: boolean }] {
  const request = Array.isArray(args) && args.length === 1
    ? args[0] as { version?: unknown; includeUsage?: unknown } | null
    : null;
  if (
    !request
    || typeof request !== 'object'
    || Array.isArray(request)
    || Object.keys(request).length !== 2
    || request.version !== 1
    || typeof request.includeUsage !== 'boolean'
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid received share insights query');
  }
  return [{ version: 1, includeUsage: request.includeUsage }];
}

function validInsightsReply(result: InvokeResultPayload): boolean {
  if (!result || typeof result !== 'object') return false;
  if (result.ok === true) return true;
  return result.ok === false && typeof result.error?.code === 'string' && typeof result.error?.message === 'string';
}

function hasRequiredClientMethods(client: HostCrossRegionLinkClient): boolean {
  return (
    typeof client.getConnectionEpoch === 'function'
    && typeof client.getPeerLinkGeneration === 'function'
    && typeof client.isOutboundExplicitlyClosed === 'function'
    && typeof client.onStatusChange === 'function'
  );
}

function linkUsable(client: HostCrossRegionLinkClient, wirePeer: string): boolean {
  return (
    hasRequiredClientMethods(client)
    && client.getStatus() === 'online'
    && client.isLinkReady(wirePeer)
    && !client.needsLinkRecovery(wirePeer)
    && !client.isOutboundExplicitlyClosed!(wirePeer)
  );
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal, fallback: string): Promise<T> {
  if (signal.aborted) return Promise.reject(toError(signal.reason, fallback));
  const aborted = Promise.withResolvers<never>();
  const sub = addAbortListener(signal, () => {
    aborted.reject(toError(signal.reason, fallback));
  });
  void promise.catch(() => undefined);
  return Promise.race([promise, aborted.promise]).finally(() => {
    sub[Symbol.dispose]();
  });
}

export function createCrossRegionShareInsightsInvoke(
  ports: CrossRegionShareInsightsInvokePorts,
): CrossRegionShareInsightsPort {
  const opening = new Map<string, OpeningEntry>();
  const clientIds = new WeakMap<object, number>();
  let nextClientId = 0;
  const timeoutMs = typeof ports.timeoutMs === 'number' && Number.isFinite(ports.timeoutMs) && ports.timeoutMs > 0
    ? ports.timeoutMs
    : DEFAULT_CROSS_REGION_INSIGHTS_TIMEOUT_MS;

  function clientIdFor(client: HostCrossRegionLinkClient): number {
    let id = clientIds.get(client);
    if (id === undefined) {
      id = ++nextClientId;
      clientIds.set(client, id);
    }
    return id;
  }

  function isCrossRegionShare(shareId: string): boolean {
    try {
      if (typeof shareId !== 'string' || !shareId || parseProviderShareAgentDeviceId(`share:${shareId}`) !== shareId) {
        return false;
      }
      if (ports.isSameRegionShare?.(shareId)) return false;
      return ports.invokePorts.isCrossRegionShare(shareId);
    } catch {
      return false;
    }
  }

  async function awaitOpeningEntry(
    flightKey: string,
    entry: OpeningEntry,
    waiter: OpeningWaiter,
  ): Promise<'done' | 'retry'> {
    const onCancel = () => {
      entry.waiters.delete(waiter);
      if (entry.waiters.size === 0 && !entry.settled) {
        if (opening.get(flightKey) === entry) opening.delete(flightKey);
        if (!entry.abort.signal.aborted) {
          entry.abort.abort(toError(waiter.cancel.reason, 'Cross-region share insights request aborted'));
        }
      }
    };
    if (waiter.cancel.aborted) {
      onCancel();
      throw toError(waiter.cancel.reason, 'Cross-region share insights request aborted');
    }
    const sub = addAbortListener(waiter.cancel, onCancel);
    try {
      await raceWithSignal(entry.work, waiter.cancel, 'Cross-region share insights request aborted');
      return 'done';
    } catch (error) {
      if (waiter.cancel.aborted) {
        throw toError(waiter.cancel.reason, 'Cross-region share insights request aborted');
      }
      if (entry.failedByGuard) {
        waiter.waitCheck();
        return 'retry';
      }
      throw error;
    } finally {
      sub[Symbol.dispose]();
      entry.waiters.delete(waiter);
    }
  }

  async function ensureLink(
    flightKey: string,
    wirePeer: string,
    expectedHostDeviceId: string,
    isLinkStillReady: () => boolean,
    waiter: OpeningWaiter,
  ): Promise<void> {
    for (;;) {
      waiter.waitCheck();
      if (isLinkStillReady()) {
        waiter.readyCheck();
        return;
      }
      const existing = opening.get(flightKey);
      if (existing) {
        existing.waiters.add(waiter);
        const outcome = await awaitOpeningEntry(flightKey, existing, waiter);
        if (outcome === 'retry') continue;
        waiter.readyCheck();
        return;
      }
      const entryAbort = new AbortController();
      const waiters = new Set<OpeningWaiter>([waiter]);
      const entry: OpeningEntry = {
        waiters,
        abort: entryAbort,
        work: Promise.resolve(),
        settled: false,
        failedByGuard: false,
      };
      const runSharedCheck = (phase: 'wait' | 'ready'): void => {
        let lastError: Error | null = null;
        for (const candidate of [...entry.waiters]) {
          if (candidate.cancel.aborted) {
            entry.waiters.delete(candidate);
            lastError = toError(candidate.cancel.reason, 'Cross-region share insights request aborted');
            continue;
          }
          try {
            if (phase === 'wait') candidate.waitCheck();
            else candidate.readyCheck();
            return;
          } catch (error) {
            entry.waiters.delete(candidate);
            lastError = toError(error, 'Cross-region share insights authorization changed');
          }
        }
        entry.failedByGuard = true;
        const failure = lastError ?? denied('Cross-region share insights authorization changed');
        if (!entryAbort.signal.aborted) entryAbort.abort(failure);
        throw failure;
      };
      const work = ports.invokePorts.renewCrossRegionProviderShareLink(wirePeer, {
        expectedHostDeviceId,
        requireCredential: true,
        signal: entryAbort.signal,
        preWait: () => runSharedCheck('wait'),
        preSend: () => runSharedCheck('ready'),
      }).finally(() => {
        entry.settled = true;
        if (opening.get(flightKey) === entry) opening.delete(flightKey);
      });
      void work.catch(() => undefined);
      (entry as { work: Promise<void> }).work = work;
      if (!entry.settled && !entryAbort.signal.aborted) {
        opening.set(flightKey, entry);
      }
      const outcome = await awaitOpeningEntry(flightKey, entry, waiter);
      if (outcome === 'retry') continue;
      waiter.readyCheck();
      return;
    }
  }

  const invoke: ProviderShareGuestInvoke = async (peer, channel, args, callOptions): Promise<InvokeResultPayload> => {
    if (channel !== PROVIDER_SHARE_INSIGHTS_CHANNEL) {
      throwIpcError('PERMISSION_DENIED', 'Only received share insights reads are permitted');
    }
    const shareId = parseProviderShareAgentDeviceId(peer);
    if (!shareId || ports.isSameRegionShare?.(shareId) || !ports.invokePorts.isCrossRegionShare(shareId)) {
      throwIpcError('PERMISSION_DENIED', 'Approved cross-region received share is required');
    }
    const safeArgs = parseCrossRegionInsightsArgs(args);

    const callAbort = new AbortController();
    const invalidate = (reason: Error) => {
      if (!callAbort.signal.aborted) callAbort.abort(reason);
    };
    const cleanups: Array<() => void> = [];
    let activeCheck: (() => void) | null = null;
    let targetWirePeer: string | null = null;

    const triggerRecheck = () => {
      if (callAbort.signal.aborted || !activeCheck) return;
      try {
        activeCheck();
      } catch (error) {
        invalidate(toError(error, 'Cross-region share insights authorization changed'));
      }
    };

    try {
      if (ports.session.onStateChanged) cleanups.push(ports.session.onStateChanged(triggerRecheck));
      if (ports.session.onPeerClosed) {
        cleanups.push(ports.session.onPeerClosed(closedPeer => {
          if (targetWirePeer && (closedPeer === null || closedPeer === targetWirePeer)) {
            invalidate(denied('Cross-region share peer closed'));
          }
        }));
      }
      if (ports.extraChanges) {
        for (const subscribe of ports.extraChanges) {
          cleanups.push(subscribe(triggerRecheck));
        }
      }
      const timer = setTimeout(() => {
        invalidate(createIpcError('CONNECTION_TIMEOUT', 'Cross-region share insights read timed out'));
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      cleanups.push(() => clearTimeout(timer));

      if (!ports.current()) throwIpcError('PRECONDITION_FAILED', 'Cross-region share link is unavailable');
      ports.assertWritable();
      callOptions?.preSend?.();

      const inspected = ports.session.inspectExecutorPeer(providerShareHostPeer(shareId, 'probe'));
      if (!inspected || !validHostDeviceId(inspected.hostDeviceId) || !hasRequiredClientMethods(inspected.client)) {
        throwIpcError('PERMISSION_DENIED', 'Approved cross-region received share is unavailable');
      }
      const initialHostDeviceId = inspected.hostDeviceId;
      const initialClient = inspected.client;
      const initialPermissionEpoch = inspected.permissionEpoch;
      const initialCredentialGeneration = inspected.credentialGeneration;
      const initialOwner = ports.ownerScopeKey();
      const initialHold = ports.holdGeneration();
      const wirePeer = providerShareHostPeer(shareId, initialHostDeviceId);
      targetWirePeer = wirePeer;

      const assertPinned = (requireUsableCredential: boolean): void => {
        if (callAbort.signal.aborted) {
          throw toError(callAbort.signal.reason, 'Cross-region share insights request aborted');
        }
        try {
          if (!ports.current()) throw createIpcError('PRECONDITION_FAILED', 'Cross-region share link is unavailable');
          ports.assertWritable();
          if (
            ports.ownerScopeKey() !== initialOwner
            || ports.holdGeneration() !== initialHold
            || ports.isSameRegionShare?.(shareId)
            || !ports.invokePorts.isCrossRegionShare(shareId)
          ) {
            throw denied('Cross-region share insights scope changed');
          }
          const latest = ports.session.inspectExecutorPeer(wirePeer);
          if (
            !latest
            || latest.client !== initialClient
            || latest.hostDeviceId !== initialHostDeviceId
            || latest.permissionEpoch !== initialPermissionEpoch
            || latest.credentialGeneration !== initialCredentialGeneration
            || (requireUsableCredential && !latest.credentialUsable)
          ) {
            throw denied('Cross-region share insights authorization changed');
          }
          callOptions?.preSend?.();
        } catch (error) {
          const failure = toError(error, 'Cross-region share insights authorization changed');
          invalidate(failure);
          throw failure;
        }
      };

      const waitCheck = () => assertPinned(false);
      const readyCheck = () => assertPinned(true);
      activeCheck = waitCheck;
      waitCheck();

      const flightKey = JSON.stringify([
        wirePeer,
        clientIdFor(initialClient),
        initialCredentialGeneration,
        initialPermissionEpoch,
        initialOwner,
        initialHold ?? null,
      ]);

      await ensureLink(
        flightKey,
        wirePeer,
        initialHostDeviceId,
        () => {
          const latest = ports.session.inspectExecutorPeer(wirePeer);
          return Boolean(
            latest
            && latest.client === initialClient
            && latest.hostDeviceId === initialHostDeviceId
            && latest.permissionEpoch === initialPermissionEpoch
            && latest.credentialGeneration === initialCredentialGeneration
            && latest.credentialUsable
            && linkUsable(initialClient, wirePeer),
          );
        },
        { cancel: callAbort.signal, waitCheck, readyCheck },
      );

      readyCheck();
      if (!linkUsable(initialClient, wirePeer)) {
        throw denied('Cross-region share insights link is unavailable');
      }
      const pinnedConnectionEpoch = initialClient.getConnectionEpoch!();
      const pinnedPeerLinkGeneration = initialClient.getPeerLinkGeneration!(wirePeer);

      const requireLink = (): void => {
        readyCheck();
        if (
          !linkUsable(initialClient, wirePeer)
          || initialClient.getConnectionEpoch!() !== pinnedConnectionEpoch
          || initialClient.getPeerLinkGeneration!(wirePeer) !== pinnedPeerLinkGeneration
        ) {
          const failure = denied('Cross-region share insights connection changed');
          invalidate(failure);
          throw failure;
        }
      };

      activeCheck = requireLink;
      cleanups.push(initialClient.onStatusChange!(status => {
        if (status !== 'online') invalidate(denied('Cross-region share connection lost'));
      }));
      requireLink();

      const result = await raceWithSignal(
        ports.invokePorts.crossRegionInvoke(
          wirePeer,
          PROVIDER_SHARE_INSIGHTS_CHANNEL,
          safeArgs,
          timeoutMs,
          {
            preSend: requireLink,
            beforeDispatch: requireLink,
            cancelBeforeWrite: callAbort.signal,
            cancelWait: callAbort.signal,
            liveProviderMetadata: true,
            expectedHostDeviceId: initialHostDeviceId,
            requireCredential: true,
          },
        ),
        callAbort.signal,
        'Cross-region share insights request aborted',
      );
      requireLink();
      if (!validInsightsReply(result)) {
        throwIpcError('INTERNAL', 'Unexpected cross-region share insights reply');
      }
      return result;
    } finally {
      activeCheck = null;
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { }
      }
    }
  };

  return { isCrossRegionShare, invoke };
}

export interface RoutedShareInsightsInvokePorts {
  readonly crossRegion?: () => CrossRegionShareInsightsPort | null;
  readonly sameRegion: () => ProviderShareGuestInvoke | null;
  readonly isCrossRegionShare?: (shareId: string) => boolean;
  readonly isSameRegionShare?: (shareId: string) => boolean;
  readonly assertWritable?: () => void;
}

export function createRoutedShareInsightsInvoke(
  ports: RoutedShareInsightsInvokePorts,
): ProviderShareGuestInvoke {
  return async (peer, channel, args, options): Promise<InvokeResultPayload> => {
    if (channel !== PROVIDER_SHARE_INSIGHTS_CHANNEL) {
      throwIpcError('PERMISSION_DENIED', 'Only received share insights reads are permitted');
    }
    const shareId = parseProviderShareAgentDeviceId(peer);
    if (!shareId) {
      throwIpcError('PERMISSION_DENIED', 'Approved received share is required');
    }
    ports.assertWritable?.();
    const cross = ports.crossRegion?.() ?? null;
    const isCross = ports.isCrossRegionShare?.(shareId) ?? cross?.isCrossRegionShare(shareId) ?? false;
    const isSame = ports.isSameRegionShare ? ports.isSameRegionShare(shareId) : !isCross;
    if (isCross && isSame) {
      throwIpcError('PERMISSION_DENIED', 'Ambiguous provider share region');
    }
    if (isCross) {
      if (!cross) {
        throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Cross-region share connection is not ready');
      }
      return cross.invoke(peer, channel, args, options);
    }
    if (!isSame) {
      throwIpcError('PERMISSION_DENIED', 'Approved received share is unavailable');
    }
    const same = ports.sameRegion();
    if (!same) {
      throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share connection is not ready');
    }
    return same(peer, channel, args, options);
  };
}
