import { resumeReadsLocalCodexHistoryMarker, startReadsLocalStartupUserPrompt, type Maker, type Session } from '@cindy/maker-core';

import {
  listCodexSessionsWithProductPromptMarker,
  writeCodexHistoryHasProductPrompt,
} from './session-storage.js';
import { desktopMakerLogger } from './logger-adapter.js';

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
      return;
    } catch (error) {
      assertCurrent?.();
      if (attempt >= MARKER_WRITE_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, MARKER_WRITE_RETRY_DELAY_MS));
    }
  }
}

interface ColdCodexMarkerSweep {
  settled: Promise<void>;
  rerun: () => Promise<void>;
  outcome: () => ColdCodexMarkerSweepOutcome;
  retryAfterLiveWriteFailure: (ids: readonly string[]) => Promise<void>;
}

interface ColdCodexMarkerSweepOutcome {
  cleared: number;
  failedIds: string[];
  error: unknown;
}

let coldCodexMarkerSweep: ColdCodexMarkerSweep | null = null;

async function sweepColdCodexMarkers(
  maker: UserPromptInvalidationMaker,
  assertCurrent: AssertCurrent,
  liveIds: ReadonlySet<string>,
  unconfirmedIds: readonly string[] = [],
): Promise<ColdCodexMarkerSweepOutcome> {
  const listed = await listCodexSessionsWithProductPromptMarker();
  const markerCandidates = [...new Set([...listed, ...unconfirmedIds])];
  const failedIds: string[] = [];
  let firstError: unknown = null;
  let cleared = 0;
  for (const id of markerCandidates) {
    assertCurrent?.();
    if (liveIds.has(id) && !unconfirmedIds.includes(id)) continue;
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
      await clearCodexHistoryMarker(id, assertCurrent);
      cleared += 1;
    } catch (error) {
      assertCurrent?.();
      failedIds.push(id);
      firstError ??= error;
      log.warn(`failed to clear cold codex product-prompt marker for ${id}`, describeError(error));
    }
  }
  return { cleared, failedIds, error: firstError };
}

function startColdCodexMarkerSweep(
  maker: UserPromptInvalidationMaker,
  assertCurrent: AssertCurrent,
): ColdCodexMarkerSweep {
  let lastOutcome: ColdCodexMarkerSweepOutcome = { cleared: 0, failedIds: [], error: null };
  let inFlight: Promise<void> | null = null;
  let unconfirmedIds = new Set<string>();
  const run = (): Promise<void> => {
    const liveIds = new Set(maker.listActiveSessions().map((session) => session.id));
    for (const id of unconfirmedIds) liveIds.delete(id);
    const unconfirmed = [...unconfirmedIds];
    return sweepColdCodexMarkers(maker, assertCurrent, liveIds, unconfirmed).then((outcome) => {
      lastOutcome = outcome;
      unconfirmedIds = new Set(outcome.failedIds);
      if (outcome.error !== null) throw outcome.error;
    });
  };
  const rerun = (): Promise<void> => {
    if (!inFlight) {
      inFlight = run().finally(() => {
        inFlight = null;
      });
      sweep.settled = inFlight;
      void inFlight.catch(() => undefined);
    }
    return inFlight;
  };
  const retryAfterLiveWriteFailure = (ids: readonly string[]): Promise<void> => {
    if (ids.length === 0) return sweep.settled;
    sweep.settled = sweep.settled.then(async () => {
      const stillUnconfirmed: string[] = [];
      for (const id of ids) {
        assertCurrent?.();
        try {
          await clearCodexHistoryMarker(id, assertCurrent);
          lastOutcome = { ...lastOutcome, cleared: lastOutcome.cleared + 1 };
        } catch (error) {
          stillUnconfirmed.push(id);
          lastOutcome = { ...lastOutcome, failedIds: [...lastOutcome.failedIds, id] };
          log.warn(`failed to confirm codex product-prompt marker for live session ${id}`, describeError(error));
        }
      }
      unconfirmedIds = new Set(stillUnconfirmed);
      if (stillUnconfirmed.length > 0) throw lastOutcome.error ?? new Error('codex product-prompt marker unconfirmed');
    });
    void sweep.settled.catch(() => undefined);
    return sweep.settled;
  };
  const sweep: ColdCodexMarkerSweep = {
    settled: Promise.resolve(),
    rerun,
    outcome: () => lastOutcome,
    retryAfterLiveWriteFailure,
  };
  rerun();
  return sweep;
}

export async function whenColdCodexMarkerSweepSettled(): Promise<void> {
  const sweep = coldCodexMarkerSweep;
  if (!sweep) return;
  try {
    await sweep.settled;
  } catch {
    await sweep.rerun();
  }
}

export function resetColdCodexMarkerSweep(): void {
  coldCodexMarkerSweep = null;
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
  const sweep = startColdCodexMarkerSweep(maker, assertCurrent);
  coldCodexMarkerSweep = sweep;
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
          await clearCodexHistoryMarker(session.id, assertCurrent);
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
    .retryAfterLiveWriteFailure([...markerFailures])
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
