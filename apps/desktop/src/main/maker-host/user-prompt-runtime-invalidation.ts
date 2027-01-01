import { resumeReadsLocalCodexHistoryMarker, startReadsLocalStartupUserPrompt, type Maker, type Session } from '@cindy/maker-core';

import {
  listCodexSessionsWithProductPromptMarker,
  writeCodexHistoryHasProductPrompt,
} from './session-storage.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { getCurrentDbClientUserId } from '../localDb/client/current.js';

const log = desktopMakerLogger.child('user-prompt-runtime-invalidation');

export interface UserPromptRuntimeInvalidationResult {
  requestedSessionIds: string[];
  deferredSessionIds: string[];
  failedSessionIds: string[];
  coldMarkersCleared: number;
  coldSweepFailed: boolean;
}

type UserPromptInvalidationMaker = Pick<
  Maker,
  | 'listActiveSessions'
  | 'getSessionMeta'
  | 'closeSessionIfCurrent'
  | 'isIsolatedBotSession'
>;

type AssertCurrent = (() => void) | undefined;

const MARKER_WRITE_ATTEMPTS = 2;
const MARKER_WRITE_RETRY_DELAY_MS = 250;

function describeError(error: unknown): { error: string } {
  return { error: error instanceof Error ? error.message : String(error) };
}

async function clearCodexHistoryMarker(sessionId: string, assertCurrent: AssertCurrent): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      assertCurrent?.();
      await writeCodexHistoryHasProductPrompt(sessionId, false);
      assertCurrent?.();
      return;
    } catch (error) {
      assertCurrent?.();
      if (attempt >= MARKER_WRITE_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, MARKER_WRITE_RETRY_DELAY_MS));
    }
  }
}

export const COLD_MARKER_SWEEP_SUPERSEDED = 'codex product-prompt marker sweep superseded';

interface ColdCodexMarkerSweep {
  readonly maker: UserPromptInvalidationMaker;
  scan: Promise<void>;
  settled: Promise<void>;
  rerun: () => Promise<void>;
  outcome: () => ColdCodexMarkerSweepOutcome;
  trackLiveClear: (id: string, clearing: Promise<void>) => Promise<void>;
  unconfirmed: () => ReadonlySet<string>;
  supersede: () => void;
}

interface ColdCodexMarkerSweepOutcome {
  cleared: number;
  failedIds: string[];
  writeFailedIds: string[];
  error: unknown;
}

let coldCodexMarkerSweep: ColdCodexMarkerSweep | null = null;
const pendingCodexMarkerInvalidations = new Map<string, Set<string>>();

function markerOwnerId(): string {
  return getCurrentDbClientUserId() ?? '';
}

function pendingCodexMarkerIds(ownerId: string): Set<string> {
  let pending = pendingCodexMarkerInvalidations.get(ownerId);
  if (!pending) {
    pending = new Set<string>();
    pendingCodexMarkerInvalidations.set(ownerId, pending);
  }
  return pending;
}

function supersededError(): Error {
  return new Error(COLD_MARKER_SWEEP_SUPERSEDED);
}

async function sweepColdCodexMarkers(
  maker: UserPromptInvalidationMaker,
  assertCurrent: AssertCurrent,
  liveIds: ReadonlySet<string>,
  unconfirmedIds: readonly string[],
  whenCurrentScan: (prepare: () => Promise<void>) => Promise<void>,
  pending: Set<string>,
): Promise<ColdCodexMarkerSweepOutcome> {
  const listed = await listCodexSessionsWithProductPromptMarker();
  const markerCandidates = [...new Set([...listed, ...unconfirmedIds])];
  const failedIds: string[] = [];
  const writeFailedIds: string[] = [];
  let firstError: unknown = null;
  let cleared = 0;
  for (const id of markerCandidates) {
    assertCurrent?.();
    if (liveIds.has(id) && !unconfirmedIds.includes(id)) continue;
    if (unconfirmedIds.includes(id)) {
      pending.add(id);
      try {
        await whenCurrentScan(() => clearCodexHistoryMarker(id, assertCurrent));
        cleared += 1;
        pending.delete(id);
      } catch (error) {
        assertCurrent?.();
        pending.add(id);
        writeFailedIds.push(id);
        failedIds.push(id);
        firstError ??= error;
        log.warn(`failed to confirm codex product-prompt marker for ${id}`, describeError(error));
      }
      continue;
    }
    let meta: Awaited<ReturnType<Maker['getSessionMeta']>>;
    try {
      meta = await maker.getSessionMeta(id);
    } catch (error) {
      failedIds.push(id);
      firstError ??= error;
      log.warn(`failed to inspect cold codex product-prompt marker for ${id}`, describeError(error));
      continue;
    }
    if (!meta || !resumeReadsLocalCodexHistoryMarker({ ...meta, isolatedBot: maker.isIsolatedBotSession(id) })) continue;
    try {
      await whenCurrentScan(() => clearCodexHistoryMarker(id, assertCurrent));
      cleared += 1;
      pending.delete(id);
    } catch (error) {
      assertCurrent?.();
      pending.add(id);
      writeFailedIds.push(id);
      failedIds.push(id);
      firstError ??= error;
      log.warn(`failed to clear cold codex product-prompt marker for ${id}`, describeError(error));
    }
  }
  return { cleared, failedIds, writeFailedIds, error: firstError };
}

