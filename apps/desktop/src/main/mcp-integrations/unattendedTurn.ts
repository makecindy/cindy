const unattendedDepthBySession = new Map<string, number>();

const declinedPlanReviewBySession = new Map<string, number>();

const blockedPermissionCountBySession = new Map<string, number>();
const blockedPermissionToolsBySession = new Map<string, Set<string>>();

const asyncQuestionListenersBySession = new Map<string, Set<() => void>>();

export interface UnattendedPermissionBlockSummary {
  count: number;
  tools: string[];
}

export interface UnattendedTurnOptions {
  onAsyncQuestion?: () => void;
}

export function beginUnattendedTurn(
  sessionId: string,
  options?: UnattendedTurnOptions,
): () => void {
  const depth = (unattendedDepthBySession.get(sessionId) ?? 0) + 1;
  unattendedDepthBySession.set(sessionId, depth);
  if (depth === 1) {
    declinedPlanReviewBySession.delete(sessionId);
    blockedPermissionCountBySession.delete(sessionId);
    blockedPermissionToolsBySession.delete(sessionId);
  }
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

export function noteUnattendedPermissionBlocked(sessionId: string, toolName?: string): void {
  blockedPermissionCountBySession.set(
    sessionId,
    (blockedPermissionCountBySession.get(sessionId) ?? 0) + 1,
  );
  const normalized = typeof toolName === 'string' ? toolName.trim() : '';
  if (normalized) {
    let tools = blockedPermissionToolsBySession.get(sessionId);
    if (!tools) {
      tools = new Set();
      blockedPermissionToolsBySession.set(sessionId, tools);
    }
    if (tools.size < 16) tools.add(normalized);
  }
}

export function hasUnattendedPermissionBlock(sessionId: string): boolean {
  return (blockedPermissionCountBySession.get(sessionId) ?? 0) > 0;
}

export function takeUnattendedPermissionBlocks(sessionId: string): UnattendedPermissionBlockSummary {
  const count = blockedPermissionCountBySession.get(sessionId) ?? 0;
  const tools = [...(blockedPermissionToolsBySession.get(sessionId) ?? [])];
  blockedPermissionCountBySession.delete(sessionId);
  blockedPermissionToolsBySession.delete(sessionId);
  return { count, tools };
}
