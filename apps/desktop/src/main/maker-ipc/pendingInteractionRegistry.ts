import type { InteractionDecision } from '@cindy/maker-core';
import type { PendingInteractionTimeoutEntry } from './interactionTimeout.js';
import type { PlanDecisionSource } from './sessionExecutionActions.js';

export interface PendingInteractionEntry extends PendingInteractionTimeoutEntry {
  persistId?: string;
  planDraft?: string;
  asyncReplyClientId?: string;
  deferredDecision?: InteractionDecision;
  deferredPlanSource?: PlanDecisionSource;
  questionTurn?: number;
  questionInstance?: string;
}

export const pendingInteractionResolvers = new Map<string, PendingInteractionEntry>();

export function attachSavedPlans<T extends { request: unknown; savedPlan?: string }>(
  items: T[],
  isRemoteInvoke: boolean,
): T[] {
  if (isRemoteInvoke) return items;
  return items.map((item) => {
    const { requestId } = item.request as { requestId: string };
    const savedPlan = pendingInteractionResolvers.get(requestId)?.planDraft;
    return savedPlan === undefined ? item : { ...item, savedPlan };
  });
}

export function hasCurrentPendingChoice(sessionId: string, session: {
  instanceId: string;
  isTurnRunning(): boolean;
  getTurnGeneration(): number;
} | undefined): boolean {
  if (!session) return false;
  for (const entry of pendingInteractionResolvers.values()) {
    if (entry.sessionId === sessionId && entry.kind === 'ask_user_question' && !entry.migrated
      && entry.questionInstance === session.instanceId
      && (!session.isTurnRunning() || entry.questionTurn === session.getTurnGeneration())) return true;
  }
  return false;
}
