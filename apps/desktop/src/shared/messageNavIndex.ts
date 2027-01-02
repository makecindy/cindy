import { sharedTaskAuthorAccountId, sharedTaskAuthorName } from '@cindy/maker-shared';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import {
  answeredAsyncQuestionRequestId,
  asyncQuestionReplyDisplayText,
  classifyAskUserCard,
  codexImportUserContentForDisplay,
  isAnsweredAsyncQuestionClientId,
  isAsyncQuestionReplyClientId,
  normalizeAskQuestionResponder,
  normalizeAskSkippedKeys,
  placeAnsweredAsyncQuestionsAtReplies,
  queuedAsyncQuestionReplyRequestId,
  type AskQuestion,
  type AsyncQuestionPlacementRole,
} from '@cindy/maker-shared/interaction';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import {
  answeredQuestionPreview,
  clipPreviewText,
  isOwnQuestion,
  NAV_RAIL_PROMPT_MAX_CHARS,
  parseOrcaCommunicationContent,
  promptPreviewLine,
  resolveUserDisplayText,
} from '@cindy/maker-shared/message-search';
import {
  isHookSchedulerOrigin,
  readMessageSourceDevice,
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  readMessageSourcePlugin,
  splitPluginMessage,
  type MessageSourceDevice,
  type MessageSourcePlugin,
} from '@cindy/maker-shared/message-source';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

import type { MessageAutomationOrigin } from './messageAutomationOrigin.js';
import { createPluginRelayImSource, type ImMessageSource } from './imMessageSource.js';
import { isVoiceCallTaskMessage } from './voiceConversation.js';

export interface NavRailEntrySender {
  sourceDevice?: MessageSourceDevice;
  sourcePlugin?: MessageSourcePlugin;
  automationOrigin?: MessageAutomationOrigin;
  hookSource?: ImMessageSource;
  sharedAuthorName?: string;
  sharedAuthorAccountId?: string;
  createdAt?: string;
}

