import { sharedTaskAuthorName } from '@cindy/maker-shared';
import {
  asyncQuestionReplyDisplayText,
  isAnsweredAsyncQuestionClientId,
  isAsyncQuestionReplyClientId,
} from '@cindy/maker-shared/interaction';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import {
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
  createdAt?: string;
}

export interface NavRailEntry {
  id: string;
  sender: NavRailEntrySender;
  orcaSource?: 'lead' | 'worker';
  isOwn: boolean;
  isAutomation?: boolean;
  preview: string;
  attachmentsOnly?: number;
  answerExcerpt?: string;
}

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

export function normalizeExcerpt(raw: string): string {
  return stripHtmlComments(raw)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^[-+]\s+/gm, '')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAV_RAIL_EXCERPT_MAX_CHARS);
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
    if (!senderSessionId && !orcaSenderLabel) return undefined;
    return {
      kind: 'session',
      orca: true,
      ...(senderSessionId ? { senderSessionId } : {}),
      ...(orcaSenderLabel ? { orcaSenderLabel } : {}),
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
    for (const block of parsed) {
      const b = asRecord(block);
      if (!b) continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
      } else if (b.type === 'image') {
        attachmentCount += 1;
        const name =
          typeof b.originalName === 'string' && b.originalName
            ? b.originalName
            : typeof b.path === 'string' && b.path
              ? basenameForAttachment(b.path)
              : undefined;
        if (name) attachmentNames.push(name);
      } else if (b.type === 'file' && typeof b.path === 'string') {
        attachmentCount += 1;
        const name =
          typeof b.name === 'string' && b.name
            ? b.name
            : typeof b.originalName === 'string' && b.originalName
              ? b.originalName
              : basenameForAttachment(b.path);
        if (name) attachmentNames.push(name);
      }
    }
    return { text: textParts.join(''), attachmentNames, attachmentCount };
  }
  const obj = asRecord(parsed);
  if (obj && typeof obj.text === 'string') {
    const text = obj.text;
    const images = Array.isArray(obj.images) ? obj.images : [];
    const files = Array.isArray(obj.files) ? obj.files : [];
    const attachmentNames: string[] = [];
    let attachmentCount = 0;
    for (const img of images) {
      const rec = asRecord(img);
      if (!rec) continue;
      attachmentCount += 1;
      if (typeof rec.originalName === 'string' && rec.originalName) {
        attachmentNames.push(rec.originalName);
      }
    }
    for (const file of files) {
      const rec = asRecord(file);
      if (!rec || typeof rec.name !== 'string' || typeof rec.path !== 'string') continue;
      attachmentCount += 1;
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

export function deriveNavRailEntriesFromDbRows(rows: readonly NavIndexDbRow[]): NavRailEntry[] {
  const entries: NavRailEntry[] = [];
  let lastOwnsAnswers = false;
  let lastExcerptSealed = false;
  let pendingAnswers: string[] = [];
  let committedExcerpt: string | null = null;

  const excerptFromPending = (): string | null => {
    for (let i = pendingAnswers.length - 1; i >= 0; i--) {
      const excerpt = normalizeExcerpt(pendingAnswers[i]);
      if (excerpt) return excerpt;
    }
    return null;
  };

  const commitPendingIfAny = () => {
    const excerpt = excerptFromPending();
    if (excerpt) committedExcerpt = excerpt;
    pendingAnswers = [];
  };

  const applyToLastEntry = () => {
    const last = entries[entries.length - 1];
    if (last) {
      const live = lastExcerptSealed ? null : excerptFromPending();
      const excerpt = live ?? committedExcerpt;
      if (excerpt) last.answerExcerpt = excerpt;
    }
    pendingAnswers = [];
    committedExcerpt = null;
  };

  const closeAnswerTurn = () => {
    applyToLastEntry();
    lastOwnsAnswers = false;
    lastExcerptSealed = false;
  };

  for (const row of rows) {
    const meta = asRecord(safeParseJson(row.agentMeta));
    if (isSubagentRow(meta)) continue;

    if (row.role === 'user') {
      if (meta?.delivery === 'steer') continue;
      const parsedContent = safeParseJson(row.content);
      if (meta?.autoResume === true || isSyntheticTriggerRaw(row.clientId, parsedContent)) {
        closeAnswerTurn();
        continue;
      }

      const parsed = parseStoredUserContent(parsedContent);
      const userText = isAsyncQuestionReplyClientId(row.clientId)
        ? asyncQuestionReplyDisplayText(parsed.text)
        : parsed.text;

      if (isVoiceCallTaskMessage(row.clientId, row.sessionId, userText, meta?.autoReviewUserText)) {
        closeAnswerTurn();
        continue;
      }

      const sourceDevice = readMessageSourceDevice(meta);
      const sourcePlugin = readMessageSourcePlugin(meta);
      const automationOrigin = toAutomationOrigin(meta?.origin);
      const sharedAuthorName = sharedTaskAuthorName(meta);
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
      const createdAt =
        typeof row.createdAt === 'number' && Number.isFinite(row.createdAt)
          ? new Date(row.createdAt).toISOString()
          : undefined;
      const sender: NavRailEntrySender = {
        ...(sourceDevice ? { sourceDevice } : {}),
        ...(sourcePlugin ? { sourcePlugin } : {}),
        ...(automationOrigin ? { automationOrigin } : {}),
        ...(hookSource ? { hookSource } : {}),
        ...(sharedAuthorName ? { sharedAuthorName } : {}),
        ...(createdAt ? { createdAt } : {}),
      };

      const orca = parseOrcaCommunicationContent(userText);
      const isOwn = isOwnQuestion(sender, orca);
      let preview = promptPreviewLine(
        resolveUserDisplayText({ content: userText, hookSource, automationOrigin }, orca),
        isOwn,
      );
      if (!preview && parsed.attachmentNames.length > 0) {
        preview = parsed.attachmentNames.join(' · ');
      }
      preview = preview.slice(0, isOwn ? NAV_RAIL_PROMPT_MAX_CHARS : NAV_RAIL_NON_OWN_PREVIEW_MAX_CHARS);

      closeAnswerTurn();
      if (preview || parsed.attachmentCount > 0) {
        const isAutomation = isRealAutomation(automationOrigin);
        entries.push({
          id: row.clientId,
          sender,
          ...(orca ? { orcaSource: orca.orcaSource } : {}),
          isOwn,
          ...(isAutomation ? { isAutomation: true } : {}),
          preview,
          ...(!preview && parsed.attachmentCount > 0
            ? { attachmentsOnly: parsed.attachmentCount }
            : {}),
        });
        lastOwnsAnswers = true;
      }
      continue;
    }

    if (!lastOwnsAnswers) continue;
    if (row.role !== 'assistant') continue;
    const parsedContent = safeParseJson(row.content);
    if (isAssistantSystemCardRow(parsedContent, meta)) continue;

    const text = extractAssistantText(parsedContent);
    if (text.trim().length > 0) pendingAnswers.push(text);
    if (isSealedAssistantMeta(meta)) {
      commitPendingIfAny();
      lastExcerptSealed = true;
    }
  }

  applyToLastEntry();
  return entries;
}
