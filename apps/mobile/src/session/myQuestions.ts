import { isOwnQuestion, NAV_RAIL_PROMPT_MAX_CHARS, parseOrcaCommunicationContent, promptPreviewLine, resolveUserDisplayText } from '@cindy/maker-shared/message-search';
import { sharedTaskAuthorName } from '@cindy/maker-shared';
import { forwardedRequestPreviewText, sanitizeSourceName } from '@cindy/maker-shared/message-source';
import type { NormalizedRemoteMessage } from './messageNormalize';
import type { MobileMessageRenderItem } from './messageRenderModel';
import type { MessageReadingPosition } from './messageReadingPosition';
import { mobileMessageHistoryRowKeyByIdentity } from './messageHistoryAnchorIdentity';

export interface MyQuestion {
  clientId: string;
  rowKey: string;
  preview: string;
  isOwn: boolean;
  source?: Pick<NormalizedRemoteMessage, 'agentSender' | 'orcaCard' | 'sourcePlugin' | 'automationOrigin' | 'sessionOrigin' | 'sharedAuthorName' | 'hookSource'>;
  imSenderName?: string;
  attachmentsOnly?: number;
  attachmentKind?: 'image' | 'file';
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Use the existing durable display rows; no second history fetch or wire projection. */
export function deriveMyQuestions(items: readonly MobileMessageRenderItem[]): MyQuestion[] {
  const questions: MyQuestion[] = [];
  for (const item of items) {
    if (item.type !== 'message') continue;
    const m = item.message;
    const meta = m.source.agentMeta;
    if (m.role !== 'user' || m.kind !== 'user' || m.isSyntheticTrigger || m.systemCardType
      || meta?.delivery === 'steer') continue;
    const rawHook = record(meta?.imSource) ?? record(meta?.hookSource);
    const rawSender = record(record(rawHook?.origin)?.sender);
    // Normalized mobile cards intentionally omit sender identity. Read the existing host
    // metadata instead of changing the transport or the card's presentation.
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
    // Normalization has already expanded session-origin envelopes in body; draftBody
    // holds the original readable input (also when content was a structured user payload).
    // The preview needs the delegated request, not the first provenance heading.
    const visibleText = rawOrigin?.kind === 'session' && !hookSource && !orca
      ? forwardedRequestPreviewText(m.draftBody ?? m.body)
      : resolveUserDisplayText({ content: m.body, hookSource,
        automationOrigin: rawOrigin && typeof rawOrigin.kind === 'string' ? { kind: rawOrigin.kind } : undefined }, orca);
    let preview = promptPreviewLine(visibleText, isOwn);
    // Only attachment-only questions get a glyph; mixed attachments use a generic file.
    const attachmentKind = !preview && m.attachments?.length
      ? (m.attachments.every(a => a.kind === 'image') ? 'image' : 'file') : undefined;
    if (!preview) preview = (m.attachments ?? []).map(a => a.name).filter(Boolean).join(' · ');
    preview = preview.slice(0, NAV_RAIL_PROMPT_MAX_CHARS);
    const attachments = m.attachments?.length ?? 0;
    if (!preview && !attachments) continue;
    questions.push({ clientId: m.source.clientId, rowKey: item.key, preview, isOwn,
      ...(!isOwn && { source: { agentSender: m.agentSender, orcaCard: m.orcaCard,
        sourcePlugin: m.sourcePlugin, automationOrigin: m.automationOrigin, sessionOrigin: m.sessionOrigin,
        sharedAuthorName: m.sharedAuthorName, hookSource: m.hookSource },
        imSenderName: sanitizeSourceName(rawSender?.name) ?? sanitizeSourceName(rawSender?.id) }),
      ...(attachmentKind && { attachmentKind }), ...(!preview && { attachmentsOnly: attachments }) });
  }
  return questions;
}

/** Bookmark uses the actual top row, not an estimated timestamp or latest turn. */
export function currentMyQuestion(
  questions: readonly MyQuestion[],
  items: readonly MobileMessageRenderItem[],
  position: MessageReadingPosition | undefined,
): string | undefined {
  if (position?.atEnd || !position?.anchor) return questions.at(-1)?.clientId;
  const anchor = position.anchor;
  const key = anchor.identityKey
    ? mobileMessageHistoryRowKeyByIdentity(items, anchor.identityKey) ?? anchor.key
    : anchor.key;
  const index = items.findIndex(item => item.key === key);
  if (index < 0) return questions.at(-1)?.clientId;
  const byRow = new Map(questions.map(question => [question.rowKey, question.clientId]));
  for (let i = index; i >= 0; i--) {
    const clientId = byRow.get(items[i].key);
    if (clientId) return clientId;
  }
  return questions[0]?.clientId;
}
