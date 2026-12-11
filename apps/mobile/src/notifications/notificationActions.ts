import {
  answerKey,
  askAnswerError,
  askQuestionOptions,
  buildAskUserQuestionDecision,
  describePermissionAction,
  normalizeAskQuestions,
  permissionAlertOperation,
  permissionInput,
  permissionRiskSummary,
  permissionToolName,
  readRequestId,
} from '@cindy/maker-shared/interaction';
import { buildPermissionDecision, resolveInteractionResilient } from '@/session/interactionModel';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { APPROVE_ACTION, DENY_ACTION, OPTION_ACTION_PREFIX, REPLY_ACTION } from './notificationActionIds';
import { parseNotificationResponseDeepLink } from './pushRegistrationModel';

const MAX_REQUEST_ID_LENGTH = 128;
const MAX_ID_LENGTH = 256;
export const MAX_NOTIFICATION_REPLY_LENGTH = 4000;

interface ActionTarget {
  sessionId: string;
  deviceId: string;
  route: string;
  title: string;
  alertKey: string;
}

export type NotificationActionRequest =
  | (ActionTarget & {
    kind: 'permission';
    decision: 'allow' | 'deny';
    requestId: string;
    shownBody: string;
  })
  | (ActionTarget & {
    kind: 'question';
    requestId: string;
    answer: { option: string } | { text: string };
  })
  | (ActionTarget & { kind: 'reply'; text: string });

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function hasControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function payloadRecords(response: Record<string, unknown>): Record<string, unknown>[] {
  const request = record(record(response.notification)?.request);
  const roots = [record(record(request?.content)?.data), record(record(request?.trigger)?.payload)];
  return roots.flatMap(root => [root, record(root?.body), record(root?.data)])
    .filter((item): item is Record<string, unknown> => item !== null);
}

