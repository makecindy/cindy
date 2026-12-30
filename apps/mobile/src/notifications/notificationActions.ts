import {
  NOTIFY_ACTION_DETAIL_MAX_LENGTH,
  NOTIFY_ACTION_MAX_OPTIONS,
  NOTIFY_ACTION_OPTION_MAX_LENGTH,
  NOTIFY_ACTION_QUESTION_MAX_LENGTH,
  NOTIFY_BODY_MAX_LENGTH,
} from '@cindy/device-link';
import {
  answerKey,
  askAnswerError,
  buildAskUserQuestionDecision,
  describePermissionAction,
  permissionAlertOperation,
  permissionInput,
  permissionToolName,
  readRequestId,
  type PendingInteractionLike,
} from '@cindy/maker-shared/interaction';
import { reviewableQuestion, watchApprovalRequiresPhone, watchRequestIsCurrent } from '@/watch-voice/taskProjections';
import { buildPermissionDecision, resolveInteractionResilient } from '@/session/interactionModel';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { APPROVE_ACTION, DENY_ACTION, OPTION_ACTION_PREFIX, REPLY_ACTION } from './notificationActionIds';
import { parseNotificationResponseDeepLink } from './pushRegistrationModel';

const MAX_REQUEST_ID_LENGTH = 128;
const MAX_QUICK_ACTION_AGE_MS = 15 * 60_000;
const MAX_ID_LENGTH = 256;
export const MAX_NOTIFICATION_REPLY_LENGTH = 4000;

interface ActionTarget {
  sessionId: string;
  deviceId: string;
  route: string;
  title: string;
  alertKey: string;
  deliveredAtMs: number;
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
    shownBody: string;
    shownQuestion?: string;
    shownOptions: string[];
    shownDetails: string[];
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
  const devices = new URLSearchParams(match[2]).getAll('deviceId');
  if (devices.length !== 1) return null;
  const deviceId = devices[0]!;
  if (!sessionId || !deviceId || sessionId.length > MAX_ID_LENGTH || deviceId.length > MAX_ID_LENGTH
    || hasControlCharacter(sessionId) || hasControlCharacter(deviceId)) return null;
  return { sessionId, deviceId };
}