export interface NavRailEntry {
  id: string;
  sender: NavRailEntrySender;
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

export interface NavIndexCursor {
  createdAt: number;
  rowid: number;
}

export interface NavIndexPageOptions {
  limit?: number;
  before?: NavIndexCursor | null;
  clearedAtMs?: number | null;
}

export interface NavIndexPageResult {
  entries: NavRailEntry[];
  hasMore: boolean;
  nextCursor: NavIndexCursor | null;
  clearedAtMs: number | null;
}

export const NAV_INDEX_DEFAULT_PAGE_LIMIT = 200;
export const NAV_INDEX_MAX_PAGE_LIMIT = 500;
export const NAV_INDEX_MAX_PAGE_BYTES = 512 * 1024;
export const NAV_RAIL_EXCERPT_MAX_CHARS = 200;
export const NAV_RAIL_NON_OWN_PREVIEW_MAX_CHARS = 300;

const CINDY_MAKE_CARD_MARKER = '__cindyMakeCard';
const HTML_COMMENT_STRIP_MAX_PASSES = 8;

export interface NavIndexDbRow {
  clientId: string;
  role: string;
  content: string;
  agentMeta: string | null;
  sessionId: string;
  createdAt: number;
}

function stripHtmlComments(raw: string): string {
  if (!raw.includes('<!--')) return raw;
  let stripped = raw;
  let previous: string;
  let passes = 0;
  do {
    previous = stripped;
    stripped = stripped.replace(/<!--[\s\S]*?-->/g, '');
    passes += 1;
  } while (stripped !== previous && passes < HTML_COMMENT_STRIP_MAX_PASSES);
  return stripped;
}

function normalizeExcerptText(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^[-+]\s+/gm, '')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const EXCERPT_PREFIX_FAST_THRESHOLD = 1024;

function hasUnclosedLinkBeforeCut(raw: string, cut: number): boolean {
  const lastIndex = cut - 1;
  const openBracket = raw.lastIndexOf('[', lastIndex);
  if (openBracket !== -1 && openBracket > raw.lastIndexOf(']', lastIndex)) {
    return true;
  }
  const linkUrlOpen = raw.lastIndexOf('](', lastIndex);
  return linkUrlOpen !== -1 && linkUrlOpen > raw.lastIndexOf(')', lastIndex);
}

function excerptPrefix(raw: string): string | null {
  const cut = raw.lastIndexOf('\n', EXCERPT_PREFIX_FAST_THRESHOLD);
  if (cut < 0) {
    const prefix = clipPreviewText(raw, EXCERPT_PREFIX_FAST_THRESHOLD);
    return prefix.includes('[') || /[<\r\u2028\u2029]/.test(prefix) ? null : prefix;
  }
  if (cut < NAV_RAIL_EXCERPT_MAX_CHARS || raw.includes('<!--') || hasUnclosedLinkBeforeCut(raw, cut)) {
    return null;
  }
  return raw.slice(0, cut + 1);
}

export function normalizeExcerpt(raw: string): string {
  if (raw.length > EXCERPT_PREFIX_FAST_THRESHOLD) {
    const prefix = excerptPrefix(raw);
    if (prefix) {
      const normalizedPrefix = normalizeExcerptText(prefix);
      if (normalizedPrefix.length >= NAV_RAIL_EXCERPT_MAX_CHARS) {
        return clipPreviewText(normalizedPrefix, NAV_RAIL_EXCERPT_MAX_CHARS);
      }
    }
  }
  return clipPreviewText(normalizeExcerptText(stripHtmlComments(raw)), NAV_RAIL_EXCERPT_MAX_CHARS);
}

function safeParseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function isOrcaAutoBridgeBatch(origin: unknown): origin is { kind: 'orca'; autoBridge: true; autoBridgeBatchCount: number } {
  const rec = asRecord(origin);
  return Boolean(
    rec &&
      rec.kind === 'orca' &&
      rec.autoBridge === true &&
      typeof rec.autoBridgeBatchCount === 'number' &&
      Number.isInteger(rec.autoBridgeBatchCount) &&
      rec.autoBridgeBatchCount > 0,
  );
}

function toAutomationOrigin(origin: unknown): MessageAutomationOrigin | undefined {
  if (isOrcaAutoBridgeBatch(origin)) {
    return { kind: 'session', orca: true, orcaAutoBridgeBatchCount: origin.autoBridgeBatchCount };
  }
  const value = asRecord(origin);
  if (!value) return undefined;
  if (value.kind === 'scheduler') return value as unknown as MessageAutomationOrigin;
  if (value.kind !== 'session' && value.kind !== 'orca') return undefined;
  const senderSessionId = readNonEmptyString(value.senderSessionId);
  if (value.kind === 'orca') {
    const orcaSenderLabel = readNonEmptyString(value.senderLabel);
    const orcaAutoBridge = value.autoBridge === true && value.followUpEvent !== true;
    const orcaFollowUpEvent = value.followUpEvent === true;
    if (!senderSessionId && !orcaSenderLabel && !orcaAutoBridge && !orcaFollowUpEvent) {
      return undefined;
    }
    return {
      kind: 'session',
      orca: true,
      ...(senderSessionId ? { senderSessionId } : {}),
      ...(orcaSenderLabel ? { orcaSenderLabel } : {}),
      ...(orcaAutoBridge ? { orcaAutoBridge: true } : {}),
      ...(orcaFollowUpEvent ? { orcaFollowUpEvent: true } : {}),
    };
  }
  const senderBotId = readNonEmptyString(value.senderBotId);
  const senderBotName = readNonEmptyString(value.senderBotName);
  const groupRequest = readMessageSourceGroupRequest(value);
  if (groupRequest) return { kind: 'session', groupRequest };
  const groupThread = readMessageSourceGroupThread(value);
  if (groupThread) {
    return {
      kind: 'session',
      groupThread,
      ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}),
    };
  }
  if (!senderSessionId) return { kind: 'session' };
  const senderSessionTitle = readNonEmptyString(value.senderSessionTitle);
  return {
    kind: 'session',
    senderSessionId,
    ...(senderSessionTitle ? { senderSessionTitle } : {}),
    ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}),
  };
}

function isRealAutomation(origin: MessageAutomationOrigin | undefined): boolean {
  return origin?.kind === 'scheduler' && !isHookSchedulerOrigin(origin);
}

