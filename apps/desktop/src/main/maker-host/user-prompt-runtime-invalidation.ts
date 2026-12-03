import type { Maker, Session } from '@cindy/maker-core';

export interface UserPromptRuntimeInvalidationResult {
  requestedSessionIds: string[];
  deferredSessionIds: string[];
  failedSessionIds: string[];
}

type UserPromptInvalidationMaker = Pick<
  Maker,
  'listActiveSessions' | 'getSessionMeta' | 'closeSessionIfCurrent'
>;

/**
 * Save-time retirement of live local ordinary runtimes after the custom
 * instructions (userPrompt) change. Every harness bakes userPrompt into its
 * process startup arguments (pi --append-system-prompt, claude-code SDK launch
 * options, codex launch config), so a live runtime cannot pick the new value
 * up in place; closing it lets the next send lazy-create with the fresh value
 * while native resume (sdkSessionId / threadId) keeps history. Cold sessions
 * need nothing: their next send request already carries the latest value
 * (sessionRequest.userPrompt).
 *
 * Boundary: local ordinary sessions only. Remote runtimes (remoteHostId /
 * agentDeviceId) live on other machines, Review sessions (meta.reviewMode)
 * never receive userPrompt. Isolated bot profiles have their userPrompt
 * cleared before startSession (maker core), so retiring them is harmless
 * churn we accept rather than carry a bot flag through SessionMeta.
 *
 * No generation fence: capture→close is a single IPC turn, close targets are
 * bound to exact runtime instances via closeSessionIfCurrent, and sessions
 * started after the save already carry the new value from their own send
 * request, so closing the captured (older) instances is always safe.
 */
export async function invalidateLocalUserPromptRuntimes(
  maker: UserPromptInvalidationMaker,
): Promise<UserPromptRuntimeInvalidationResult> {
  const candidates = maker.listActiveSessions();
  const eligibleFlags = await Promise.all(
    candidates.map(async (session: Session) => {
      try {
        const meta = await maker.getSessionMeta(session.id);
        return Boolean(meta && !meta.remoteHostId && !meta.agentDeviceId && !meta.reviewMode);
      } catch {
        // Unknown metadata cannot safely cross the remote / Review boundary.
        return false;
      }
    }),
  );
  const eligible = candidates.filter((_, index) => eligibleFlags[index]);
  const requestedSessionIds = eligible.map((session: Session) => session.id);
  const outcomes = await Promise.allSettled(
    eligible.map((session: Session) =>
      maker.closeSessionIfCurrent(session, 'runtime-refresh', { afterCurrentTurn: true }),
    ),
  );
  return {
    requestedSessionIds,
    deferredSessionIds: outcomes.flatMap((outcome, index) =>
      outcome.status === 'fulfilled' && outcome.value === 'deferred'
        ? [requestedSessionIds[index]!]
        : [],
    ),
    failedSessionIds: outcomes.flatMap((outcome, index) =>
      outcome.status === 'rejected' ? [requestedSessionIds[index]!] : [],
    ),
  };
}
