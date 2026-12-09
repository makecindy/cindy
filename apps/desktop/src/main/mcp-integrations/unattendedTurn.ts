const unattendedDepthBySession = new Map<string, number>();

const declinedPlanReviewBySession = new Map<string, number>();

const asyncQuestionListenersBySession = new Map<string, Set<() => void>>();

export interface UnattendedTurnOptions {
  onAsyncQuestion?: () => void;
}

export function beginUnattendedTurn(
  sessionId: string,
  options?: UnattendedTurnOptions,
): () => void {
  const depth = (unattendedDepthBySession.get(sessionId) ?? 0) + 1;
  unattendedDepthBySession.set(sessionId, depth);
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
    }
  }
}

export function noteUnattendedPlanReviewDeclined(sessionId: string): void {
  declinedPlanReviewBySession.set(
    sessionId,
    (declinedPlanReviewBySession.get(sessionId) ?? 0) + 1,
  );
}

export function takeUnattendedPlanReviewDeclines(sessionId: string): number {
  const count = declinedPlanReviewBySession.get(sessionId) ?? 0;
  declinedPlanReviewBySession.delete(sessionId);
  return count;
}