function isSubagentRow(meta: Record<string, unknown> | null): boolean {
  if (!meta) return false;
  if (typeof meta.parentToolUseId === 'string' && meta.parentToolUseId.trim().length > 0) {
    return true;
  }
  if (typeof meta.parent_tool_use_id === 'string' && meta.parent_tool_use_id.trim().length > 0) {
    return true;
  }
  return typeof meta.parentUuid === 'string' && isSubagentParentToolUseId(meta.parentUuid);
}

function isAssistantSystemCardRow(
  parsedContent: unknown,
  meta: Record<string, unknown> | null,
): boolean {
  const contentObj = asRecord(parsedContent);
  if (contentObj && asRecord(contentObj[CINDY_MAKE_CARD_MARKER])) return true;
  if (!meta) return false;
  const voiceCall = asRecord(meta.voiceCall);
  if (voiceCall?.version === 1) return true;
  if (meta.mcpApp === true) return true;
  if (meta.modelChange) return true;
  if (asRecord(meta.sessionImport)) return true;
  if (asRecord(meta.contextRebuild)) return true;
  if (asRecord(meta.botAuthorization)) return true;
  if (asRecord(meta.botDirectMessage)) return true;
  const collab = asRecord(meta.botCollaboration);
  if (
    collab?.role === 'delegation-request' ||
    collab?.role === 'delegation-result' ||
    collab?.role === 'interjection'
  ) {
    return true;
  }
  return false;
}

function isSealedAssistantMeta(meta: Record<string, unknown> | null): boolean {
  if (!meta) return false;
  if (meta.turnCompleted === false) return false;
  if (meta.turnCompleted === true) return true;
  const turnMoney = asRecord(meta.turnMoney);
  if (typeof turnMoney?.amount === 'number' && turnMoney.amount > 0) return true;
  if (typeof meta.turnCostUsd === 'number' && meta.turnCostUsd > 0) return true;
  return meta.turnUsageDetails !== undefined;
}

function basenameForAttachment(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

interface ParsedUserRowContent {
  text: string;
  attachmentNames: string[];
  attachmentCount: number;
  attachmentKind?: 'image' | 'file';
  pastedTextRanges?: Array<{ start: number; end: number }>;
}

function parseStoredUserContent(parsed: unknown): ParsedUserRowContent {
  if (typeof parsed === 'string') {
    if (parsed.length > 0 && (parsed[0] === '{' || parsed[0] === '[')) {
      try {
        const inner = JSON.parse(parsed) as unknown;
        if (inner && typeof inner === 'object') {
          return parseStoredUserContent(inner);
        }
      } catch {
        return { text: parsed, attachmentNames: [], attachmentCount: 0 };
      }
    }
    return { text: parsed, attachmentNames: [], attachmentCount: 0 };
  }
  if (Array.isArray(parsed)) {
    const textParts: string[] = [];
    const attachmentNames: string[] = [];
    let attachmentCount = 0;
    let imageCount = 0;
    let fileCount = 0;
    for (const block of parsed) {
      const b = asRecord(block);
      if (!b) continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
      } else if (b.type === 'image') {
        attachmentCount += 1;
        imageCount += 1;
        const name =
          typeof b.originalName === 'string' && b.originalName
            ? b.originalName
            : typeof b.path === 'string' && b.path
              ? basenameForAttachment(b.path)
              : undefined;
        if (name) attachmentNames.push(name);
      } else if (b.type === 'file' && typeof b.path === 'string') {
        attachmentCount += 1;
        fileCount += 1;
        const name =
          typeof b.name === 'string' && b.name
            ? b.name
            : typeof b.originalName === 'string' && b.originalName
              ? b.originalName
              : basenameForAttachment(b.path);
        if (name) attachmentNames.push(name);
      }
    }
    return {
      text: textParts.join(''),
      attachmentNames,
      attachmentCount,
      ...(attachmentCount > 0
        ? { attachmentKind: imageCount > 0 && fileCount === 0 ? 'image' as const : 'file' as const }
        : {}),
    };
  }
  const obj = asRecord(parsed);
  if (obj && typeof obj.text === 'string') {
    const text = obj.text;
    const images = Array.isArray(obj.images) ? obj.images : [];
    const files = Array.isArray(obj.files) ? obj.files : [];
    const attachmentNames: string[] = [];
    let attachmentCount = 0;
    let imageCount = 0;
    let fileCount = 0;
    for (const img of images) {
      const rec = asRecord(img);
      if (!rec) continue;
      attachmentCount += 1;
      imageCount += 1;
      if (typeof rec.originalName === 'string' && rec.originalName) {
        attachmentNames.push(rec.originalName);
      }
    }
    for (const file of files) {
      const rec = asRecord(file);
      if (!rec || typeof rec.name !== 'string' || typeof rec.path !== 'string') continue;
      attachmentCount += 1;
      fileCount += 1;
      if (rec.name) attachmentNames.push(rec.name);
    }
    const rawRanges = Array.isArray(obj.pastedTextRanges) ? obj.pastedTextRanges : undefined;
    const pastedTextRanges = rawRanges
      ?.map((r) => asRecord(r))
      .filter(
        (r): r is { start: number; end: number } =>
          r !== null &&
          typeof r.start === 'number' &&
          typeof r.end === 'number' &&
          r.start >= 0 &&
          r.end >= r.start &&
          r.end <= text.length,
      );
    return {
      text,
      attachmentNames,
      attachmentCount,
      ...(attachmentCount > 0
        ? { attachmentKind: imageCount > 0 && fileCount === 0 ? 'image' as const : 'file' as const }
        : {}),
      ...(pastedTextRanges && pastedTextRanges.length > 0 ? { pastedTextRanges } : {}),
    };
  }
  if (obj) {
    return { text: JSON.stringify(obj), attachmentNames: [], attachmentCount: 0 };
  }
  if (parsed !== null && parsed !== undefined) {
    return { text: String(parsed), attachmentNames: [], attachmentCount: 0 };
  }
  return { text: '', attachmentNames: [], attachmentCount: 0 };
}