function sessionTarget(route: string): { sessionId: string; deviceId: string } | null {
  const match = /^\/sessions\/([^/?#]+)\?([^#]*)$/.exec(route);
  if (!match) return null;
  let sessionId: string;
  try { sessionId = decodeURIComponent(match[1]!); } catch { return null; }
  const deviceId = new URLSearchParams(match[2]).get('deviceId') ?? '';
  if (!sessionId || !deviceId || sessionId.length > MAX_ID_LENGTH || deviceId.length > MAX_ID_LENGTH
    || hasControlCharacter(sessionId) || hasControlCharacter(deviceId)) return null;
  return { sessionId, deviceId };
}

export function parseNotificationAction(response: unknown): NotificationActionRequest | 'invalid' | null {
  const value = record(response);
  const actionIdentifier = value?.actionIdentifier;
  const optionIndex = typeof actionIdentifier === 'string' && /^option:\d{1,2}$/.test(actionIdentifier)
    ? Number(actionIdentifier.slice(OPTION_ACTION_PREFIX.length)) : null;
  if (actionIdentifier !== APPROVE_ACTION && actionIdentifier !== DENY_ACTION && actionIdentifier !== REPLY_ACTION
    && optionIndex === null) return null;
  const route = parseNotificationResponseDeepLink(response);
  const ids = route ? sessionTarget(route) : null;
  if (!value || !route || !ids) return 'invalid';
  const notification = record(value.notification);
  const request = record(notification?.request);
  const content = record(request?.content);
  const target: ActionTarget = {
    ...ids,
    route,
    title: typeof content?.title === 'string' ? content.title : '',
    alertKey: `${typeof request?.identifier === 'string' ? request.identifier : ''}@${String(notification?.date ?? '')}`,
  };
  const action = payloadRecords(value).map(item => record(item.action)).find(item => item !== null) ?? null;
  const requestId = action?.requestId;
  const boundRequest = typeof requestId === 'string' && requestId.length > 0
    && requestId.length <= MAX_REQUEST_ID_LENGTH && !hasControlCharacter(requestId) ? requestId : null;
  const text = typeof value.userText === 'string' ? value.userText.trim() : '';
  if (action?.kind === 'question') {
    if (!boundRequest) return 'invalid';
    if (optionIndex !== null) {
      const option = Array.isArray(action.options) ? action.options[optionIndex] : undefined;
      return typeof option === 'string' && option
        ? { ...target, kind: 'question', requestId: boundRequest, answer: { option } } : 'invalid';
    }
    if (actionIdentifier !== REPLY_ACTION || !text || text.length > MAX_NOTIFICATION_REPLY_LENGTH) return 'invalid';
    return { ...target, kind: 'question', requestId: boundRequest, answer: { text } };
  }
  if (optionIndex !== null) return 'invalid';
  if (actionIdentifier === REPLY_ACTION) {
    if (action?.kind !== 'reply' || !text || text.length > MAX_NOTIFICATION_REPLY_LENGTH) return 'invalid';
    return { ...target, kind: 'reply', text };
  }
  if (action?.kind !== 'permission' || !boundRequest) return 'invalid';
  return {
    ...target,
    kind: 'permission',
    decision: actionIdentifier === APPROVE_ACTION ? 'allow' : 'deny',
    requestId: boundRequest,
    shownBody: typeof content?.body === 'string' ? content.body : '',
  };
}

export type NotificationActionOutcome = 'sent' | 'ended' | 'failed';

type ActionMaker = Pick<MobileMakerTransport, 'resolveInteraction' | 'getPendingInteractions' | 'getSession'> & {
  input: Pick<MobileMakerTransport['input'], 'enqueue'>;
};

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

function notYetConnected(error: unknown): boolean {
  return ['NOT_CONNECTED', 'BACKPRESSURE', 'DEVICE_OFFLINE'].includes(errorCode(error));
}

function allowableFromAlert(
  pending: readonly { request: Record<string, unknown> }[],
  requestId: string,
  shownBody: string,
): boolean {
  if (pending.length !== 1) return false;
  const request = pending[0]!.request;
  if (request.kind !== 'permission' || request.requestId !== requestId) return false;
  if (permissionRiskSummary(request)) return false;
  const action = describePermissionAction(permissionToolName(request), permissionInput(request));
  if (action.kind === 'tool' || action.kind === 'mcp') return false;
  if (action.kind === 'plugin' && !action.subject) return false;
  const operation = permissionAlertOperation(action);
  return operation.length > 0 && shownBody.endsWith(`\n${operation}`);
}

function questionAnswer(
  pending: readonly { request: Record<string, unknown> }[],
  requestId: string,
  answer: { option: string } | { text: string },
): Record<string, unknown> | null {
  const item = pending.find(entry => entry.request.requestId === requestId);
  if (!item || item.request.kind !== 'ask_user_question' || item.request.delivery === 'async') return null;
  const questions = normalizeAskQuestions(item.request.questions);
  const question = questions[0];
  if (questions.length !== 1 || !question || question.multiSelect) return null;
  const labels = askQuestionOptions(question).map(option => option.label);
  let value: string;
  if ('option' in answer) {
    if (!labels.includes(answer.option)) return null;
    value = answer.option;
  } else {
    const typed = answer.text;
    const numbered = /^\d{1,2}$/.test(typed) ? labels[Number(typed) - 1] : undefined;
    const named = labels.find(label => label.toLowerCase() === typed.toLowerCase());
    value = numbered ?? named ?? typed;
  }
  return askAnswerError(question, value) ? null : buildAskUserQuestionDecision({ [answerKey(question)]: value });
}

export async function performNotificationAction(
  request: NotificationActionRequest,
  maker: ActionMaker,
  opts: { until: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<NotificationActionOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const inTime = <T,>(call: () => Promise<T>): Promise<T> => (
    now() < opts.until ? call() : Promise.reject(new Error('notification action deadline passed'))
  );
  const whenConnected = async <T,>(read: () => Promise<T>): Promise<T> => {
    for (;;) {
      try { return await inTime(read); } catch (error) {
        if (!notYetConnected(error) || now() + 500 >= opts.until) throw error;
        await sleep(500);
      }
    }
  };
  try {
    if (request.kind === 'permission') {
      const readPending = () => maker.getPendingInteractions(request.sessionId);
      const isWaiting = (pending: Awaited<ReturnType<typeof readPending>>) => pending
        .some(item => readRequestId(item) === request.requestId && item.request?.kind === 'permission');
      const pending = await whenConnected(readPending);
      if (!isWaiting(pending)) return 'ended';
      if (request.decision === 'allow' && !allowableFromAlert(pending, request.requestId, request.shownBody)) return 'failed';
      const decision = request.decision === 'allow'
        ? buildPermissionDecision('allow')
        : buildPermissionDecision('deny', { reason: 'User denied' });
      try {
        await resolveInteractionResilient({
          resolveInteraction: (id, value) => inTime(() => maker.resolveInteraction(id, value)),
          getPendingInteractions: sessionId => inTime(() => maker.getPendingInteractions(sessionId)),
        }, request.sessionId, request.requestId, decision, { sleep });
        return 'sent';
      } catch {
        return isWaiting(await inTime(readPending)) ? 'failed' : 'ended';
      }
    }
    if (request.kind === 'question') {
      const readPending = () => maker.getPendingInteractions(request.sessionId);
      const isWaiting = (pending: Awaited<ReturnType<typeof readPending>>) => pending
        .some(item => readRequestId(item) === request.requestId);
      const pending = await whenConnected(readPending);
      if (!isWaiting(pending)) return 'ended';
      const decision = questionAnswer(pending, request.requestId, request.answer);
      if (!decision) return 'failed';
      try {
        await resolveInteractionResilient({
          resolveInteraction: (id, value) => inTime(() => maker.resolveInteraction(id, value)),
          getPendingInteractions: sessionId => inTime(() => maker.getPendingInteractions(sessionId)),
        }, request.sessionId, request.requestId, decision, { sleep });
        return 'sent';
      } catch {
        return isWaiting(await inTime(readPending)) ? 'failed' : 'ended';
      }
    }
    const session = await whenConnected(() => maker.getSession(request.sessionId));
    if (!session?.workingDir) return 'failed';
    const item = buildQueuedTextMessage(session, request.text, new Date(now()), `notification-reply:${request.alertKey}`);
    await inTime(() => maker.input.enqueue(request.sessionId, item, { sendAtMs: now() }));
    return 'sent';
  } catch {
    return 'failed';
  }
}
