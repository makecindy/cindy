import { randomUUID } from 'node:crypto';
import type { InteractionRequest, Session } from '@cindy/maker-core';
import { requestHostInteraction } from './interactionRouter.js';
import { getConfirmationAttachments, type TaskActionConfirmation } from './taskActionAuthorization.js';

export function createTaskActionConfirmation(deps: {
  getSession(id: string): Session | undefined;
  t(key: string): string;
}) {
  return async (sessionId: string, tool: string, args: unknown, context?: TaskActionConfirmation, requestSignal?: AbortSignal): Promise<boolean> => {
    const session = deps.getSession(sessionId);
    if (!session || requestSignal?.aborted) return false;
    const controller = new AbortController();
    const unsubscribe = session.onStatusChange(status => { if (status !== 'active') controller.abort(); });
    const signal = requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal;
    const input = structuredClone(args) as Record<string, unknown>;
    const description = tool === 'set_task_teammate' && typeof input?.teammate_id === 'string' && input.teammate_id.trim()
      ? `${deps.t('taskActionConfirmation.once')}\n${deps.t('taskActionConfirmation.teammateHistoryAccess')}`
      : deps.t('taskActionConfirmation.once');
    const attachmentSummary = getConfirmationAttachments(args);
    const request: Extract<InteractionRequest, { kind: 'permission' }> = {
      kind: 'permission', requestId: randomUUID(), title: deps.t('taskActionConfirmation.title'),
      description,
      toolName: `mcp__${context?.server ?? 'cindy_helper'}__${tool}`, input,
      metadata: { hostOwnedConfirmation: 'task_action', ...(attachmentSummary ? { attachmentSummary } : {}) },
    };
    try {
      const result = await session.runHostInteraction(request,
        () => requestHostInteraction(session, request, signal));
      return !signal.aborted && result.kind === 'permission' && result.behavior === 'allow';
    } finally { unsubscribe(); }
  };
}
