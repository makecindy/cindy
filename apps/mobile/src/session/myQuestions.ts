import { answeredQuestionPreview, clipPreviewText, isOwnQuestion, NAV_RAIL_PROMPT_MAX_CHARS, parseOrcaCommunicationContent, promptPreviewLine, resolveUserDisplayText } from '@cindy/maker-shared/message-search';
import { queuedAsyncQuestionReplyRequestId } from '@cindy/maker-shared/interaction';
import { sharedTaskAuthorName } from '@cindy/maker-shared';
import { forwardedRequestPreviewText, isRealAutomationOrigin, sanitizeSourceName } from '@cindy/maker-shared/message-source';
import type { NormalizedRemoteMessage } from './messageNormalize';
import type { MobileMessageRenderItem } from './messageRenderModel';
import type { MessageReadingPosition } from './messageReadingPosition';
import { mobileMessageHistoryRowKeyByIdentity } from './messageHistoryAnchorIdentity';

export interface MyQuestion {
  clientId: string;
  rowKey: string;
  preview: string;
  isOwn: boolean;
  isAnswer?: boolean;
  responderName?: string;
  source?: Pick<NormalizedRemoteMessage, 'agentSender' | 'orcaCard' | 'sourcePlugin' | 'automationOrigin' | 'sessionOrigin' | 'sharedAuthorName' | 'hookSource'>;
  imSenderName?: string;
  attachmentsOnly?: number;
  createdAtMs?: number;
  answerRequestId?: string;
  attachmentKind?: 'image' | 'file';
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function isCollapsedAutomationMessage(message: NormalizedRemoteMessage): boolean {
  const meta = message.source.agentMeta;
  const rawOrigin = record(meta?.origin);
  const hasAutomationOrigin = Boolean(message.automationOrigin) || isRealAutomationOrigin(rawOrigin);
  if (
    !hasAutomationOrigin ||
    message.hookSource ||
    record(meta?.imSource) ||
    record(meta?.hookSource) ||
    message.orcaCard
  ) {
    return false;
  }
  const rawContent = typeof message.source.content === 'string' ? message.source.content : '';
  return !parseOrcaCommunicationContent(rawContent);
}

function isVisibleUserMessage(message: NormalizedRemoteMessage): boolean {
  return message.role === 'user' && message.kind === 'user' && !message.isSyntheticTrigger
    && !message.systemCardType && message.source.agentMeta?.delivery !== 'steer'
    && !isCollapsedAutomationMessage(message);
}

export function deriveMyQuestions(items: readonly MobileMessageRenderItem[]): MyQuestion[] {
  const visibleReplies = new Map<string, string>();
  for (const item of items) {
    if (item.type !== 'message' || !isVisibleUserMessage(item.message)) continue;
    const { clientId } = item.message.source;
    const requestId = queuedAsyncQuestionReplyRequestId(clientId);
    if (requestId && !visibleReplies.has(requestId)) visibleReplies.set(requestId, clientId);
  }

  const questions: MyQuestion[] = [];
  const addedCards = new Set<string>();
  for (const item of items) {
    if (item.type !== 'message') continue;
    const m = item.message;
    const timestamp = Date.parse(m.createdAt);
    const createdAtMs = Number.isFinite(timestamp) ? timestamp : undefined;
    if (m.kind === 'ask_user' && m.askUserCard?.status === 'answered') {
      const { requestId, classification, answerImageCount } = m.askUserCard;
      if (requestId && (visibleReplies.has(requestId) || addedCards.has(requestId))) continue;
      const answer = answeredQuestionPreview({ ...classification, items: classification.items.filter((entry) => entry.answerItems.length) }, answerImageCount ?? 0);
      if (!answer) continue;
      questions.push({ clientId: m.source.clientId, rowKey: item.key, isAnswer: true, ...answer, createdAtMs,
        ...(requestId && { answerRequestId: requestId }),
        ...(answer.attachmentsOnly && { attachmentKind: 'image' }) });
      if (requestId) addedCards.add(requestId);
      continue;
    }
    if (!isVisibleUserMessage(m)) continue;
    const requestId = queuedAsyncQuestionReplyRequestId(m.source.clientId);
    if (requestId && visibleReplies.get(requestId) !== m.source.clientId) continue;
    const meta = m.source.agentMeta;
    const rawHook = record(meta?.imSource) ?? record(meta?.hookSource);
    const rawSender = record(record(rawHook?.origin)?.sender);
    const hookSource = rawHook ? {
      im: typeof rawHook.im === 'string' ? rawHook.im : undefined,
      userText: typeof rawHook.userText === 'string' ? rawHook.userText : undefined,
      origin: rawSender ? { sender: { isOwner: rawSender.isOwner === true } } : undefined,
    } : undefined;
    const rawOrigin = record(meta?.origin);
    const automationOrigin = ['scheduler', 'session', 'orca'].includes(String(rawOrigin?.kind)) ? rawOrigin : undefined;
    const rawContent = typeof m.source.content === 'string' ? m.source.content : m.orcaCard ? JSON.stringify(m.source.content) : '';
    const orca = parseOrcaCommunicationContent(rawContent ?? '');
    const isOwn = isOwnQuestion({ sourcePlugin: m.sourcePlugin, sharedAuthorName: sharedTaskAuthorName(meta),
      automationOrigin, hookSource }, orca);
    const visibleText = rawOrigin?.kind === 'session' && !hookSource && !orca
      ? forwardedRequestPreviewText(m.draftBody ?? m.body)
      : resolveUserDisplayText({ content: m.body, hookSource,
        automationOrigin: rawOrigin && typeof rawOrigin.kind === 'string' ? { kind: rawOrigin.kind } : undefined }, orca);
    let preview = promptPreviewLine(visibleText, isOwn);
    const attachmentKind = !preview && m.attachments?.length
      ? (m.attachments.every(a => a.kind === 'image') ? 'image' : 'file') : undefined;
    if (!preview) preview = (m.attachments ?? []).map(a => a.name).filter(Boolean).join(' · ');
    preview = clipPreviewText(preview, NAV_RAIL_PROMPT_MAX_CHARS);
    const attachments = m.attachments?.length ?? 0;
    if (!preview && !attachments) continue;
    questions.push({ clientId: m.source.clientId, rowKey: item.key, preview, isOwn, createdAtMs,
      ...(requestId && { isAnswer: true, answerRequestId: requestId }),
      ...(!isOwn && { source: { agentSender: m.agentSender, orcaCard: m.orcaCard,
        sourcePlugin: m.sourcePlugin, automationOrigin: m.automationOrigin, sessionOrigin: m.sessionOrigin,
        sharedAuthorName: m.sharedAuthorName, hookSource: m.hookSource },
        imSenderName: sanitizeSourceName(rawSender?.name) ?? sanitizeSourceName(rawSender?.id) }),
      ...(attachmentKind && { attachmentKind }), ...(!preview && { attachmentsOnly: attachments }) });
  }
  return questions;
}

export function currentMyQuestion(
  questions: readonly MyQuestion[],
  items: readonly MobileMessageRenderItem[],
  position: MessageReadingPosition | undefined,
  detachedReading = false,
): string | undefined {
  const byRow = new Map(questions.filter(question => question.rowKey).map(question => [question.rowKey, question.clientId]));
  if (position?.atEnd || !position?.anchor) {
    if (detachedReading) {
      const last = items.findLast(item => byRow.has(item.key));
      if (last) return byRow.get(last.key);
    }
    return questions.at(-1)?.clientId;
  }
  const anchor = position.anchor;
  const key = anchor.identityKey
    ? mobileMessageHistoryRowKeyByIdentity(items, anchor.identityKey) ?? anchor.key
    : anchor.key;
  const index = items.findIndex(item => item.key === key);
  if (index < 0) return questions.at(-1)?.clientId;
  for (let i = index; i >= 0; i--) {
    const clientId = byRow.get(items[i].key);
    if (clientId) return clientId;
  }
  const rowKeys = new Set(items.map(item => item.key));
  const firstLoadedIdx = questions.findIndex(question => question.rowKey && rowKeys.has(question.rowKey));
  if (firstLoadedIdx >= 0) return questions[Math.max(0, firstLoadedIdx - 1)]?.clientId;
  if (detachedReading) {
    const timestamp = (item: MobileMessageRenderItem) =>
      item.type === 'message' || item.type === 'thinking' ? Date.parse(item.message.createdAt) : NaN;
    let targetMs = timestamp(items[index]);
    if (!Number.isFinite(targetMs)) {
      for (const item of items) {
        targetMs = timestamp(item);
        if (Number.isFinite(targetMs)) break;
      }
    }
    if (Number.isFinite(targetMs)) {
      const previous = questions.findLast(({ createdAtMs }) =>
        createdAtMs !== undefined && Number.isFinite(createdAtMs) && createdAtMs <= targetMs);
      if (previous) return previous.clientId;
      if (questions.some(({ createdAtMs }) => Number.isFinite(createdAtMs))) return questions[0]?.clientId;
    }
  }
  return questions.at(-1)?.clientId;
}
