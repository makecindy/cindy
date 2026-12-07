/**
 * Marks one agent turn whose only requester is a timer.
 *
 * A scheduled fire has nobody in the loop, and the interaction layer is
 * deliberately unbounded for human decisions: blocking ask_user_question /
 * plan_review cards get no timeout (see PERMISSION_INTERACTION_TIMEOUT_MS) and
 * the session turn watchdog suspends while `pendingInteractions > 0`. A
 * blocking question asked from a scheduled turn therefore waits forever, and
 * the only backstop left is the 60min run-level stall guard, which kills the
 * run and leaves the turn with no final answer at all.
 *
 * Asynchronous ask_user_question cards (`delivery === 'async'`) do not block
 * the turn and already have bounded idle retention (120m) plus late-supplement
 * delivery, so they are allowed through and trigger the turn's optional
 * `onAsyncQuestion` callback so a silent run surfaces to the user.
 *
 * Turn-scoped and ref-counted for the same reason as
 * beginHeadlessGhostSetupTurn: scheduler runs reuse live Desktop and teammate
 * sessions, and later user-driven turns must go back to interactive.
 */
const unattendedDepthBySession = new Map<string, number>();

/**
 * Plan reviews this turn had to decline because no one could approve them.
 * Denying is right (plan mode means "act only after I approve"), but a run that
 * silently produces a plan and executes nothing looks broken — the runner reads
 * this once per run and says so in the run result.
 */
const declinedPlanReviewBySession = new Map<string, number>();

const asyncQuestionListenersBySession = new Map<string, Set<() => void>>();

export interface UnattendedTurnOptions {
  /** Invoked when a non-blocking async ask_user_question card is opened during this turn. */
  onAsyncQuestion?: () => void;
}

export function beginUnattendedTurn(
  sessionId: string,
  options?: UnattendedTurnOptions,
): () => void {
  const depth = (unattendedDepthBySession.get(sessionId) ?? 0) + 1;
  unattendedDepthBySession.set(sessionId, depth);
  // A turn starts with a clean record: an earlier fire that ended without
  // finalizing must not leak its note into this run.
  if (depth === 1) declinedPlanReviewBySession.delete(sessionId);
  const onAsyncQuestion = options?.onAsyncQuestion;
  if (onAsyncQuestion) {
    let listeners = asyncQuestionListenersBySession.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      asyncQuestionListenersBySession.set(sessionId, listeners);
    }
    listeners.add(onAsyncQuestion);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (onAsyncQuestion) {
      const listeners = asyncQuestionListenersBySession.get(sessionId);
      listeners?.delete(onAsyncQuestion);
      if (listeners && listeners.size === 0) asyncQuestionListenersBySession.delete(sessionId);
    }
    const next = (unattendedDepthBySession.get(sessionId) ?? 1) - 1;
    if (next > 0) unattendedDepthBySession.set(sessionId, next);
    else unattendedDepthBySession.delete(sessionId);
  };
}

export function isUnattendedTurn(sessionId: string): boolean {
  return (unattendedDepthBySession.get(sessionId) ?? 0) > 0;
}

export function noteUnattendedAsyncQuestionOpened(sessionId: string): void {
  if (!isUnattendedTurn(sessionId)) return;
  const listeners = asyncQuestionListenersBySession.get(sessionId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* best-effort notification hook; never break opening the question card */
    }
  }
}

export function noteUnattendedPlanReviewDeclined(sessionId: string): void {
  declinedPlanReviewBySession.set(
    sessionId,
    (declinedPlanReviewBySession.get(sessionId) ?? 0) + 1,
  );
}

/** Read-and-clear: the run reports the declines once, then the record is gone. */
export function takeUnattendedPlanReviewDeclines(sessionId: string): number {
  const count = declinedPlanReviewBySession.get(sessionId) ?? 0;
  declinedPlanReviewBySession.delete(sessionId);
  return count;
}
