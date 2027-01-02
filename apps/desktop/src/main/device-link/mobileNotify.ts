import type { NotificationAvatar } from '../notificationAvatar.js';
import { createHash, randomUUID } from 'node:crypto';
import { notificationPreview, truncateNotificationText } from '../notificationPreview.js';
import {
  NOTIFY_ACTION_DETAIL_MAX_LENGTH,
  NOTIFY_ACTION_MAX_OPTIONS,
  NOTIFY_ACTION_OPTION_MAX_LENGTH,
  NOTIFY_ACTION_QUESTION_MAX_LENGTH,
  NOTIFY_ACTION_REQUEST_ID_MAX_LENGTH,
  NOTIFY_BODY_MAX_LENGTH,
  NOTIFY_DEEP_LINK_MAX_LENGTH,
  NOTIFY_TITLE_MAX_LENGTH,
  type NotifyCategory,
  type NotifyPayload,
  type NotifySender,
} from '@cindy/device-link';
import {
  askQuestionOptions,
  describePermissionAction,
  normalizeAskQuestions,
  permissionAlertOperation,
  permissionInput,
  permissionRiskSummary,
  permissionToolName,
  type InteractionRequestLike,
} from '@cindy/maker-shared/interaction';

export type MobileSessionEventKind = 'done' | 'error' | 'needs-reply';

export function shouldSuppressForActivity(
  kind: MobileSessionEventKind,
  activity: { phase?: string; attention?: boolean } | undefined,
  attentionExempt = false,
): boolean {
  if (!activity || attentionExempt) return false;
  return kind === 'needs-reply'
    ? activity.phase !== 'needs-interaction'
    : !activity.attention;
}

const CATEGORY_BY_KIND: Record<MobileSessionEventKind, NotifyCategory> = {
  done: 'session-done',
  error: 'session-error',
  'needs-reply': 'session-needs-reply',
};

export type PermissionAlertQuestion = 'command' | 'file-read' | 'file-write' | 'browser' | 'plugin';

export interface PermissionAlert {
  requestId: string;
  body: string;
}

export function buildPermissionAlert(
  request: InteractionRequestLike,
  question: (kind: PermissionAlertQuestion, plugin?: string) => string,
): PermissionAlert | undefined {
  const requestId = usableRequestId(request);
  if (request.kind !== 'permission' || !requestId) return undefined;
  if (permissionRiskSummary(request)) return undefined;
  const action = describePermissionAction(permissionToolName(request), permissionInput(request));
  if (action.kind === 'tool' || action.kind === 'mcp') return undefined;
  if (action.kind === 'plugin' && !action.subject) return undefined;
  const operation = permissionAlertOperation(action);
  if (!operation) return undefined;
  const body = `${question(action.kind, action.subject)}\n${operation}`;
  return body.length <= NOTIFY_BODY_MAX_LENGTH ? { requestId, body } : undefined;
}

export interface QuestionAlert {
  requestId: string;
  body: string;
  options?: string[];
  details?: string[];
  question?: string;
}

function usableRequestId(request: InteractionRequestLike): string | undefined {
  const requestId = typeof request.requestId === 'string' ? request.requestId : '';
  return requestId && requestId.length <= NOTIFY_ACTION_REQUEST_ID_MAX_LENGTH && !/[\u0000-\u001f\u007f]/.test(requestId)
    ? requestId : undefined;
}

export function buildQuestionAlert(request: InteractionRequestLike): QuestionAlert | undefined {
  const requestId = usableRequestId(request);
  if (request.kind !== 'ask_user_question' || !requestId || request.delivery === 'async') return undefined;
  const questions = normalizeAskQuestions(request.questions);
  const question = questions[0];
  if (questions.length !== 1 || !question || question.multiSelect) return undefined;
  const choices = askQuestionOptions(question);
  const offered = choices.length > 0 && choices.length <= NOTIFY_ACTION_MAX_OPTIONS
    && choices.every(choice => choice.label.length <= NOTIFY_ACTION_OPTION_MAX_LENGTH && !/[\u0000-\u001f\u007f]/.test(choice.label));
  if (question.answerConstraints?.choices && !offered) return undefined;
  const text = question.question.trim();
  const full = [text, ...choices.map((choice, index) => `${index + 1}. ${choice.label}`)].join('\n');
  const body = truncateNotificationText(full, NOTIFY_BODY_MAX_LENGTH);
  const details = choices.map(choice => truncateNotificationText(choice.description?.trim() ?? '', NOTIFY_ACTION_DETAIL_MAX_LENGTH));
  return {
    requestId,
    body,
    ...(offered ? { options: choices.map(choice => choice.label) } : {}),
    ...(offered && details.some(Boolean) ? { details } : {}),
    ...(body.length < full.length ? { question: truncateNotificationText(text, NOTIFY_ACTION_QUESTION_MAX_LENGTH) } : {}),
  };
}