function startColdCodexMarkerSweep(
  maker: UserPromptInvalidationMaker,
  assertCurrent: AssertCurrent,
): ColdCodexMarkerSweep {
  let lastOutcome: ColdCodexMarkerSweepOutcome = { cleared: 0, failedIds: [], writeFailedIds: [], error: null };
  let inFlight: Promise<void> | null = null;
  const ownerId = markerOwnerId();
  const pending = pendingCodexMarkerIds(ownerId);
  let unconfirmedIds = new Set(pending);
  let liveClears: Promise<void>[] = [];
  let scanGeneration = 0;
  const run = (): Promise<void> => {
    liveClears = [];
    const runGeneration = ++scanGeneration;
    const assertRunCurrent = () => {
      assertCurrent?.();
      if (scanGeneration !== runGeneration || markerOwnerId() !== ownerId) throw supersededError();
    };
    const whenRunCurrent = (prepare: () => Promise<void>): Promise<void> =>
      Promise.resolve().then(() => {
        if (scanGeneration === runGeneration) return prepare();
        throw supersededError();
      });
    const liveIds = new Set(maker.listActiveSessions().map((session) => session.id));
    for (const id of unconfirmedIds) liveIds.delete(id);
    const unconfirmed = [...unconfirmedIds];
    return sweepColdCodexMarkers(maker, assertRunCurrent, liveIds, unconfirmed, whenRunCurrent, pending).then((outcome) => {
      assertRunCurrent();
      lastOutcome = outcome;
      unconfirmedIds = new Set(pending);
      if (outcome.error !== null) throw outcome.error;
    });
  };
  const settleAll = (): Promise<void> => {
    const tracked = liveClears;
    return Promise.all([sweep.scan, ...tracked]).then(() => undefined);
  };
  const rerun = (): Promise<void> => {
    if (!inFlight) {
      inFlight = run().finally(() => {
        inFlight = null;
      });
      sweep.scan = inFlight;
      sweep.settled = settleAll();
      void sweep.scan.catch(() => undefined);
      void sweep.settled.catch(() => undefined);
    }
    return sweep.settled;
  };
  const trackLiveClear = (id: string, clearing: Promise<void>): Promise<void> => {
    pending.add(id);
    const tracked = clearing.then(
      () => {
        pending.delete(id);
        unconfirmedIds.delete(id);
      },
      (error: unknown) => {
        pending.add(id);
        unconfirmedIds.add(id);
        lastOutcome = { ...lastOutcome, failedIds: [...lastOutcome.failedIds.filter((failed) => failed !== id), id] };
        throw error;
      },
    );
    liveClears.push(tracked);
    sweep.settled = settleAll();
    void sweep.settled.catch(() => undefined);
    return tracked;
  };
  const sweep: ColdCodexMarkerSweep = {
    maker,
    settled: Promise.resolve(),
    scan: Promise.resolve(),
    rerun,
    outcome: () => lastOutcome,
    trackLiveClear,
    unconfirmed: () => unconfirmedIds,
    supersede: () => {
      scanGeneration += 1;
    },
  };
  rerun();
  return sweep;
}

function supersedeColdCodexMarkerSweep(reason: string): void {
  const sweep = coldCodexMarkerSweep;
  if (!sweep) return;
  coldCodexMarkerSweep = null;
  sweep.supersede();
  void sweep.scan.catch(() => undefined);
  sweep.settled = Promise.reject(supersededError());
  void sweep.settled.catch(() => undefined);
  log.info(`cold codex product-prompt marker sweep superseded: ${reason}`);
}

function ensureColdCodexMarkerSweep(
  maker: UserPromptInvalidationMaker,
  assertCurrent: AssertCurrent,
): ColdCodexMarkerSweep {
  if (coldCodexMarkerSweep && coldCodexMarkerSweep.maker === maker) {
    coldCodexMarkerSweep.rerun();
    return coldCodexMarkerSweep;
  }
  if (coldCodexMarkerSweep) supersedeColdCodexMarkerSweep('maker replaced');
  const sweep = startColdCodexMarkerSweep(maker, assertCurrent);
  coldCodexMarkerSweep = sweep;
  return sweep;
}

