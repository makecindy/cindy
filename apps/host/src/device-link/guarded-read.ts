import { addAbortListener } from 'node:events';

import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface GuardedDeviceRead {
  readonly peer: string;
  readonly channel: string;
  readonly args: unknown[];
  readonly flightKey: string;
  readonly revocationStamp: string;
  readonly signal: AbortSignal;
  readonly shareHostLookup?: (shareId: string) => string | null;
  assertCurrent(): void;
}

export function sameAccountReadFlightKey(peer: string, holdGeneration: unknown, deviceAccessGeneration: number, linkCloseEpoch: number | undefined): string {
  return JSON.stringify([peer, holdGeneration, deviceAccessGeneration, linkCloseEpoch ?? 0]);
}

export function guardedReadFlightPartition(scope: { owner: unknown; holdGeneration: unknown; closeEpoch: number }, read: Pick<GuardedDeviceRead, 'revocationStamp' | 'flightKey'>): string {
  return JSON.stringify([scope.owner, scope.holdGeneration, scope.closeEpoch, read.revocationStamp, read.flightKey]);
}

export function createGuardedReadFlights(
  open: (peer: string, preSend: () => void, shareHostLookup?: (shareId: string) => string | null) => Promise<void>,
) {
  const flights = new Map<string, { waiters: Set<() => void>; work: Promise<void> }>();
  return {
    async join(
      peer: string,
      partition: string,
      signal: AbortSignal,
      check: () => void,
      shareHostLookup?: (shareId: string) => string | null,
    ): Promise<void> {
      let flight = flights.get(partition);
      if (!flight) {
        const waiters = new Set<() => void>();
        const preSend = () => {
          for (const waiter of waiters) {
            try { waiter(); return; } catch { }
          }
          throwIpcError('PERMISSION_DENIED', 'No current request is waiting for the execution computer');
        };
        const work = Promise.resolve().then(() => open(peer, preSend, shareHostLookup))
          .finally(() => flights.delete(partition));
        flight = { waiters, work };
        flights.set(partition, flight);
      }
      flight.waiters.add(check);
      const cancelled = Promise.withResolvers<never>();
      const subscription = addAbortListener(signal, () => cancelled.reject(signal.reason));
      try {
        await Promise.race([flight.work, cancelled.promise]);
      } finally {
        subscription[Symbol.dispose]();
        flight.waiters.delete(check);
      }
    },
    partitions: () => [...flights.keys()],
    works: () => [...flights.values()].map(flight => flight.work),
  };
}

export interface AcceptedLinkIdentity {
  readonly connection: object;
  readonly connectionEpoch: number;
  readonly linkGeneration: number;
  readonly capabilities: readonly string[];
}

export function createAcceptedLinks(identity: (peer: string) => Omit<AcceptedLinkIdentity, 'capabilities'>) {
  const accepted = new Map<string, AcceptedLinkIdentity>();
  return {
    record(peer: string, capabilities: unknown): void {
      const declared = Array.isArray(capabilities) ? capabilities.filter((value): value is string => typeof value === 'string') : [];
      accepted.set(peer, { ...identity(peer), capabilities: declared });
    },
    has: (peer: string) => accepted.has(peer),
    forget: (peer: string) => accepted.delete(peer),
    declares(peer: string, capability: string): boolean {
      const entry = accepted.get(peer);
      if (!entry) return false;
      const now = identity(peer);
      return entry.connection === now.connection && entry.connectionEpoch === now.connectionEpoch
        && entry.linkGeneration === now.linkGeneration && entry.capabilities.includes(capability);
    },
  };
}