interface TeammateSenderOptions {
  teammateBotId?: string;
  teammateAvatar?: NotificationAvatar;
  avatarOwner?: string;
  avatarTransport?: 'agent-net' | 'device-link' | 'daemon';
}

function teammateSender(deviceId: string, opts: TeammateSenderOptions): NotifySender | undefined {
  if (!opts.teammateBotId) return undefined;
  const id = createHash('sha256').update(`${deviceId}:bot:${opts.teammateBotId}`).digest('hex');
  const source = opts.teammateAvatar;
  if (!source) return { id };
  const { kind, value, compactValue, mediaVersion } = source;
  const avatarKey = opts.avatarTransport === 'agent-net' && kind === 'jpeg' && mediaVersion && opts.avatarOwner
    ? createHash('sha256').update(JSON.stringify([opts.avatarOwner, deviceId, mediaVersion])).digest('hex').slice(0, 32)
    : undefined;
  const compact = opts.avatarTransport === 'agent-net' || opts.avatarTransport === 'daemon';
  return {
    id,
    ...(avatarKey ? { avatarKey } : {}),
    avatar: { kind, value: compact && compactValue ? compactValue : value },
  };
}

export function buildSessionNotifyPayload(opts: TeammateSenderOptions & {
  sessionId: string;
  title: string;
  kind: MobileSessionEventKind;
  selfDeviceId: string;
  targetDeviceId?: string;
  fallbackBody: string;
  imageFallback?: string;
  detail?: string;
  linkToTeammate?: boolean;
  threadRoot?: { rootSessionId: string; rootClientId: string };
  permission?: PermissionAlert;
  question?: QuestionAlert;
  reply?: boolean;
}): NotifyPayload {
  const safeTitle = truncateNotificationText(opts.title.trim() || opts.sessionId.slice(0, 8), NOTIFY_TITLE_MAX_LENGTH);
  const detail = opts.detail ? notificationPreview(opts.detail, NOTIFY_BODY_MAX_LENGTH, opts.imageFallback) : '';
  const targetDeviceId = opts.targetDeviceId ?? opts.selfDeviceId;
  const permission = opts.kind === 'needs-reply' ? opts.permission : undefined;
  const question = opts.kind === 'needs-reply' && !permission ? opts.question : undefined;
  const sender = teammateSender(targetDeviceId, opts);
  return {
    category: CATEGORY_BY_KIND[opts.kind],
    title: safeTitle,
    body: permission?.body ?? question?.body ?? (detail || truncateNotificationText(opts.fallbackBody, NOTIFY_BODY_MAX_LENGTH)),
    deepLink: sessionDeepLink(opts.sessionId, targetDeviceId,
      opts.linkToTeammate === false && !opts.threadRoot ? undefined : opts.teammateBotId, opts.threadRoot),
    ...(permission ? { action: { kind: 'permission' as const, requestId: permission.requestId } }
      : question ? { action: {
        kind: 'question' as const,
        requestId: question.requestId,
        ...(question.options ? { options: question.options } : {}),
        ...(question.details ? { details: question.details } : {}),
        ...(question.question ? { question: question.question } : {}),
      } }
      : opts.reply ? { action: { kind: 'reply' as const } } : {}),
    ...(sender ? { sender } : {}),
    collapseId: createHash('sha256')
      .update(`${targetDeviceId}:${opts.sessionId}`)
      .digest('hex')
      .slice(0, 32),
  };
}