function extractAssistantText(parsed: unknown): string {
  if (typeof parsed === 'string') return parsed;
  if (Array.isArray(parsed)) {
    const parts: string[] = [];
    for (const block of parsed) {
      const b = asRecord(block);
      if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
    return parts.join('');
  }
  const obj = asRecord(parsed);
  if (obj && typeof obj.text === 'string') return obj.text;
  return '';
}

function isSyntheticTriggerRaw(clientId: string, parsedContent: unknown): boolean {
  if (isAnsweredAsyncQuestionClientId(clientId)) return true;
  if (typeof parsedContent === 'string') return parsedContent.startsWith(UI_ACTION_TRIGGER_PREFIX);
  const obj = asRecord(parsedContent);
  return typeof obj?.text === 'string' && obj.text.startsWith(UI_ACTION_TRIGGER_PREFIX);
}

function compactHookSource(source: ImMessageSource | undefined): ImMessageSource | undefined {
  if (!source || typeof source.im !== 'string' || !source.im) return undefined;
  const originRec = asRecord(source.origin);
  const chatRec = asRecord(originRec?.chat);
  const senderRec = asRecord(originRec?.sender);
  const chatKind: 'direct' | 'group' | null =
    chatRec?.kind === 'direct' || chatRec?.kind === 'group' ? chatRec.kind : null;
  const chat =
    chatRec && chatKind
      ? {
          kind: chatKind,
          ...(typeof chatRec.name === 'string' && chatRec.name ? { name: chatRec.name } : {}),
        }
      : undefined;
  const originSender =
    senderRec && typeof senderRec.isOwner === 'boolean'
      ? {
          isOwner: senderRec.isOwner,
          ...(typeof senderRec.id === 'string' && senderRec.id ? { id: senderRec.id } : {}),
          ...(typeof senderRec.name === 'string' && senderRec.name ? { name: senderRec.name } : {}),
        }
      : undefined;
  const origin =
    chat || originSender
      ? { ...(chat ? { chat } : {}), ...(originSender ? { sender: originSender } : {}) }
      : undefined;
  return {
    im: source.im,
    ...(origin ? { origin } : {}),
  };
}

function countAskUserImages(raw: unknown): number {
  if (!Array.isArray(raw) || raw.length === 0) return 0;
  let count = 0;
  for (const entry of raw) {
    const item = asRecord(entry);
    if (!item) continue;
    const mimeType = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : '';
    if (!mimeType) continue;
    if (
      (typeof item.url === 'string' && item.url) ||
      (typeof item.base64 === 'string' && item.base64)
    ) {
      count += 1;
    }
  }
  return count;
}

interface ParsedAskUserNavRow {
  requestId?: string;
  preview: string;
  isOwn: boolean;
  attachmentsOnly?: number;
  responderName?: string;
}

function parseAskUserNavRow(parsedContent: unknown): ParsedAskUserNavRow | null {
  const c = asRecord(parsedContent);
  if (!c || c.status !== 'answered') return null;
  const questions = Array.isArray(c.questions) ? (c.questions as AskQuestion[]) : undefined;
  const rawAnswers = asRecord(c.answers);
  let answers: Record<string, string> | undefined;
  if (rawAnswers) {
    const entries = Object.entries(rawAnswers).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    );
    if (entries.length > 0) answers = Object.fromEntries(entries);
  }
  const skippedKeys = normalizeAskSkippedKeys(c.skippedKeys);
  const answeredBy = normalizeAskQuestionResponder(c.answeredBy);
  const imageCount = countAskUserImages(c.images);
  const hasLegacyReply = typeof c.reply === 'string' && c.reply.trim().length > 0;
  const hasAnswerOrSkip = Boolean(
    (answers && Object.keys(answers).length > 0) ||
      (skippedKeys && skippedKeys.length > 0) ||
      imageCount > 0 ||
      hasLegacyReply,
  );
  if (!hasAnswerOrSkip) return null;
  const legacyQuestion = questions
    ? questions.map((q) => q.question).join(' / ')
    : typeof c.question === 'string'
      ? c.question
      : '';
  const legacyReply = typeof c.reply === 'string' ? c.reply : null;
  const answer = answeredQuestionPreview(
    classifyAskUserCard({
      status: 'answered',
      questions,
      legacyQuestion,
      legacyReply,
      answers,
      skippedKeys,
      withdrawalReason: typeof c.withdrawalReason === 'string' ? c.withdrawalReason : undefined,
      answeredBy,
    }),
    imageCount,
  );
  if (!answer) return null;
  return {
    requestId: readNonEmptyString(c.requestId),
    ...answer,
  };
}

