import { queuedAsyncQuestionReplyRequestId } from '@cindy/maker-shared/interaction';
import { readMessageSender } from '@cindy/maker-shared/message-sender';
import {
  isHookSchedulerOrigin,
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  readMessageSourcePlugin,
  sanitizeSourceName,
} from '@cindy/maker-shared/message-source';
import { classifySyncErrorCode } from '../debug/syncErrorCode';
import type { MyQuestion } from './myQuestions';

export interface MobileNavIndexCursor {
  createdAt: number;
  rowid: number;
}

export interface MobileNavIndexPageOptions {
  limit?: number;
  before?: MobileNavIndexCursor | null;
  clearedAtMs?: number | null;
}

export interface MobileNavIndexEntry {
  id: string;
  sender: {
    createdAt?: string;
    automationOrigin?: unknown;
    sourcePlugin?: unknown;
    hookSource?: unknown;
    sharedAuthorName?: string;
  };
  orcaSource?: 'lead' | 'worker';
  isOwn: boolean;
  isAnswer?: boolean;
  answerRequestId?: string;
  responderName?: string;
  preview: string;
  attachmentsOnly?: number;
  attachmentKind?: 'image' | 'file';
  answerExcerpt?: string;
}

export interface MobileNavIndexPageResult {
  entries: MobileNavIndexEntry[];
  hasMore: boolean;
  nextCursor: MobileNavIndexCursor | null;
  clearedAtMs: number | null;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const stringOrUndefined = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

function isNavIndexEntry(value: unknown): value is MobileNavIndexEntry {
  const entry = record(value);
  const sender = record(entry?.sender);
  return !!entry && !!sender && typeof entry.id === 'string' && !!entry.id.trim()
    && typeof entry.isOwn === 'boolean' && typeof entry.preview === 'string'
    && (entry.isAnswer === undefined || typeof entry.isAnswer === 'boolean')
    && (entry.answerRequestId === undefined || typeof entry.answerRequestId === 'string')
    && (entry.responderName === undefined || typeof entry.responderName === 'string')
    && (entry.attachmentsOnly === undefined || (isFiniteNumber(entry.attachmentsOnly)
      && Number.isSafeInteger(entry.attachmentsOnly) && entry.attachmentsOnly >= 0))
    && (entry.attachmentKind === undefined || entry.attachmentKind === 'image' || entry.attachmentKind === 'file')
    && (sender.createdAt === undefined || typeof sender.createdAt === 'string')
    && (sender.sharedAuthorName === undefined || typeof sender.sharedAuthorName === 'string')
    && (entry.orcaSource === undefined || entry.orcaSource === 'lead' || entry.orcaSource === 'worker');
}

export function normalizeNavIndexPageResult(raw: unknown, fallbackClearedAtMs: number | null): MobileNavIndexPageResult | null {
  if (Array.isArray(raw)) {
    return raw.every(isNavIndexEntry)
      ? { entries: raw, hasMore: false, nextCursor: null, clearedAtMs: fallbackClearedAtMs }
      : null;
  }
  const page = record(raw);
  if (!page || !Array.isArray(page.entries) || !page.entries.every(isNavIndexEntry)
    || typeof page.hasMore !== 'boolean' || (page.clearedAtMs !== null && !isFiniteNumber(page.clearedAtMs))) return null;
  if (page.nextCursor === null) {
    return page.hasMore ? null : { entries: page.entries, hasMore: false, nextCursor: null, clearedAtMs: page.clearedAtMs };
  }
  const cursor = record(page.nextCursor);
  if (!isFiniteNumber(cursor?.createdAt) || !isFiniteNumber(cursor?.rowid)
    || !Number.isSafeInteger(cursor.rowid) || cursor.rowid <= 0) return null;
  return { entries: page.entries, hasMore: page.hasMore, nextCursor: {
    createdAt: cursor.createdAt, rowid: cursor.rowid,
  }, clearedAtMs: page.clearedAtMs };
}

export function classifyNavIndexError(error: unknown) {
  const value = record(error);
  const message = (typeof error === 'string' ? error : stringOrUndefined(value?.message) ?? '').slice(0, 240);
  const structured = stringOrUndefined(value?.code);
  const prefix = /^(?:\[IPC_ERROR\]\s*)?\[([A-Z_0-9]+)\]/.exec(message)?.[1];
  const codes = new Set([structured, prefix, message]);
  if (codes.has('INVALID_NAV_INDEX_PAYLOAD')) return { kind: 'other', code: 'NAV_INDEX_INVALID_PAYLOAD' } as const;
  const syncCode = classifySyncErrorCode(error);
  const knownCode = prefix ?? structured;
  const genericCode = knownCode ? classifySyncErrorCode({ code: knownCode }) : syncCode;
  if (syncCode === 'SYNC_ABORTED' || genericCode === 'SYNC_ABORTED') return { kind: 'aborted', code: 'SYNC_ABORTED' } as const;
  if (codes.has('UNSUPPORTED_CAPABILITY') || codes.has('DEVICE_LINK_CHANNEL_NOT_ALLOWED') || genericCode === 'SYNC_CHANNEL_NOT_ALLOWED') {
    return { kind: 'unsupported', code: 'NAV_INDEX_UNSUPPORTED' } as const;
  }
  if (genericCode === 'SYNC_PERMISSION_DENIED' || genericCode === 'SYNC_ACCESS_REVOKED') return { kind: 'denied', code: genericCode } as const;
  if (genericCode === 'SYNC_PAYLOAD_TOO_LARGE' || (codes.has('PRECONDITION_FAILED') && /\bREMOTE_NAV_INDEX_TOO_LARGE\b/.test(message))) {
    return { kind: 'oversized', code: 'NAV_INDEX_OVERSIZED' } as const;
  }
  return { kind: 'other', code: genericCode === 'SYNC_FAILED' ? syncCode : genericCode } as const;
}

export function mapNavIndexEntryToMyQuestion(entry: MobileNavIndexEntry): MyQuestion {
  const { sender, orcaSource, preview, isOwn, isAnswer, attachmentsOnly } = entry;
  const createdAtMs = Date.parse(sender.createdAt ?? '');
  const question: MyQuestion = {
    clientId: entry.id,
    rowKey: '',
    preview,
    isOwn,
    isAnswer,
    responderName: sanitizeSourceName(entry.responderName),
    attachmentsOnly,
    attachmentKind: entry.attachmentKind ?? (attachmentsOnly ? (isAnswer ? 'image' : 'file') : undefined),
    answerRequestId: entry.answerRequestId ?? queuedAsyncQuestionReplyRequestId(entry.id) ?? undefined,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined,
  };
  if (isOwn) return question;
  const origin = record(sender.automationOrigin);
  const hook = record(sender.hookSource);
  const hookOrigin = record(hook?.origin);
  const imSender = record(hookOrigin?.sender);
  const imChat = record(hookOrigin?.chat);
  const im = stringOrUndefined(hook?.im);
  const sourcePlugin = readMessageSourcePlugin({ sourcePlugin: sender.sourcePlugin });
  const sharedAuthorName = sanitizeSourceName(sender.sharedAuthorName);
  const groupRequest = readMessageSourceGroupRequest(origin);
  const groupThread = readMessageSourceGroupThread(origin);
  const sessionOrigin = origin?.kind === 'session' && origin.orca !== true && !orcaSource ? {
    senderSessionId: stringOrUndefined(origin.senderSessionId),
    senderSessionTitle: sanitizeSourceName(origin.senderSessionTitle),
    senderBotName: sanitizeSourceName(origin.senderBotName) ?? sanitizeSourceName(origin.senderBotId),
    groupRequest,
    groupThread,
  } : undefined;
  const agentSender = (orcaSource || origin?.orca === true) ? readMessageSender({ orcaSource, content: preview }, {
    origin: {
      kind: 'orca',
      senderSessionId: origin?.senderSessionId,
      senderLabel: origin?.orcaSenderLabel,
      autoBridge: origin?.orcaAutoBridge === true || origin?.orcaAutoBridgeBatchCount !== undefined,
      autoBridgeBatchCount: origin?.orcaAutoBridgeBatchCount,
    },
  }) ?? undefined : undefined;
  return {
    ...question,
    source: {
      agentSender, sourcePlugin, sessionOrigin, sharedAuthorName,
      ...(origin?.kind === 'scheduler' && !isHookSchedulerOrigin(origin) && {
        automationOrigin: { scheduleId: stringOrUndefined(origin.scheduleId), scheduleName: sanitizeSourceName(origin.scheduleName) },
      }),
      ...(im && { hookSource: { im, userText: preview, userTextContent: false, channelName: sanitizeSourceName(hook?.channelName ?? imChat?.name) } }),
    },
    imSenderName: sanitizeSourceName(imSender?.name) ?? sanitizeSourceName(imSender?.id),
  };
}

export function filterNavIndexByBoundary(entries: readonly MobileNavIndexEntry[], visibleAfterMs: number | undefined) {
  if (visibleAfterMs === undefined) return { entries, hitBoundary: false };
  const filtered = entries.filter(entry => {
    const ms = Date.parse(entry.sender.createdAt ?? '');
    return Number.isNaN(ms) || ms >= visibleAfterMs;
  });
  return { entries: filtered, hitBoundary: filtered.length !== entries.length };
}

interface QuestionOrder {
  time: number;
  anchor: number;
}

export function mergeNavIndexQuestions(
  indexed: readonly MyQuestion[],
  additional: readonly MyQuestion[],
): MyQuestion[] {
  const indexedOrder = new Map<string, QuestionOrder>();
  const indexedTimes = new Map(indexed.map(item => [item.clientId, item.createdAtMs]));
  const additionalTimes = new Map(additional.map(item => [item.clientId, item.createdAtMs]));
  function withOrder(items: readonly MyQuestion[], times: ReadonlyMap<string, number | undefined>, useIndexedOrder: boolean) {
    let nextTime = Number.NEGATIVE_INFINITY;
    const orders = new Array<QuestionOrder>(items.length);
    let nextAnchor = useIndexedOrder ? indexed.length : items.length;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      const time = isFiniteNumber(item.createdAtMs) ? item.createdAtMs : times.get(item.clientId);
      const known = useIndexedOrder ? indexedOrder.get(item.clientId) : undefined;
      if (known) nextAnchor = known.anchor;
      if (isFiniteNumber(time)) nextTime = time;
      else if (known) nextTime = known.time;
      const fractionalIndex = (items.length - i) / (items.length + 1);
      orders[i] = { time: nextTime, anchor: known?.anchor ?? (useIndexedOrder ? nextAnchor - fractionalIndex : i) };
    }
    let priorTime = Number.NEGATIVE_INFINITY;
    return items.map((question, i) => {
      const order = orders[i];
      if (isFiniteNumber(order.time)) priorTime = order.time;
      else if (Number.isFinite(priorTime)) order.time = priorTime;
      return { question, order };
    });
  }
  const base = withOrder(indexed, additionalTimes, false);
  for (const { question, order } of base) indexedOrder.set(question.clientId, order);
  const seen = new Map<string, typeof base[number]>();
  for (const row of [...base, ...withOrder(additional, indexedTimes, true)]) {
    if (!seen.has(row.question.clientId) || row.question.rowKey) seen.set(row.question.clientId, row);
  }
  const byAnswer = new Map<string, MyQuestion>();
  const rows = [...seen.values()].sort((a, b) => {
    const byTime = a.order.time === b.order.time ? 0 : a.order.time < b.order.time ? -1 : 1;
    return byTime || a.order.anchor - b.order.anchor;
  });
  for (const { question } of rows) {
    const requestId = question.answerRequestId;
    if (!requestId) continue;
    const existing = byAnswer.get(requestId);
    const isReply = Boolean(queuedAsyncQuestionReplyRequestId(question.clientId));
    const existingIsReply = Boolean(existing && queuedAsyncQuestionReplyRequestId(existing.clientId));
    if (!existing || (isReply && !existingIsReply) || (isReply === existingIsReply && question.rowKey && !existing.rowKey)) {
      byAnswer.set(requestId, question);
    }
  }
  return rows.flatMap(({ question }) => !question.answerRequestId || byAnswer.get(question.answerRequestId) === question
    ? [question] : []);
}

export function prependOlderNavIndexQuestions(current: readonly MyQuestion[], older: readonly MyQuestion[]) {
  return mergeNavIndexQuestions([...older, ...current], []);
}

export function mergeLoadedWithIndexedQuestions(indexed: readonly MyQuestion[] | null, loaded: readonly MyQuestion[]) {
  return indexed === null ? loaded : mergeNavIndexQuestions(indexed, loaded);
}

export function shouldFetchMobileNavIndex(input: {
  settingsOpen: boolean;
  hasUnloadedHistory: boolean;
  isWorker: boolean;
  companionChat: boolean;
  isScheduleDetail: boolean;
  remoteHistoryAvailable: boolean;
  creationBlocksReads: boolean;
  deviceId?: string | null;
  sessionId?: string | null;
}): boolean {
  return Boolean(input.settingsOpen && input.hasUnloadedHistory && !input.isWorker && !input.companionChat
    && !input.isScheduleDetail && input.remoteHistoryAvailable && !input.creationBlocksReads && input.deviceId && input.sessionId);
}
