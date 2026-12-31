import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { splitGhostDirective } from '@/cindy-brain/ghostCommand';
import { splitHostCapabilityDirective } from '@/cindy-brain/hostCapabilityInvocation';
import { getSessionDisplayTitle } from '@/features/cc-agent/lib/sessionDisplayTitle';
import type { Message, Session } from '@/lib/ccAgent.types';
import { parseUserContent } from '@/lib/imageRef';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { sessionMessageDisplayText } from '@/lib/sessionMessageText';
import { get as getSession } from '@/lib/sessionService';
import { forEachTaskMessagePageNewestFirst } from '@/lib/workLouderCodexTaskActions';
import {
  asyncQuestionReplyDisplayText,
  codexImportUserContentForDisplay,
  isAnsweredAsyncQuestionClientId,
  isAsyncQuestionReplyClientId,
} from '@cindy/maker-shared/interaction';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import {
  parseOrcaCommunicationContent,
  resolveUserDisplayText,
} from '@cindy/maker-shared/message-search';
import { readMessageSourcePlugin } from '@cindy/maker-shared/message-source';
import {
  isContinuationMessage,
  isSyntheticTriggerContent,
  isSyntheticTriggerText,
  parseInputHandoffEndRecord,
} from '@cindy/maker-shared/synthetic-trigger';

import { readBotAuthorizationCard } from '../../shared/botAuthorization';
import { readBotCollaborationMeta } from '../../shared/botCollaboration';
import { readBotDirectMessageMeta } from '../../shared/botDirectMessage';
import { readBotStarterOptions, stripStarterOptionList } from '../../shared/botStarterOptions';
import { createPluginRelayImSource } from '../../shared/imMessageSource';
import { createIpcError } from '../../shared/ipc-errors';
import { splitPluginMessage } from '../../shared/pluginMessage';
import { readReviewRunMeta } from '../../shared/reviewRun';
import { sanitizeMarkdownExportFileName } from '../../shared/sessionMarkdownFileName';
import { isVoiceCallTaskMessage } from '../../shared/voiceConversation';

const CINDY_MAKE_CARD_MARKER = '__cindyMakeCard';
const OPEN_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const LEADING_IM_GROUP_CONTEXT_RE =
  /^<group_chat_context>\r?\n[\s\S]*?\r?\n<\/group_chat_context>(?:\r?\n|$)/;
const LEADING_IM_REPLY_CONTEXT_RE =
  /^<reply_context>\r?\n[\s\S]*?\r?\n<\/reply_context>(?:\r?\n(?:以上 reply_context 标签块内是[^\r\n]*(?:\r?\n|$))?)?/;
const LEADING_IM_THREAD_CONTEXT_RE =
  /^<thread_context>[\s\S]*?<\/thread_context>(?:\r?\n?(?:\(thread 历史中的[^\r\n)]*\))?)?/;

export type SessionMarkdownExportResult = 'ok' | 'canceled' | 'empty' | 'aborted';

export function closeUnclosedCodeFences(text: string): string {
  let openFence: { char: '`' | '~'; length: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!openFence) {
      const match = OPEN_FENCE_RE.exec(line);
      if (!match) continue;
      const marker = match[1];
      const info = match[2];
      if (marker[0] === '`' && info.includes('`')) continue;
      openFence = { char: marker[0] as '`' | '~', length: marker.length };
      continue;
    }
    const closeMatch = CLOSE_FENCE_RE.exec(line);
    if (
      closeMatch &&
      closeMatch[1][0] === openFence.char &&
      closeMatch[1].length >= openFence.length
    ) {
      openFence = null;
    }
  }
  if (!openFence) return text;
  const closing = openFence.char.repeat(openFence.length);
  return text.endsWith('\n') ? `${text}${closing}` : `${text}\n${closing}`;
}

function stripLeadingImContextBlocks(text: string): string {
  let current = text;
  for (;;) {
    const trimmed = current.trimStart();
    let next = trimmed;
    if (next.startsWith('<group_chat_context>')) {
      next = next.replace(LEADING_IM_GROUP_CONTEXT_RE, '');
    } else if (next.startsWith('<reply_context>')) {
      next = next.replace(LEADING_IM_REPLY_CONTEXT_RE, '');
    } else if (next.startsWith('<thread_context>')) {
      next = next.replace(LEADING_IM_THREAD_CONTEXT_RE, '');
    }
    if (next === trimmed) return current;
    current = next.trimStart();
  }
}