export type NavFoldEvent =
  | {
      kind: 'ask_user';
      requestId?: string;
      entry: NavRailEntry;
    }
  | {
      kind: 'user';
      queuedRequestId?: string;
      entry: NavRailEntry;
    }
  | {
      kind: 'boundary';
      answeredRequestId?: string;
      createdAt?: string;
    }
  | {
      kind: 'assistant';
      excerpt: string;
      sealed: boolean;
    };

function classifyNavFoldEventPlacement(event: NavFoldEvent): AsyncQuestionPlacementRole {
  if (event.kind === 'ask_user' && event.requestId) {
    return { kind: 'answered-ask', requestId: event.requestId };
  }
  if (event.kind === 'boundary' && event.answeredRequestId) {
    return { kind: 'answer-reply', requestId: event.answeredRequestId };
  }
  return null;
}

const navEntryEncoder = new TextEncoder();

export function estimateNavRailEntryBytes(entry: NavRailEntry): number {
  return navEntryEncoder.encode(JSON.stringify(entry)).length;
}

export function projectNavIndexDbRow(row: NavIndexDbRow): NavFoldEvent | null {
  const meta = asRecord(safeParseJson(row.agentMeta));
  if (isSubagentRow(meta)) return null;

  if (row.role === 'ask_user') {
    const parsed = parseAskUserNavRow(safeParseJson(row.content));
    if (!parsed) return null;
    const createdAt =
      typeof row.createdAt === 'number' && Number.isFinite(row.createdAt)
        ? new Date(row.createdAt).toISOString()
        : undefined;
    return {
      kind: 'ask_user',
      requestId: parsed.requestId,
      entry: {
        id: row.clientId,
        sender: createdAt ? { createdAt } : {},
        isOwn: parsed.isOwn,
        isAnswer: true,
        ...(parsed.requestId ? { answerRequestId: parsed.requestId } : {}),
        ...(parsed.responderName ? { responderName: parsed.responderName } : {}),
        preview: parsed.preview,
        ...(parsed.attachmentsOnly !== undefined
          ? { attachmentsOnly: parsed.attachmentsOnly }
          : {}),
      },
    };
  }

  if (row.role === 'user') {
    if (meta?.delivery === 'steer') return null;
    const parsedContent = safeParseJson(row.content);
    const createdAt =
      typeof row.createdAt === 'number' && Number.isFinite(row.createdAt)
        ? new Date(row.createdAt).toISOString()
        : undefined;
    if (meta?.autoResume === true || isSyntheticTriggerRaw(row.clientId, parsedContent)) {
      return {
        kind: 'boundary',
        answeredRequestId: answeredAsyncQuestionRequestId(row.clientId) ?? undefined,
        createdAt,
      };
    }

    const parsed = parseStoredUserContent(
      codexImportUserContentForDisplay(row.clientId, parsedContent),
    );
    const userText = isAsyncQuestionReplyClientId(row.clientId)
      ? asyncQuestionReplyDisplayText(parsed.text)
      : parsed.text;

    if (isVoiceCallTaskMessage(row.clientId, row.sessionId, userText, meta?.autoReviewUserText)) {
      return { kind: 'boundary' };
    }

    const sourceDevice = readMessageSourceDevice(meta);
    const sourcePlugin = readMessageSourcePlugin(meta);
    const automationOrigin = toAutomationOrigin(meta?.origin);
    const sharedAuthorName = sharedTaskAuthorName(meta);
    const sharedAuthorAccountId = sharedTaskAuthorAccountId(meta);
    const rawHookSource = (asRecord(meta?.imSource) ?? asRecord(meta?.hookSource)) as
      | ImMessageSource
      | null;
    const hookSource: ImMessageSource | undefined =
      rawHookSource ??
      (sourcePlugin?.relay
        ? createPluginRelayImSource(
            sourcePlugin.relay,
            splitPluginMessage(userText, parsed.pastedTextRanges),
          )
        : undefined);
    const senderHookSource = compactHookSource(hookSource);
    const sender: NavRailEntrySender = {
      ...(sourceDevice ? { sourceDevice } : {}),
      ...(sourcePlugin ? { sourcePlugin } : {}),
      ...(automationOrigin ? { automationOrigin } : {}),
      ...(senderHookSource ? { hookSource: senderHookSource } : {}),
      ...(sharedAuthorName ? { sharedAuthorName } : {}),
      ...(sharedAuthorAccountId ? { sharedAuthorAccountId } : {}),
      ...(createdAt ? { createdAt } : {}),
    };

    const orca = parseOrcaCommunicationContent(userText);
    if (isRealAutomation(automationOrigin) && !hookSource && !orca) {
      return { kind: 'boundary' };
    }
    const isOwn = isOwnQuestion(sender, orca);
    let preview = promptPreviewLine(
      resolveUserDisplayText({ content: userText, hookSource, automationOrigin }, orca),
      isOwn,
    );
    const attachmentKind = preview ? undefined : parsed.attachmentKind;
    if (!preview && parsed.attachmentNames.length > 0) {
      preview = parsed.attachmentNames.join(' · ');
    }
    preview = clipPreviewText(
      preview,
      isOwn ? NAV_RAIL_PROMPT_MAX_CHARS : NAV_RAIL_NON_OWN_PREVIEW_MAX_CHARS,
    );

    const queuedRequestId = queuedAsyncQuestionReplyRequestId(row.clientId) ?? undefined;
    if (preview || parsed.attachmentCount > 0) {
      return {
        kind: 'user',
        queuedRequestId,
        entry: {
          id: row.clientId,
          sender,
          ...(orca ? { orcaSource: orca.orcaSource } : {}),
          isOwn,
          ...(queuedRequestId
            ? { isAnswer: true, answerRequestId: queuedRequestId }
            : {}),
          preview,
          ...(attachmentKind ? { attachmentKind } : {}),
          ...(!preview && parsed.attachmentCount > 0
            ? { attachmentsOnly: parsed.attachmentCount }
            : {}),
        },
      };
    }
    return { kind: 'boundary' };
  }

  if (row.role !== 'assistant') return null;
  const parsedContent = safeParseJson(row.content);
  if (isAssistantSystemCardRow(parsedContent, meta)) return null;

  const excerpt = normalizeExcerpt(stripGoalVerdictBlock(extractAssistantText(parsedContent)));
  const sealed = isSealedAssistantMeta(meta);
  if (excerpt || sealed) {
    return { kind: 'assistant', excerpt, sealed };
  }
  return null;
}