export function buildBotGroupNotifyPayload(opts: TeammateSenderOptions & {
  groupId: string;
  title: string;
  body: string;
  selfDeviceId: string;
  eventId: string;
}): NotifyPayload {
  const title = truncateNotificationText(opts.title.trim() || opts.groupId.slice(0, 8), NOTIFY_TITLE_MAX_LENGTH);
  const sender = teammateSender(opts.selfDeviceId, opts);
  return {
    category: 'session-needs-reply',
    notificationId: mobileNotificationIdentity(opts.selfDeviceId, `bot-group:${opts.groupId}`, 'needs-reply', opts.eventId),
    title,
    body: notificationPreview(opts.body, NOTIFY_BODY_MAX_LENGTH),
    deepLink: `/companions/groups/${encodeURIComponent(opts.groupId)}?deviceId=${encodeURIComponent(opts.selfDeviceId)}`
      .slice(0, NOTIFY_DEEP_LINK_MAX_LENGTH),
    ...(sender ? { sender } : {}),
    collapseId: createHash('sha256')
      .update(`${opts.selfDeviceId}:bot-group:${opts.groupId}`)
      .digest('hex')
      .slice(0, 32),
  };
}

function sessionDeepLink(
  sessionId: string,
  deviceId: string,
  teammateBotId?: string,
  threadRoot?: { rootSessionId: string; rootClientId: string },
): string {
  const base = `/sessions/${encodeURIComponent(sessionId)}?deviceId=${encodeURIComponent(deviceId)}`;
  if (!teammateBotId) return base;
  const teammate = `${base}&resourceCollectionId=teammates&resourceId=${encodeURIComponent(teammateBotId)}&resourceKind=bot${threadRoot
    ? `&resourceThreadRootSessionId=${encodeURIComponent(threadRoot.rootSessionId)}&resourceThreadRootClientId=${encodeURIComponent(threadRoot.rootClientId)}` : ''}`;
  return teammate.length <= NOTIFY_DEEP_LINK_MAX_LENGTH ? teammate : base;
}

export class MobileNotifyDeduper {
  private static readonly MAX_TRACKED_KEYS = 2048;
  private readonly lastEvent = new Map<string, string>();
  private readonly lastSentAt = new Map<string, number>();
  private readonly lastAnonymousSentAt = new Map<string, number>();

  constructor(private readonly windowMs = 5_000) {}

  private remember<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > MobileNotifyDeduper.MAX_TRACKED_KEYS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  shouldSend(sessionId: string, kind: MobileSessionEventKind, now = Date.now(), eventId?: string): boolean {
    const key = `${sessionId}:${kind}`;
    if (eventId) {
      if (this.lastEvent.get(key) === eventId) return false;
      const anonymousAt = this.lastAnonymousSentAt.get(key);
      if (anonymousAt !== undefined) {
        const endedAt = /^turn:\d+:(\d+)(?::signal-\d+)?$/.exec(eventId)?.[1];
        if (endedAt ? Number(endedAt) <= anonymousAt : now - anonymousAt < this.windowMs) {
          this.remember(this.lastEvent, key, eventId);
          return false;
        }
      }
      return true;
    }
    const last = this.lastSentAt.get(key);
    return last === undefined || now - last >= this.windowMs;
  }

  recordSent(sessionId: string, kind: MobileSessionEventKind, now = Date.now(), eventId?: string): void {
    const key = `${sessionId}:${kind}`;
    this.remember(this.lastSentAt, key, now);
    if (eventId) {
      this.remember(this.lastEvent, key, eventId);
    } else {
      this.remember(this.lastAnonymousSentAt, key, now);
    }
    this.sweep(now);
  }

  private sweep(now: number): void {
    for (const [key, at] of this.lastSentAt) {
      if (now - at >= this.windowMs) this.lastSentAt.delete(key);
    }
  }
}

export function mobileNotificationIdentity(deviceId: string, sessionId: string, kind: MobileSessionEventKind, eventId?: string): string {
  if (!eventId) return randomUUID();
  const hash = createHash('sha256').update(JSON.stringify([deviceId, sessionId, kind, eventId])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