function isRewoundMessage(message: Message): boolean {
  return 'rewindAt' in message && (message as { rewindAt?: unknown }).rewindAt != null;
}

function isSubagentInternalMessage(message: Message): boolean {
  const parentUuid = message.agentMeta?.parentUuid;
  return (
    typeof parentUuid === 'string' &&
    parentUuid.length > 0 &&
    isSubagentParentToolUseId(parentUuid)
  );
}

function isHiddenAssistantMessage(message: Message): boolean {
  if (
    message.content &&
    typeof message.content === 'object' &&
    !Array.isArray(message.content) &&
    CINDY_MAKE_CARD_MARKER in message.content &&
    (message.content as Record<string, unknown>)[CINDY_MAKE_CARD_MARKER] != null
  ) {
    return true;
  }
  const meta = message.agentMeta;
  if (!meta) return false;
  if (meta.voiceCall?.version === 1) return true;
  if (meta.mcpApp === true) return true;
  if (meta.modelChange) return true;
  if (meta.taskMove && typeof meta.taskMove === 'object') return true;
  if ((meta as { sessionImport?: unknown }).sessionImport) return true;
  if (meta.contextRebuild && typeof meta.contextRebuild === 'object') return true;
  if (meta.goalCompletion) return true;
  if (meta.cindyMakeCompletion) return true;
  if (meta.pluginModelRoute) return true;
  if (meta.goalNotice) return true;
  if (meta.failedSamplingAttempt) return true;
  const collaboration = readBotCollaborationMeta(meta.botCollaboration);
  if (
    collaboration?.role === 'delegation-request' ||
    collaboration?.role === 'delegation-result' ||
    collaboration?.role === 'interjection'
  ) {
    return true;
  }
  if (readBotAuthorizationCard(meta.botAuthorization)) return true;
  if (readBotDirectMessageMeta(meta.botDirectMessage)) return true;
  if (readReviewRunMeta(meta.reviewRun)) return true;
  return false;
}

function sanitizeAssistantContent(content: unknown): unknown {
  if (typeof content === 'string') {
    return stripInternalWebCitations(content);
  }
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (!block || typeof block !== 'object') return block;
      const candidate = block as { type?: unknown; text?: unknown };
      if (candidate.type === 'text' && typeof candidate.text === 'string') {
        return { ...candidate, text: stripInternalWebCitations(candidate.text) };
      }
      return block;
    });
  }
  return content;
}

function formatUserMarkdownBody(message: Message): string | null {
  if (
    isAnsweredAsyncQuestionClientId(message.clientId) ||
    isSyntheticTriggerContent(message.content) ||
    message.agentMeta?.autoResume === true ||
    isContinuationMessage(message)
  ) {
    return null;
  }

  const unwrapped = codexImportUserContentForDisplay(message.clientId, message.content);
  const parsed = parseUserContent(unwrapped);
  if (
    isSyntheticTriggerText(parsed.text) ||
    parseInputHandoffEndRecord(parsed.text) !== null ||
    isVoiceCallTaskMessage(
      message.clientId,
      message.sessionId,
      parsed.text,
      message.agentMeta?.autoReviewUserText,
    )
  ) {
    return null;
  }

  let text = isAsyncQuestionReplyClientId(message.clientId)
    ? asyncQuestionReplyDisplayText(parsed.text)
    : parsed.text;
  const sourcePlugin = readMessageSourcePlugin(message.agentMeta);
  const automationOrigin = toMessageAutomationOrigin(message.agentMeta?.origin);
  const pluginSplit = splitPluginMessage(text, parsed.pastedTextRanges);
  const hookSource =
    message.agentMeta?.imSource ??
    message.agentMeta?.hookSource ??
    (sourcePlugin?.relay ? createPluginRelayImSource(sourcePlugin.relay, pluginSplit) : undefined);

  if (!hookSource && sourcePlugin && pluginSplit.context !== undefined) {
    text = pluginSplit.text;
  }

  const orcaCommunication = parseOrcaCommunicationContent(text);
  let displayContent = resolveUserDisplayText(
    { content: text, hookSource, automationOrigin },
    orcaCommunication,
  );
  if (hookSource && hookSource.userText === undefined) {
    displayContent = stripLeadingImContextBlocks(displayContent);
  }
  if (!orcaCommunication && !hookSource) {
    const directiveSplit =
      splitGhostDirective(displayContent) ?? splitHostCapabilityDirective(displayContent);
    if (directiveSplit) displayContent = directiveSplit.body;
  }

  return sessionMessageDisplayText(
    {
      ...message,
      content: {
        text: displayContent,
        images: parsed.images,
        files: parsed.files,
        ...(parsed.quotesEncoded === true ? { quotesEncoded: true } : {}),
      },
    },
    'markdown',
  );
}