export function foldNavFoldEvents(events: readonly NavFoldEvent[]): NavRailEntry[] {
  if (events.length === 0) return [];
  const orderedEvents = placeAnsweredAsyncQuestionsAtReplies(
    events,
    classifyNavFoldEventPlacement,
    (askEvent, replyEvent) =>
      askEvent.kind === 'ask_user' && replyEvent?.kind === 'boundary' && replyEvent.createdAt
        ? {
            ...askEvent,
            entry: {
              ...askEvent.entry,
              sender: { ...askEvent.entry.sender, createdAt: replyEvent.createdAt },
            },
          }
        : askEvent,
  );

  const visibleReplies = new Map<string, string>();
  for (const event of orderedEvents) {
    if (event.kind === 'user' && event.queuedRequestId && !visibleReplies.has(event.queuedRequestId)) {
      visibleReplies.set(event.queuedRequestId, event.entry.id);
    }
  }

  const entries: NavRailEntry[] = [];
  const addedCards = new Set<string>();
  let lastOwnsAnswers = false;
  let lastExcerptSealed = false;
  let pendingExcerpt: string | null = null;
  let committedExcerpt: string | null = null;

  const applyToLastEntry = () => {
    const last = entries[entries.length - 1];
    if (last) {
      const live = lastExcerptSealed ? null : pendingExcerpt;
      const excerpt = live ?? committedExcerpt;
      if (excerpt) last.answerExcerpt = excerpt;
    }
    pendingExcerpt = null;
    committedExcerpt = null;
  };

  const closeAnswerTurn = () => {
    applyToLastEntry();
    lastOwnsAnswers = false;
    lastExcerptSealed = false;
  };

  for (const event of orderedEvents) {
    if (event.kind === 'ask_user') {
      if (event.requestId && (visibleReplies.has(event.requestId) || addedCards.has(event.requestId))) {
        continue;
      }
      closeAnswerTurn();
      entries.push({ ...event.entry });
      if (event.requestId) addedCards.add(event.requestId);
      lastOwnsAnswers = true;
      continue;
    }
    if (event.kind === 'boundary') {
      closeAnswerTurn();
      continue;
    }
    if (event.kind === 'user') {
      closeAnswerTurn();
      if (event.queuedRequestId && visibleReplies.get(event.queuedRequestId) !== event.entry.id) {
        continue;
      }
      entries.push({ ...event.entry });
      lastOwnsAnswers = true;
      continue;
    }
    if (!lastOwnsAnswers) continue;
    if (event.excerpt) pendingExcerpt = event.excerpt;
    if (event.sealed) {
      if (pendingExcerpt) committedExcerpt = pendingExcerpt;
      pendingExcerpt = null;
      lastExcerptSealed = true;
    }
  }
  applyToLastEntry();
  return entries;
}

export interface NavRailDbRowFolder {
  push(row: NavIndexDbRow): void;
  snapshot(): NavRailEntry[];
}

export function createNavRailDbRowFolder(): NavRailDbRowFolder {
  const events: NavFoldEvent[] = [];

  const push = (row: NavIndexDbRow): void => {
    const event = projectNavIndexDbRow(row);
    if (event) events.push(event);
  };

  const snapshot = (): NavRailEntry[] => foldNavFoldEvents(events);

  return { push, snapshot };
}

export function deriveNavRailEntriesFromDbRows(rows: readonly NavIndexDbRow[]): NavRailEntry[] {
  const folder = createNavRailDbRowFolder();
  for (const row of rows) {
    folder.push(row);
  }
  return folder.snapshot();
}
