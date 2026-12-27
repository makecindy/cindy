import { addAbortListener } from 'node:events';
import { parseProviderSharePeer, providerShareHostPeer } from '@cindy/device-link';
import type { RemoteControlAccessScope } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { ShareRevocationCapture } from './receivedCatalogTransportCore.js';

const MAX_FLIGHT_RETRIES = 4;

export interface SharePeerOpenConnectionIdentity {
  readonly connection: object;
  readonly connectionEpoch: number;
  readonly peerLinkGeneration: number;
  readonly closeEpoch: number;
}

export interface SharePeerOpenFlightPorts {
  current(): boolean;
  canRegister(): boolean;
  ownerScopeKey(): string;
  ownerLifetime(): number;
  readRegionScope(): string;
  profileHoldGeneration(): number | undefined;
  isLinkReady(wirePeer: string): boolean;
  needsLinkRecovery(wirePeer: string): boolean;
  isOutboundExplicitlyClosed(wirePeer: string): boolean;
  connectionIdentity(wirePeer: string): SharePeerOpenConnectionIdentity;
  readCloseEpoch(wirePeer: string): number;
  captureShareRevocation(shareId: string, hostDeviceId: string, wirePeer: string): ShareRevocationCapture;
  openLink(wirePeer: string, preSend: () => void): Promise<void>;
  onAccessChanged(listener: (scope: RemoteControlAccessScope) => void): () => void;
  onSharePeerClosed(listener: (wirePeer: string) => void): () => void;
  onLinkLost(listener: (wirePeer: string | null) => void): () => void;
}

export interface SharePeerOpenRequest {
  readonly peer: string;
  readonly shareId: string;
  readonly shareHostDeviceId: string;
  readonly signal?: AbortSignal;
  check(): void;
  resolveShareHost(shareId: string): string | null;
}

export interface SharePeerOpenFlights {
  open(request: SharePeerOpenRequest): Promise<void>;
  isLinkAccepted(wirePeer: string): boolean;
  works(): Promise<void>[];
  dispose(): void;
}

interface FlightWaiter {
  readonly shareId: string;
  readonly shareHostDeviceId: string;
  readonly signal?: AbortSignal;
  check(): void;
  resolveShareHost(shareId: string): string | null;
}

interface ActiveFlight {
  readonly peer: string;
  readonly shareId: string;
  readonly shareHostDeviceId: string;
  readonly peerDeviceId: string | null;
  readonly ownerPeer: string;
  readonly scopeKey: string;
  readonly waiters: Set<FlightWaiter>;
  work: Promise<void>;
  invalidated: boolean;
  failedByGuard: boolean;
}

function denied(message: string): Error {
  return createIpcError('PERMISSION_DENIED', message);
}

function toError(reason: unknown, fallback: string): Error {
  if (isIpcError(reason) || reason instanceof Error) return reason;
  return denied(fallback);
}

function sameIdentity(a: SharePeerOpenConnectionIdentity, b: SharePeerOpenConnectionIdentity): boolean {
  return a.connection === b.connection
    && a.connectionEpoch === b.connectionEpoch
    && a.peerLinkGeneration === b.peerLinkGeneration
    && a.closeEpoch === b.closeEpoch;
}

