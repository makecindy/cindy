import type { Maker, Session } from '@cindy/maker-core';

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

const STARTUP_PROMPT_AGENT_KINDS: ReadonlySet<Session['agentKind']> = new Set([
  'claude-code',
  'codex',
  'pi',
]);

let lastColdMarkerSweep: Promise<void> = Promise.resolve();

export function whenColdCodexMarkerSweepSettled(): Promise<void> {
  return lastColdMarkerSweep;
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
  assertCurrent: (() => void) | undefined,
  revision: string | null | undefined,
): Promise<UserPromptRuntimeInvalidationResult> {
  const candidates = maker
    .listActiveSessions()
    .filter((session) => STARTUP_PROMPT_AGENT_KINDS.has(session.agentKind))
    .filter((session) => session.startupUserPromptRevision !== null)
    .filter((session) => revision == null || session.startupUserPromptRevision !== revision);
  const markerFailures = new Set<string>();
  let liveIds = new Set<string>();
  let eligibilityResolve!: (ids: Set<string>) => void;
  const eligibilityReady = new Promise<Set<string>>((resolve) => {
    eligibilityResolve = resolve;
  });
  let coldMarkersCleared = 0;
  let coldSweepFailed = false;
  let coldSweepBlockingError: unknown = null;
  const markerSweep = (async () => {
    try {
      const markerCandidates = await listCodexSessionsWithProductPromptMarker();
      liveIds = await eligibilityReady;
      for (const id of markerCandidates) {
        assertCurrent?.();
        if (liveIds.has(id)) continue;
        let meta: Awaited<ReturnType<Maker['getSessionMeta']>>;
        try {
          meta = await maker.getSessionMeta(id);
        } catch (error) {
          markerFailures.add(id);
          coldSweepFailed = true;
          log.warn(
            `failed to inspect cold codex product-prompt marker for ${id}`,
            error instanceof Error ? { error: error.message } : { error: String(error) },
          );
          continue;
        }
        if (
          !meta
          || meta.remoteHostId
          || meta.agentDeviceId
          || meta.reviewMode
          || maker.isIsolatedBotSession?.(id) === true
        ) {
          continue;
        }
        let writeOk = false;
        let lastWriteError: unknown = null;
        for (let attempt = 0; attempt < 2 && !writeOk; attempt += 1) {
          try {
            assertCurrent?.();
            await writeCodexHistoryHasProductPrompt(id, false);
            writeOk = true;
          } catch (error) {
            assertCurrent?.();
            lastWriteError = error;
            if (attempt === 0) {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }
        }
        if (!writeOk) {
          markerFailures.add(id);
          coldSweepFailed = true;
          coldSweepBlockingError ??= lastWriteError;
          log.warn(
            `failed to clear cold codex product-prompt marker for ${id}`,
            lastWriteError instanceof Error ? { error: lastWriteError.message } : { error: String(lastWriteError) },
          );
          continue;
        }
        coldMarkersCleared += 1;
      }
    } catch (error) {
      coldSweepFailed = true;
      log.warn(
        'failed to list cold codex product-prompt markers',
        error instanceof Error ? { error: error.message } : { error: String(error) },
      );
    }
  })();
  const coldSweepGate = markerSweep.then(() => {
    if (coldSweepBlockingError) throw coldSweepBlockingError;
  });
  void coldSweepGate.catch(() => undefined);
  lastColdMarkerSweep = coldSweepGate;
  const metadataFailures = new Set<string>();
  const eligibleFlags = await Promise.all(
    candidates.map(async (session: Session) => {
      try {
        const meta = await maker.getSessionMeta(session.id);
        return Boolean(
          meta
          && !meta.remoteHostId
          && !meta.agentDeviceId
          && !meta.reviewMode
          && session.startupUserPromptRevision !== null
          && maker.isIsolatedBotSession?.(session.id) !== true,
        );
      } catch (error) {
        metadataFailures.add(session.id);
        log.warn(
          `failed to read session metadata during retirement for ${session.id}`,
          error instanceof Error ? { error: error.message } : { error: String(error) },
        );
        return false;
      }
    }),
  );
  const eligible = candidates.filter((_, index) => eligibleFlags[index]);
  const requestedSessionIds = eligible.map((session: Session) => session.id);
  eligibilityResolve(new Set(requestedSessionIds));
  const outcomes = await Promise.allSettled(
    eligible.map(async (session: Session) => {
      if (session.agentKind === 'codex') {
        try {
          try {
            assertCurrent?.();
            await writeCodexHistoryHasProductPrompt(session.id, false);
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 250));
            assertCurrent?.();
            await writeCodexHistoryHasProductPrompt(session.id, false);
          }
        } catch (error) {
          markerFailures.add(session.id);
          log.warn(
            `failed to write codex marker before retiring live session ${session.id}`,
            error instanceof Error ? { error: error.message } : { error: String(error) },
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
  await markerSweep;
  const failures = new Set([...markerFailures, ...metadataFailures]);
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
    coldMarkersCleared,
    coldSweepFailed,
  };
}