export async function whenColdCodexMarkerSweepSettled(): Promise<void> {
  const sweep = coldCodexMarkerSweep;
  if (!sweep) return;
  try {
    await sweep.settled;
  } catch {
    if (coldCodexMarkerSweep !== sweep) throw supersededError();
    await sweep.rerun();
  }
}

export function resetColdCodexMarkerSweep(): void {
  supersedeColdCodexMarkerSweep('owner boundary');
}

export function resetColdCodexMarkerSweepForTests(): void {
  supersedeColdCodexMarkerSweep('test boundary');
  pendingCodexMarkerInvalidations.clear();
}

let lastUserPromptInvalidation: Promise<void> = Promise.resolve();

export function whenUserPromptInvalidationSettled(): Promise<void> {
  return lastUserPromptInvalidation;
}

export async function notifyUserPromptMutation(
  maker: UserPromptInvalidationMaker,
  assertCurrent: () => void,
  revision: string | null,
) {
  assertCurrent();
  const result = await invalidateLocalUserPromptRuntimes(maker, assertCurrent, revision);
  assertCurrent();
  return {
    requested: result.requestedSessionIds.length,
    deferred: result.deferredSessionIds.length,
    failed: result.failedSessionIds.length,
    coldSweepFailed: result.coldSweepFailed,
  };
}

export function invalidateLocalUserPromptRuntimes(
  maker: UserPromptInvalidationMaker,
  assertCurrent?: () => void,
  revision?: string | null,
): Promise<UserPromptRuntimeInvalidationResult> {
  const invalidated = runUserPromptInvalidation(maker, assertCurrent, revision);
  lastUserPromptInvalidation = invalidated.then(
    () => undefined,
    () => undefined,
  );
  return invalidated;
}

async function runUserPromptInvalidation(
  maker: UserPromptInvalidationMaker,
  assertCurrent: AssertCurrent,
  revision: string | null | undefined,
): Promise<UserPromptRuntimeInvalidationResult> {
  const candidates = maker
    .listActiveSessions()
    .filter((session) => session.startupUserPromptRevision !== null)
    .filter((session) => revision == null || session.startupUserPromptRevision !== revision);
  const sweep = ensureColdCodexMarkerSweep(maker, assertCurrent);
  const markerFailures = new Set<string>();
  const metadataFailures = new Set<string>();
  const eligibleFlags = await Promise.all(
    candidates.map(async (session: Session) => {
      try {
        const meta = await maker.getSessionMeta(session.id);
        return Boolean(
          meta
          && startReadsLocalStartupUserPrompt({ ...meta, isolatedBot: maker.isIsolatedBotSession(session.id) }),
        );
      } catch (error) {
        metadataFailures.add(session.id);
        log.warn(
          `failed to read session metadata during retirement for ${session.id}`,
          describeError(error),
        );
        return false;
      }
    }),
  );
  const eligible = candidates.filter((_, index) => eligibleFlags[index]);
  const requestedSessionIds = eligible.map((session: Session) => session.id);
  const outcomes = await Promise.allSettled(
    eligible.map(async (session: Session) => {
      if (session.agentKind === 'codex') {
        try {
          await sweep.trackLiveClear(session.id, clearCodexHistoryMarker(session.id, assertCurrent));
        } catch (error) {
          markerFailures.add(session.id);
          log.warn(
            `failed to write codex marker before retiring live session ${session.id}`,
            describeError(error),
          );
          return 'marker-write-failed' as const;
        }
      }
      assertCurrent?.();
      return maker.closeSessionIfCurrent(session, 'runtime-refresh', {
        afterCurrentTurn: true,
        soft: true,
      });
    }),
  );
  const coldSweepFailed = !(await sweep
    .settled
    .then(
      () => true,
      (error: unknown) => {
        log.warn('cold codex product-prompt marker sweep not confirmed', describeError(error));
        return false;
      },
    ));
  const coldOutcome = sweep.outcome();
  const failures = new Set([...markerFailures, ...metadataFailures, ...coldOutcome.failedIds]);
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'rejected') failures.add(requestedSessionIds[index]!);
  });
  return {
    requestedSessionIds,
    deferredSessionIds: outcomes.flatMap((outcome, index) =>
      outcome.status === 'fulfilled' && outcome.value === 'deferred'
        ? [requestedSessionIds[index]!]
        : [],
    ),
    failedSessionIds: [...failures],
    coldMarkersCleared: coldOutcome.cleared,
    coldSweepFailed,
  };
}