export function createSharePeerOpenFlights(ports: SharePeerOpenFlightPorts): SharePeerOpenFlights {
  const connectionIds = new WeakMap<object, number>();
  let nextConnectionId = 0;
  const active = new Map<string, ActiveFlight>();
  const wireTail = new Map<string, Promise<void>>();
  const acceptedIdentities = new Map<string, SharePeerOpenConnectionIdentity>();
  let disposed = false;

  const connectionIdOf = (connection: object): number => {
    let id = connectionIds.get(connection);
    if (id === undefined) {
      id = ++nextConnectionId;
      connectionIds.set(connection, id);
    }
    return id;
  };

  const isLinkAccepted = (wirePeer: string): boolean => {
    if (disposed || !ports.current() || !ports.canRegister()) return false;
    const recorded = acceptedIdentities.get(wirePeer);
    if (!recorded) return false;
    return sameIdentity(recorded, ports.connectionIdentity(wirePeer));
  };

  const isReadyNow = (wirePeer: string): boolean =>
    !disposed
    && ports.isLinkReady(wirePeer)
    && !ports.needsLinkRecovery(wirePeer)
    && !ports.isOutboundExplicitlyClosed(wirePeer)
    && isLinkAccepted(wirePeer);

  const readScopeKey = (peer: string, shareId: string, shareHostDeviceId: string): string => {
    if (disposed || !ports.current() || !ports.canRegister()) {
      throw denied('Shared provider link scope is unavailable');
    }
    const ownerPeer = providerShareHostPeer(shareId, shareHostDeviceId);
    const identity = ports.connectionIdentity(peer);
    const ownerCloseEpoch = ownerPeer === peer ? identity.closeEpoch : ports.readCloseEpoch(ownerPeer);
    const revocation = ports.captureShareRevocation(shareId, shareHostDeviceId, ownerPeer);
    return JSON.stringify([
      ports.ownerScopeKey(),
      ports.ownerLifetime(),
      ports.readRegionScope(),
      ports.profileHoldGeneration() ?? null,
      connectionIdOf(identity.connection),
      identity.connectionEpoch,
      identity.closeEpoch,
      ownerCloseEpoch,
      revocation.stamp,
      shareHostDeviceId,
    ]);
  };

  const verifyWaiter = (waiter: FlightWaiter): void => {
    if (disposed) throw denied('Host device link stopped');
    if (waiter.signal?.aborted) {
      throw toError(waiter.signal.reason, 'Shared provider link open was aborted');
    }
    waiter.check();
    if (waiter.resolveShareHost(waiter.shareId) !== waiter.shareHostDeviceId) {
      throw denied('Approved provider share required');
    }
  };

  const invalidateFlight = (flight: ActiveFlight): void => {
    flight.invalidated = true;
    if (active.get(flight.peer) === flight) active.delete(flight.peer);
    acceptedIdentities.delete(flight.peer);
  };

  const unsubscribes: Array<() => void> = [];
  const cleanupSubscriptions = () => {
    for (const off of unsubscribes.splice(0)) {
      try { off(); } catch { }
    }
  };

  try {
    unsubscribes.push(ports.onAccessChanged(scope => {
      if (scope === 'all') {
        for (const flight of [...active.values()]) invalidateFlight(flight);
        acceptedIdentities.clear();
        return;
      }
      for (const flight of [...active.values()]) {
        if (
          scope.deviceId === flight.shareHostDeviceId
          || scope.deviceId === `share:${flight.shareId}`
          || scope.deviceId === flight.peerDeviceId
          || scope.deviceId === flight.peer
          || scope.deviceId === flight.ownerPeer
        ) {
          invalidateFlight(flight);
        }
      }
      for (const peer of [...acceptedIdentities.keys()]) {
        const parsed = parseProviderSharePeer(peer);
        if (
          peer === scope.deviceId
          || parsed?.deviceId === scope.deviceId
          || (parsed?.role === 'host' && `share:${parsed.shareId}` === scope.deviceId)
        ) {
          acceptedIdentities.delete(peer);
        }
      }
    }));

    unsubscribes.push(ports.onSharePeerClosed(closedPeer => {
      acceptedIdentities.delete(closedPeer);
      for (const flight of [...active.values()]) {
        if (flight.peer === closedPeer || flight.ownerPeer === closedPeer) {
          invalidateFlight(flight);
        }
      }
    }));

    unsubscribes.push(ports.onLinkLost(lostPeer => {
      if (lostPeer === null) {
        for (const flight of [...active.values()]) invalidateFlight(flight);
        acceptedIdentities.clear();
        return;
      }
      acceptedIdentities.delete(lostPeer);
      const flight = active.get(lostPeer);
      if (flight) invalidateFlight(flight);
    }));
  } catch (error) {
    cleanupSubscriptions();
    throw error;
  }

  async function awaitFlight(flight: ActiveFlight, waiter: FlightWaiter): Promise<void> {
    flight.waiters.add(waiter);
    const signal = waiter.signal;
    if (!signal) {
      try {
        await flight.work;
      } finally {
        flight.waiters.delete(waiter);
      }
      return;
    }
    const aborted = Promise.withResolvers<never>();
    void aborted.promise.catch(() => undefined);
    const onCancel = () => {
      flight.waiters.delete(waiter);
      aborted.reject(toError(signal.reason, 'Shared provider link open was aborted'));
    };
    const watch = addAbortListener(signal, onCancel);
    if (signal.aborted) onCancel();
    try {
      await Promise.race([flight.work, aborted.promise]);
    } finally {
      watch[Symbol.dispose]();
      flight.waiters.delete(waiter);
    }
  }

  function startFlight(peer: string, shareId: string, shareHostDeviceId: string, scopeKey: string, initialWaiter: FlightWaiter): ActiveFlight {
    const parsed = parseProviderSharePeer(peer);
    const ownerPeer = providerShareHostPeer(shareId, shareHostDeviceId);
    const priorWire = wireTail.get(peer);
    const flight: ActiveFlight = {
      peer,
      shareId,
      shareHostDeviceId,
      peerDeviceId: parsed?.deviceId ?? null,
      ownerPeer,
      scopeKey,
      waiters: new Set([initialWaiter]),
      work: Promise.resolve(),
      invalidated: false,
      failedByGuard: false,
    };

    const sharedPreSend = (): void => {
      if (disposed || flight.invalidated) {
        flight.failedByGuard = true;
        if (active.get(peer) === flight) active.delete(peer);
        throw denied('Shared provider link open scope changed');
      }
      let currentScope: string;
      try {
        currentScope = readScopeKey(peer, shareId, shareHostDeviceId);
      } catch (error) {
        flight.failedByGuard = true;
        if (active.get(peer) === flight) active.delete(peer);
        throw error;
      }
      if (currentScope !== flight.scopeKey) {
        flight.invalidated = true;
        flight.failedByGuard = true;
        if (active.get(peer) === flight) active.delete(peer);
        throw denied('Shared provider link open scope changed');
      }
      let lastError: unknown = null;
      for (const candidate of [...flight.waiters]) {
        try {
          verifyWaiter(candidate);
          return;
        } catch (error) {
          flight.waiters.delete(candidate);
          lastError = error;
        }
      }
      flight.failedByGuard = true;
      if (active.get(peer) === flight) active.delete(peer);
      throw toError(lastError, 'Shared provider link open was cancelled');
    };

    const run = Promise.resolve().then(async () => {
      if (priorWire) {
        await priorWire;
      }
      sharedPreSend();
      if (isReadyNow(peer)) return;
      acceptedIdentities.delete(peer);
      await ports.openLink(peer, sharedPreSend);
      sharedPreSend();
      acceptedIdentities.set(peer, ports.connectionIdentity(peer));
    });

    const settledWire = run.then(
      () => undefined,
      () => undefined,
    );
    wireTail.set(peer, settledWire);
    void settledWire.finally(() => {
      if (wireTail.get(peer) === settledWire) wireTail.delete(peer);
    });

    const work = run.finally(() => {
      if (active.get(peer) === flight) active.delete(peer);
    });
    void work.catch(() => undefined);
    flight.work = work;
    active.set(peer, flight);
    return flight;
  }

  async function open(request: SharePeerOpenRequest): Promise<void> {
    const waiter: FlightWaiter = {
      shareId: request.shareId,
      shareHostDeviceId: request.shareHostDeviceId,
      signal: request.signal,
      check: request.check,
      resolveShareHost: request.resolveShareHost,
    };

    for (let attempt = 0; attempt < MAX_FLIGHT_RETRIES; attempt++) {
      verifyWaiter(waiter);
      const scopeKey = readScopeKey(request.peer, request.shareId, request.shareHostDeviceId);
      const existing = active.get(request.peer);
      if (existing && !existing.invalidated && !existing.failedByGuard && existing.scopeKey === scopeKey) {
        try {
          await awaitFlight(existing, waiter);
        } catch (error) {
          verifyWaiter(waiter);
          if ((existing.failedByGuard || existing.invalidated) && active.get(request.peer) !== existing) continue;
          throw error;
        }
        verifyWaiter(waiter);
        if (isReadyNow(request.peer)) return;
        continue;
      }
      if (existing && existing.scopeKey !== scopeKey) {
        invalidateFlight(existing);
      }
      if (!wireTail.has(request.peer) && isReadyNow(request.peer)) {
        return;
      }
      const flight = startFlight(request.peer, request.shareId, request.shareHostDeviceId, scopeKey, waiter);
      try {
        await awaitFlight(flight, waiter);
      } catch (error) {
        verifyWaiter(waiter);
        if ((flight.failedByGuard || flight.invalidated) && active.get(request.peer) !== flight) continue;
        throw error;
      }
      verifyWaiter(waiter);
      if (isReadyNow(request.peer)) return;
    }

    verifyWaiter(waiter);
    if (!isReadyNow(request.peer)) {
      throw denied('Shared provider peer link is not open');
    }
  }

  return {
    open,
    isLinkAccepted,
    works: () => [...new Set([...[...active.values()].map(flight => flight.work), ...wireTail.values()])],
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const flight of [...active.values()]) {
        flight.invalidated = true;
      }
      active.clear();
      acceptedIdentities.clear();
      cleanupSubscriptions();
    },
  };
}
