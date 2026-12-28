import type { AskUserQuestionItem, InteractionDecision } from '@cindy/maker-core';
import type { SharedPermission } from '../../maker-ipc/sharedPermission';
import type { MigratedDecisionResolver } from '../../maker-ipc/sessionExecutionActions';
import type { IMCardActionEvent, InteractiveCardSpec } from '@cindy/im';

import {
  attributeImQuestion, buildAskNoAnswerDecision,
  buildPermissionDenyDecision,
  buildPlanDenyDecision,
  type SessionPermissionRequest,
} from './interactionCardModel';

export type PermissionCardContent = Pick<InteractiveCardSpec, 'title' | 'body' | 'verbatim'>;

interface PendingEntry {
  sharedPermission?: SharedPermission;
  owner?: symbol;
  resolve: MigratedDecisionResolver;
  reject: (err: Error) => void;
  messageId: string;
  kind: InteractionDecision['kind'];
  permissionRequest?: SessionPermissionRequest;
  permissionCard?: PermissionCardContent;
  askQuestions?: AskUserQuestionItem[];
  askSelections?: Map<number, Set<number>>;
}

const pending = new Map<string, PendingEntry>();

export function registerPending(
  requestId: string,
  kind: InteractionDecision['kind'],
  messageId: string,
  extras?: {
    sharedPermission?: SharedPermission;
    owner?: symbol;
    permissionRequest?: SessionPermissionRequest;
    permissionCard?: PermissionCardContent;
    askQuestions?: AskUserQuestionItem[];
    askSelections?: Map<number, Set<number>>;
  },
): Promise<InteractionDecision> {
  return new Promise<InteractionDecision>((resolve, reject) => {
    try {
      registerPendingExternal(requestId, kind, messageId, resolve, reject, extras);
    } catch (err) {
      reject(err as Error);
    }
  });
}

export function registerPendingExternal(
  requestId: string,
  kind: InteractionDecision['kind'],
  messageId: string,
  resolve: MigratedDecisionResolver,
  reject: (err: Error) => void,
  extras?: {
    sharedPermission?: SharedPermission;
    owner?: symbol;
    permissionRequest?: SessionPermissionRequest;
    permissionCard?: PermissionCardContent;
    askQuestions?: AskUserQuestionItem[];
    askSelections?: Map<number, Set<number>>;
  },
): void {
  if (pending.has(requestId)) {
    throw new Error(`pending interaction already exists for requestId=${requestId}`);
  }
  pending.set(requestId, {
    sharedPermission: extras?.sharedPermission,
    resolve,
    reject,
    messageId,
    kind,
    owner: extras?.owner,
    permissionRequest: extras?.permissionRequest,
    permissionCard: extras?.permissionCard,
    askQuestions: extras?.askQuestions,
    askSelections: extras?.askSelections,
  });
}

export function lookupPending(requestId: string): PendingEntry | null {
  return pending.get(requestId) ?? null;
}

export function resolvePending(
  requestId: string,
  decision: InteractionDecision,
  press?: Pick<IMCardActionEvent, 'actorIsOwner'>,
): { messageId: string; permissionCard?: PermissionCardContent; shared?: boolean } | null {
  const entry = pending.get(requestId);
  if (!entry) return null;
  if (entry.sharedPermission) {
    if (!entry.sharedPermission.decide(decision)) return null;
    return { messageId: entry.messageId, shared: true };
  }
  pending.delete(requestId);
  if (entry.kind === 'plan_review' && decision.kind === 'plan_review' && press?.actorIsOwner === true) entry.resolve(decision, 'user');
  else entry.resolve(attributeImQuestion(decision, press?.actorIsOwner));
  return { messageId: entry.messageId, permissionCard: entry.permissionCard };
}

export function cancelPending(requestId: string, reason: string): { messageId: string } | null {
  const entry = pending.get(requestId);
  if (!entry) return null;
  if (entry.sharedPermission) {
    entry.sharedPermission.settle(buildPermissionDenyDecision(reason));
    return null;
  }
  pending.delete(requestId);
  if (entry.kind === 'ask_user_question') {
    entry.resolve(buildAskNoAnswerDecision());
  } else if (entry.kind === 'plan_review') {
    entry.resolve(buildPlanDenyDecision(reason), 'system');
  } else {
    entry.resolve(buildPermissionDenyDecision(reason));
  }
  return { messageId: entry.messageId };
}

export function forgetSharedPending(requestId: string, permission: SharedPermission): void {
  if (pending.get(requestId)?.sharedPermission === permission) pending.delete(requestId);
}

export function rejectAllPending(
  reason: string,
  owner?: symbol,
): Array<{ requestId: string; messageId: string }> {
  const entries = [...pending].filter(([, entry]) => owner === undefined || entry.owner === owner);
  for (const [requestId] of entries) pending.delete(requestId);
  for (const [, entry] of entries) entry.reject(new Error(reason));
  return entries.filter(([, entry]) => !entry.sharedPermission)
    .map(([requestId, entry]) => ({ requestId, messageId: entry.messageId }));
}

export function getPendingCount(): number {
  return pending.size;
}
