import type { Session } from '@cindy/maker-core';
import type { createInputQueue } from '../agent/input-queue.mjs';
import {
  createHostAsyncQuestionController,
  type HostAsyncQuestionPendingEntry,
  type HostAsyncQuestionPorts,
} from '../agent/asyncUserQuestionsCore.js';

export interface WireAsyncUserQuestionsInput {
  isReady(): boolean;
  isBoundaryPending(): boolean;
  getInputQueue(): ReturnType<typeof createInputQueue>;
  getSession(id: string): Session | undefined;
  interactionBroker: {
    getPending(requestId: string): HostAsyncQuestionPendingEntry | undefined;
    respond(
      sessionId: string,
      requestId: string,
      decision: unknown,
      options?: { replyClientId?: string; allowPersistedAttachments?: boolean; force?: boolean },
    ): boolean;
    reconcilePendingAsyncQuestionNotPending(sessionId: string, requestId: string): boolean;
  };
  noteUserAnswer?: (sessionId: string, clientId: string) => void;
  attachments: NonNullable<HostAsyncQuestionPorts['attachments']>;
}

export function wireAsyncUserQuestions(input: WireAsyncUserQuestionsInput) {
  return createHostAsyncQuestionController({
    isCurrent: () => input.isReady() && !input.isBoundaryPending(),
    isBoundaryPending: input.isBoundaryPending,
    isProfileHeld: () => input.getInputQueue().isHeldForDesktop(),
    getSession: input.getSession,
    isExecutionPaused: id => input.getInputQueue().isExecutionPaused(id),
    isPausedForUncertainDelivery: id => input.getInputQueue().isPausedForUncertainDelivery(id),
    getProjection: id => input.getInputQueue().projection(id),
    steer: (id, item, control) => input.getInputQueue().steer(id, item, control),
    enqueue: (id, item) => input.getInputQueue().enqueue(id, item),
    resume: id => input.getInputQueue().resume(id),
    getPending: requestId => input.interactionBroker.getPending(requestId),
    settleInteraction: (sessionId, requestId, decision, replyClientId) =>
      input.interactionBroker.respond(sessionId, requestId, decision, { replyClientId, allowPersistedAttachments: true, force: true }),
    reconcilePending: (sessionId, requestId) =>
      input.interactionBroker.reconcilePendingAsyncQuestionNotPending(sessionId, requestId),
    reconcileHistory: (sessionId, requestId) =>
      input.getInputQueue().reconcileAsyncQuestionNotPending(sessionId, requestId),
    noteUserAnswer: input.noteUserAnswer,
    attachments: input.attachments,
  });
}
