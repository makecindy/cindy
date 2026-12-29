import type { InteractionDecision } from '@cindy/maker-core';
import type { PendingInteractionTimeoutEntry } from './interactionTimeout.js';
import type { PlanDecisionSource } from './sessionExecutionActions.js';

export interface PendingInteractionEntry extends PendingInteractionTimeoutEntry {
  persistId?: string;
  asyncReplyClientId?: string;
  deferredDecision?: InteractionDecision;
  deferredPlanSource?: PlanDecisionSource;
  questionTurn?: number;
  questionInstance?: string;
}

export const pendingInteractionResolvers = new Map<string, PendingInteractionEntry>();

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
