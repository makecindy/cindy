import type { AgentEvent, Maker, Session, PiManagedPackageRuntimeConvergence } from '@cindy/maker-core';

import type { PiPackagesChangeOrigin } from './pi-package-store.js';

export interface PiPackageRuntimeInvalidationResult {
  requestedSessionIds: string[];
  failedSessionIds: string[];
  deferredSessionIds?: string[];
}

type InvalidationMaker = Pick<
  Maker,
  | 'advanceLocalPiPackageRuntimeGeneration'
  | 'listActiveSessions'
  | 'getSessionMeta'
  | 'closeSessionIfCurrent'
>;

export async function invalidateLocalPiPackageRuntimesForObservedChange(
  maker: InvalidationMaker,
  origin: PiPackagesChangeOrigin,
): Promise<PiPackageRuntimeInvalidationResult | null> {
  if (origin !== 'external-runtime') return null;
  return invalidateLocalPiPackageRuntimes(maker, {
    afterCurrentTurn: true,
    failureEvent: () => ({
      type: 'text',
      source: 'pi',
      data: { isFinal: true, text: 'restart-cindy-to-refresh-packages' },
    }),
  });
}

interface PiPackageRuntimeSnapshotEntry {
  session: Session;
  eligible: boolean;
  metadataFailed: boolean;
}

export interface PiPackageRuntimeInvalidationSnapshot {
  entries: readonly PiPackageRuntimeSnapshotEntry[];
}

export async function captureLocalPiPackageRuntimeInvalidationSnapshot(
  maker: InvalidationMaker,
): Promise<PiPackageRuntimeInvalidationSnapshot> {
  maker.advanceLocalPiPackageRuntimeGeneration();
  const candidates = maker.listActiveSessions().filter((session) => session.agentKind === 'pi');
  const entries = await Promise.all(candidates.map(async (session) => {
    try {
      const meta = await maker.getSessionMeta(session.id);
      return {
        session,
        eligible: Boolean(meta && !meta.remoteHostId && !meta.reviewMode),
        metadataFailed: meta === null,
      };
    } catch {
      return { session, eligible: false, metadataFailed: true };
    }
  }));
  return { entries };
}

export async function invalidateLocalPiPackageRuntimeSnapshot(
  maker: InvalidationMaker,
  snapshot: PiPackageRuntimeInvalidationSnapshot,
  opts?: { afterCurrentTurn?: boolean; failureEvent?: () => AgentEvent },
): Promise<PiPackageRuntimeInvalidationResult> {
  const eligible = snapshot.entries.filter((entry) => entry.eligible);
  const requestedSessionIds = eligible.map(({ session }) => session.id);
  const outcomes = await Promise.allSettled(
    eligible.map(({ session }) => opts?.afterCurrentTurn
      ? maker.closeSessionIfCurrent(session, 'runtime-refresh', opts)
      : maker.closeSessionIfCurrent(session, 'requested')),
  );
  return {
    requestedSessionIds,
    ...(opts?.afterCurrentTurn ? {
      deferredSessionIds: outcomes.flatMap((outcome, index) =>
        outcome.status === 'fulfilled' && outcome.value === 'deferred'
          ? [requestedSessionIds[index]!] : []),
    } : {}),
    failedSessionIds: [
      ...snapshot.entries.flatMap(({ session, metadataFailed }) => (
        metadataFailed ? [session.id] : []
      )),
      ...outcomes.flatMap((outcome, index) => (
        outcome.status === 'rejected' ? [requestedSessionIds[index]!] : []
      )),
    ],
  };
}

export async function settleLocalPiPackageRuntimeSnapshot(
  maker: InvalidationMaker,
  snapshot: PiPackageRuntimeInvalidationSnapshot,
  callerSessionId?: string,
  publishOutcome?: (outcome: PiManagedPackageRuntimeConvergence) => AgentEvent,
  createRetirementFailureEvent?: () => AgentEvent,
): Promise<PiManagedPackageRuntimeConvergence> {
  const caller = snapshot.entries.find(({ session }) => session.id === callerSessionId)?.session;
  const release = publishOutcome ? caller?.acquireTurnLease() : undefined;
  try {
    const result = await invalidateLocalPiPackageRuntimeSnapshot(maker, snapshot, {
      afterCurrentTurn: true, failureEvent: createRetirementFailureEvent,
    });
    const outcome: PiManagedPackageRuntimeConvergence = result.failedSessionIds.length > 0
      || (callerSessionId && !snapshot.entries.some(({ session, eligible }) => eligible && session.id === callerSessionId))
      ? { runtimeConvergence: 'partial', recoveryAction: 'restart-cindy-to-refresh-packages' }
      : { runtimeConvergence: result.deferredSessionIds?.length ? 'deferred' : 'complete' };
    if (publishOutcome && caller && caller.getStatus() !== 'closed') {
      await new Promise<void>((resolve, reject) => {
        let receipt: AgentEvent | undefined;
        const seen = new Set<AgentEvent>();
        const unsubscribeEvent = caller.onEvent((event) => {
          if (event === receipt) finish();
          else if (!receipt) seen.add(event);
        });
        const unsubscribeStatus = caller.onStatusChange((status) => {
          if (status === 'closed') finish();
        });
        const timer = setTimeout(() => finish(new Error('Pi package convergence receipt delivery timed out')), 10_000);
        function finish(error?: Error) {
          clearTimeout(timer);
          unsubscribeEvent();
          unsubscribeStatus();
          if (error) reject(error); else resolve();
        }
        try {
          receipt = publishOutcome(outcome);
          if (seen.has(receipt) || caller.getStatus() === 'closed') finish();
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    } else {
      publishOutcome?.(outcome);
    }
    return outcome;
  } finally {
    release?.();
  }
}

export async function invalidateLocalPiPackageRuntimes(
  maker: InvalidationMaker,
  opts?: { afterCurrentTurn?: boolean; failureEvent?: () => AgentEvent },
): Promise<PiPackageRuntimeInvalidationResult> {
  const snapshot = await captureLocalPiPackageRuntimeInvalidationSnapshot(maker);
  return invalidateLocalPiPackageRuntimeSnapshot(maker, snapshot, opts);
}