export function parseNotificationAction(response: unknown): NotificationActionRequest | 'invalid' | null {
  const value = record(response);
  const actionIdentifier = value?.actionIdentifier;
  const optionIndex = typeof actionIdentifier === 'string' && /^option:[0-7]$/.test(actionIdentifier)
    ? Number(actionIdentifier.slice(OPTION_ACTION_PREFIX.length)) : null;
  if (actionIdentifier !== APPROVE_ACTION && actionIdentifier !== DENY_ACTION && actionIdentifier !== REPLY_ACTION
    && optionIndex === null) return null;
  const route = parseNotificationResponseDeepLink(response);
  const ids = route ? sessionTarget(route) : null;
  if (!value || !route || !ids) return 'invalid';
  const notification = record(value.notification);
  const request = record(notification?.request);
  const content = record(request?.content);
  const date = notification?.date;
  if (typeof date !== 'number' || !Number.isFinite(date) || date <= 0) return 'invalid';
  const target: ActionTarget = {
    deliveredAtMs: date < 1e12 ? date * 1_000 : date,
    ...ids,
    route,
    title: typeof content?.title === 'string' ? content.title : '',
    alertKey: `${typeof request?.identifier === 'string' ? request.identifier : ''}@${String(notification?.date ?? '')}`,
  };
  const records = payloadRecords(value).filter((item) => item.action !== undefined || item.deepLink !== undefined);
  const action = record(records.find((item) => item.deepLink === route && record(item.action))?.action);
  if (!action || records.some((item) =>
    (item.deepLink !== undefined && item.deepLink !== route)
    || (item.action !== undefined && JSON.stringify(item.action) !== JSON.stringify(action)))) return 'invalid';
  const shownBody = typeof content?.body === 'string' ? content.body : '';
  const requestId = action?.requestId;
  const boundRequest = typeof requestId === 'string' && requestId.length > 0
    && requestId.length <= MAX_REQUEST_ID_LENGTH && !hasControlCharacter(requestId) ? requestId : null;
  const text = typeof value.userText === 'string' ? value.userText.trim() : '';
  if (action?.kind === 'question') {
    if (!boundRequest || !shownBody) return 'invalid';
    const shownOptions = action.options ?? [];
    const shownDetails = action.details ?? [];
    if (!Array.isArray(shownOptions) || !shownOptions.every((x) => typeof x === 'string' && x.trim())
      || !Array.isArray(shownDetails) || !shownDetails.every((x) => typeof x === 'string')
      || (action.question !== undefined && typeof action.question !== 'string')) return 'invalid';
    const shown = { shownBody, shownOptions, shownDetails, shownQuestion: action.question };
    if (optionIndex !== null) {
      const option = shownOptions[optionIndex];
      return typeof option === 'string' && option
        ? { ...target, ...shown, kind: 'question', requestId: boundRequest, answer: { option } } : 'invalid';
    }
    if (actionIdentifier !== REPLY_ACTION || !text || text.length > MAX_NOTIFICATION_REPLY_LENGTH) return 'invalid';
    return { ...target, ...shown, kind: 'question', requestId: boundRequest, answer: { text } };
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
    shownBody,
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

function truncateNotifyText(text: string, limit: number): string {
  let preview = '';
  for (const character of text) {
    if (preview.length + character.length > limit) break;
    preview += character;
  }
  return preview;
}

function notificationDecision(
  alert: Exclude<NotificationActionRequest, { kind: 'reply' }>,
  pending: readonly PendingInteractionLike[],
): Record<string, unknown> | null {
  const matches = pending.filter((item) => readRequestId(item) === alert.requestId);
  const item = matches[0];
  if (matches.length !== 1 || !item || item.retainedDraft || !watchRequestIsCurrent(item.request)) return null;
  const request = item.request;
  if (alert.kind === 'permission') {
    if (request.kind !== 'permission') return null;
    if (alert.decision === 'deny') return buildPermissionDecision('deny', { reason: 'User denied' });
    if (pending.length !== 1 || watchApprovalRequiresPhone(request)) return null;
    const operation = permissionAlertOperation(describePermissionAction(permissionToolName(request), permissionInput(request)));
    const newline = alert.shownBody.indexOf('\n');
    if (!operation || newline < 1 || alert.shownBody.slice(newline + 1) !== operation) return null;
    return buildPermissionDecision('allow');
  }
  const review = reviewableQuestion(request);
  if (!review) return null;
  const { question, labels, options } = review;
  const { answer, shownQuestion, shownBody, shownOptions, shownDetails } = alert;
  const text = question.question.trim();
  const full = [text, ...labels.map((label, index) => `${index + 1}. ${label}`)].join('\n');
  const body = truncateNotifyText(full, NOTIFY_BODY_MAX_LENGTH);
  const expectedQuestion = body.length < full.length ? truncateNotifyText(text, NOTIFY_ACTION_QUESTION_MAX_LENGTH) : undefined;
  if (shownQuestion !== expectedQuestion) return null;
  if (shownBody !== body) {
    const agentNetRetryCodePointLimits = [160, 140, 80];
    const characters = Array.from(body);
    if (!agentNetRetryCodePointLimits.some(limit => shownBody === characters.slice(0, limit).join(''))) return null;
  }
  const offered = labels.length > 0 && labels.length <= NOTIFY_ACTION_MAX_OPTIONS
    && labels.every((label) => label.length <= NOTIFY_ACTION_OPTION_MAX_LENGTH && !hasControlCharacter(label));
  if (!offered && question.answerConstraints?.choices) return null;
  if (JSON.stringify(offered ? labels : []) !== JSON.stringify(shownOptions)) return null;
  const details = options.map((option) => truncateNotifyText(option.description?.trim() ?? '', NOTIFY_ACTION_DETAIL_MAX_LENGTH));
  if (JSON.stringify(offered && details.some(Boolean) ? details : []) !== JSON.stringify(shownDetails)) return null;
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

export function notificationActionDeadline(request: NotificationActionRequest, until: number): number {
  return request.kind === 'reply' ? until : Math.min(until, request.deliveredAtMs + MAX_QUICK_ACTION_AGE_MS);
}

export async function performNotificationAction(
  request: NotificationActionRequest,
  maker: ActionMaker,
  opts: { until: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<NotificationActionOutcome> {
  const now = opts.now ?? Date.now;
  const until = notificationActionDeadline(request, opts.until);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const inTime = <T,>(call: () => Promise<T>): Promise<T> => (
    now() < until ? call() : Promise.reject(new Error('notification action deadline passed'))
  );
  const whenConnected = async <T,>(read: () => Promise<T>): Promise<T> => {
    for (;;) {
      try { return await inTime(read); } catch (error) {
        if (!notYetConnected(error) || now() + 500 >= until) throw error;
        await sleep(500);
      }
    }
  };
  try {
    if (request.kind !== 'reply') {
      if (request.deliveredAtMs > now() + 30_000 || now() - request.deliveredAtMs >= MAX_QUICK_ACTION_AGE_MS) return 'failed';
      const readPending = () => maker.getPendingInteractions(request.sessionId);
      const isWaiting = (pending: Awaited<ReturnType<typeof readPending>>) => pending
        .some(item => readRequestId(item) === request.requestId);
      const pending = await whenConnected(readPending);
      if (!isWaiting(pending)) return 'ended';
      const decision = notificationDecision(request, pending);
      if (!decision) return 'failed';
      let firstSend = true;
      try {
        await resolveInteractionResilient({
          resolveInteraction: async (id, value) => {
            const live = firstSend ? pending : await inTime(readPending);
            firstSend = false;
            if (JSON.stringify(notificationDecision(request, live)) !== JSON.stringify(value)) return { accepted: false };
            return inTime(() => maker.resolveInteraction(id, value));
          },
          getPendingInteractions: () => inTime(readPending),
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
