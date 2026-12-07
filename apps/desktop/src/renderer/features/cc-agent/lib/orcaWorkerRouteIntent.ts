import {
  parseConversationSearchJump,
  type ConversationSearchJump,
} from '../../../../shared/conversationSearchJump';

export function resolveOrcaWorkerRouteIntent(
  leadSessionId: string,
  search: string,
  state: unknown,
  searchJump?: ConversationSearchJump | null,
) {
  const routeState = state && typeof state === 'object' ? state as Record<string, unknown> : null;
  const candidate = routeState?.orcaWorkersReveal;
  const reveal = candidate && typeof candidate === 'object' ? candidate as Record<string, unknown> : null;
  const hasReveal = reveal !== null &&
    (typeof reveal.leadSessionId !== 'string' || !reveal.leadSessionId || reveal.leadSessionId === leadSessionId);
  const jump = searchJump === undefined ? parseConversationSearchJump(routeState?.searchJump) : searchJump;
  const jumpTarget = jump && jump.sessionId !== leadSessionId ? jump.sessionId : null;
  const params = new URLSearchParams(search);
  const hasWorkerParam = params.has('worker');
  if (!hasWorkerParam && !hasReveal && !jumpTarget) return null;

  const workerParam = params.get('worker');
  const revealTarget = hasReveal && typeof reveal.focusWorkerSessionId === 'string'
    ? reveal.focusWorkerSessionId || null
    : null;
  const workerSessionId = hasWorkerParam
    ? workerParam && workerParam !== 'new' ? workerParam : null
    : revealTarget ?? jumpTarget;
  return {
    workerSessionId,
    workerSearchJump: jump && jump.sessionId === workerSessionId ? jump : undefined,
    shouldClearRoute: hasWorkerParam || hasReveal,
  };
}