function formatAssistantMarkdownBody(message: Message): string | null {
  if (isHiddenAssistantMessage(message)) return null;
  const base = sessionMessageDisplayText(
    { ...message, content: sanitizeAssistantContent(message.content) },
    'markdown',
  );
  if (!base) return null;
  const starterOptions = readBotStarterOptions(message.agentMeta?.botStarterOptions);
  const withoutStarterOptions = stripStarterOptionList(base, starterOptions);
  const cleaned = withoutStarterOptions.trimEnd().replace(/^\s*[\r\n]/u, '');
  return cleaned || null;
}

export function formatExportableMarkdownSection(message: Message): string | null {
  if (isRewoundMessage(message) || isSubagentInternalMessage(message)) return null;
  if (message.role === 'user') {
    const body = formatUserMarkdownBody(message);
    return body ? `## User\n\n${closeUnclosedCodeFences(body)}` : null;
  }
  if (message.role === 'assistant') {
    const body = formatAssistantMarkdownBody(message);
    return body ? `## Cindy\n\n${closeUnclosedCodeFences(body)}` : null;
  }
  return null;
}

export function buildSessionMarkdownDocument(
  title: string,
  sectionsOldestFirst: readonly string[],
): string {
  const singleLineTitle = title.replace(/[\r\n]+/g, ' ').trim();
  const blocks = singleLineTitle ? [`# ${singleLineTitle}`, ...sectionsOldestFirst] : [...sectionsOldestFirst];
  return `${blocks.join('\n\n').trimEnd()}\n`;
}

function toOwnerStamp(owner: DataOwnerGeneration) {
  return { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
}

async function fetchActiveSession(
  sessionId: string,
  owner: DataOwnerGeneration,
  isStillCurrent: () => boolean,
): Promise<Session | null> {
  if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return null;
  const session = await getSession(sessionId, toOwnerStamp(owner));
  if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return null;
  if (!session || session.status === 'deleted') {
    throw createIpcError('NOT_FOUND', 'Session not found');
  }
  return session;
}

export async function exportSessionMarkdown(
  sessionId: string,
  t: (key: string) => string,
  isStillCurrent: () => boolean = () => true,
): Promise<SessionMarkdownExportResult> {
  const owner = getDataOwnerGeneration();
  const initialSession = await fetchActiveSession(sessionId, owner, isStillCurrent);
  if (!initialSession) return 'aborted';

  const sectionsNewestFirst: string[] = [];
  const completed = await forEachTaskMessagePageNewestFirst(sessionId, (page) => {
    if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return false;
    for (const message of page) {
      const section = formatExportableMarkdownSection(message);
      if (section) sectionsNewestFirst.push(section);
    }
    return true;
  });
  if (!completed || !isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return 'aborted';

  const latestSession = await fetchActiveSession(sessionId, owner, isStillCurrent);
  if (!latestSession) return 'aborted';

  if (sectionsNewestFirst.length === 0) return 'empty';

  const unnamedLabel = t('ccAgent.common.unnamedSession');
  const displayTitle =
    getSessionDisplayTitle(latestSession, unnamedLabel, t).trim() || unnamedLabel;
  const defaultFileName = sanitizeMarkdownExportFileName(displayTitle, unnamedLabel);
  const content = buildSessionMarkdownDocument(displayTitle, sectionsNewestFirst.reverse());

  if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return 'aborted';
  const result = await window.electronAPI.dialog.saveMarkdownFile({
    sessionId,
    defaultFileName,
    content,
  });
  if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return 'aborted';
  return result.status;
}
