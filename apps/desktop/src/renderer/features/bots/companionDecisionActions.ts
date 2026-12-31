import { answerKey, encodeSingleSelectAnswer } from '@cindy/maker-shared/interaction';
import type { NavigateFunction } from 'react-router-dom';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { orcaWorkerSessionRoute, resolveSessionRoute, standardSessionRoute } from '@/lib/orcaSessionIdentity';
import { remoteBotRouteForSession } from './botSessionOwners';
import { beginDecisionSubmission, finishDecisionSubmission, getDecisionSubmission } from './companionDecisionStore';
import type { CompanionDecision } from './companionDecisions';
import type { RemoteBot } from './remoteBotRoster';

export function sessionRunsOn(sessionId: string, deviceId: string | null): boolean {
  return (remoteProjectsStore.getSessionDeviceId(sessionId) ?? null) === deviceId;
}

export function isDecisionSourceOffline(deviceId: string | null): boolean {
  return deviceId !== null && remoteProjectsStore.getDeviceList().some((device) =>
    device.deviceId === deviceId && device.connected === false);
}

function canReach(decision: CompanionDecision): boolean {
  return sessionRunsOn(decision.contentSessionId, decision.deviceId) && !isDecisionSourceOffline(decision.deviceId);
}

export function answerDecisionQuestion(
  decision: Extract<CompanionDecision, { kind: 'question' }>,
  label: string,
  condition: string,
): boolean {
  const note = condition.trim();
  const answer = encodeSingleSelectAnswer(label, note);
  const summary = [label, note].filter(Boolean).join(' · ');
  if (!answer || !canReach(decision) || !beginDecisionSubmission(decision, { kind: 'text', text: summary })) return false;
  const attempt = getDecisionSubmission(decision.key);
  makerChatStore.answerUserQuestion(
    decision.contentSessionId,
    decision.requestId,
    { [answerKey(decision.question)]: answer },
    { onOutcome: (outcome) => finishDecisionSubmission(decision.key, outcome, attempt) },
  );
  return true;
}

export function answerDecisionPermission(
  decision: Extract<CompanionDecision, { kind: 'permission' }>,
  allow: boolean,
): boolean {
  if (!canReach(decision) || !beginDecisionSubmission(decision, { kind: allow ? 'allow' : 'deny' })) return false;
  const attempt = getDecisionSubmission(decision.key);
  makerChatStore.respondToPermission(
    decision.contentSessionId,
    allow
      ? { behavior: 'allow' }
      : { behavior: 'deny', message: 'User denied', decisionClassification: 'user_reject' },
    {
      requestId: decision.requestId,
      queued: true,
      onOutcome: (outcome) => finishDecisionSubmission(decision.key, outcome, attempt),
    },
  );
  return true;
}

export function rememberDecisionCondition(
  decision: Extract<CompanionDecision, { kind: 'question' }>,
  condition: string,
): void {
  const { contentSessionId, requestId } = decision;
  const current = makerChatStore.peekPendingInteractions(contentSessionId)?.pendingAskUser;
  if (current?.requestId !== requestId || !canReach(decision)) return;
  makerChatStore.setAskUserDraft(contentSessionId, {
    requestId,
    currentIndex: 0,
    answers: {},
    ...makerChatStore.peekQuestionDraft(contentSessionId, requestId),
    customInput: condition,
    showCustomInput: condition.length > 0,
    started: true,
  });
}

export function readDecisionCondition(decision: Extract<CompanionDecision, { kind: 'question' }>): string {
  return makerChatStore.peekQuestionDraft(decision.contentSessionId, decision.requestId)?.customInput ?? '';
}

export async function openDecisionTopic(
  decision: CompanionDecision,
  remoteBots: readonly RemoteBot[],
  navigate: NavigateFunction,
): Promise<void> {
  const { lead } = decision;
  if (lead) {
    const search = lead.deviceId ? new URLSearchParams({ device: lead.deviceId }).toString() : '';
    navigate(orcaWorkerSessionRoute(lead.sessionId, decision.sessionId, search));
    return;
  }
  const { deviceId, sessionId } = decision;
  if (deviceId) {
    const companionRoute = remoteBotRouteForSession(remoteBots.filter((bot) => bot.deviceId === deviceId), sessionId)?.route;
    navigate(companionRoute ?? standardSessionRoute(sessionId, deviceId));
    return;
  }
  navigate(await resolveSessionRoute(sessionId));
}
