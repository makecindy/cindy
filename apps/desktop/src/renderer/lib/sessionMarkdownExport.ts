import { isRuntimeNoticeMeta } from '@cindy/maker-shared/runtime-notice';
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
import {
  createGoalVerdictMarkdownTracker,
  forEachTaskMessagePageNewestFirst,
  type GoalVerdictMode,
} from '@/lib/workLouderCodexTaskActions';
import {
  answeredAsyncQuestionRequestId,
  askQuestionOptions,
  asyncQuestionReplyDisplayText,
  classifyAskUserCard,
  codexImportUserContentForDisplay,
  isAnsweredAsyncQuestionClientId,
  isAsyncQuestionReplyClientId,
  normalizeAskQuestions,
  normalizeAskSkippedKeys,
  placeAnsweredAsyncQuestionsAtReplies,
  presentAskAnswerItem,
  type AsyncQuestionPlacementRole,
} from '@cindy/maker-shared/interaction';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import {
  parseOrcaCommunicationContent,
  resolveUserDisplayText,
} from '@cindy/maker-shared/message-search';
import { readMessageSourcePlugin } from '@cindy/maker-shared/message-source';
import { richAnswerText } from '@cindy/maker-shared/rich-answer';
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
const DEFAULT_EXPORT_LABELS: Record<string, string> = {
  'chat.askUserQuestion.unanswered': 'Unanswered',
  'chat.askUserQuestion.skippedAnswer': 'Skipped',
  'chat.askUserQuestion.withdrawn': 'No longer needs an answer',
  'chat.planReviewBubble.title': 'Plan review',
  'chat.planReviewBubble.approved': 'Approved',
  'chat.planReviewBubble.revisionRequested': 'Revision requested',
  'chat.planReviewBubble.expired': 'Expired',
  'chat.planReviewBubble.cancelled': 'Cancelled',
  'chat.planReviewBubble.pendingHint': 'Agent is waiting for plan approval…',
  'chat.planReviewBubble.feedbackLabel': 'Feedback:',
  'chat.planReviewBubble.noFeedback': '(no feedback provided)',
};

const defaultTranslate = (key: string): string => DEFAULT_EXPORT_LABELS[key] ?? key;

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
  if (isRuntimeNoticeMeta(meta)) return true;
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

function parseCardRecord(content: unknown): Record<string, unknown> | null {
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    return content as Record<string, unknown>;
  }
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function readAskUserImageNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const mimeType = typeof item.mimeType === 'string' ? item.mimeType : '';
    const hasMedia =
      (typeof item.url === 'string' && item.url.length > 0) ||
      (typeof item.base64 === 'string' && item.base64.length > 0);
    if (!mimeType || !hasMedia) continue;
    const name =
      typeof item.originalName === 'string' && item.originalName.trim()
        ? item.originalName.trim()
        : typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : `image-${names.length + 1}`;
    names.push(name);
  }
  return names;
}

function parseAskUserCard(message: Message) {
  const card = parseCardRecord(message.content);
  if (!card) return null;

  const rawStatus = typeof card.status === 'string' ? card.status : undefined;
  const requestId =
    typeof card.requestId === 'string' && card.requestId.trim() ? card.requestId.trim() : null;
  const questions = normalizeAskQuestions(card.questions);
  const rawAnswers = parseCardRecord(card.answers);
  const answers: Record<string, string> = {};
  if (rawAnswers) {
    for (const [key, value] of Object.entries(rawAnswers)) {
      if (typeof value === 'string') answers[key] = value;
    }
  }
  const skippedKeys = normalizeAskSkippedKeys(card.skippedKeys);
  const imageNames = rawStatus === 'answered' ? readAskUserImageNames(card.images) : [];
  const legacyQuestion =
    questions.length === 0 && typeof card.question === 'string' ? card.question : undefined;
  const legacyReply = typeof card.reply === 'string' ? card.reply : null;
  const withdrawalReason =
    typeof card.withdrawalReason === 'string' ? card.withdrawalReason : undefined;

  const hasLegacyReply = typeof card.reply === 'string' && card.reply.trim().length > 0;
  const hasAnswerOrSkip = Boolean(
    Object.keys(answers).length > 0 ||
      (skippedKeys && skippedKeys.length > 0) ||
      imageNames.length > 0 ||
      hasLegacyReply,
  );
  const resolvedStatus: 'answered' | 'expired' =
    rawStatus === 'answered' && hasAnswerOrSkip ? 'answered' : 'expired';

  const classification = classifyAskUserCard({
    status: resolvedStatus,
    questions: questions.length > 0 ? questions : undefined,
    legacyQuestion,
    legacyReply,
    answers,
    skippedKeys,
    withdrawalReason,
  });

  return { requestId, resolvedStatus, classification, imageNames };
}

function quoteMarkdownBlock(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

function formatAskUserMarkdownSection(
  message: Message,
  t: (key: string) => string,
): string | null {
  const parsed = parseAskUserCard(message);
  if (!parsed || parsed.classification.items.length === 0) return null;

  const { resolvedStatus, classification, imageNames } = parsed;
  const itemBlocks: string[] = [];

  for (let index = 0; index < classification.items.length; index += 1) {
    const item = classification.items[index];
    const options = askQuestionOptions(item.question);
    const showImages =
      resolvedStatus === 'answered' &&
      imageNames.length > 0 &&
      index === classification.items.length - 1;
    const effectiveStatus = showImages && item.status !== 'withdrawn' ? 'answered' : item.status;
    const parts: string[] = [];
    const questionText = item.question.question.trim();
    if (questionText) {
      parts.push(quoteMarkdownBlock(questionText));
    }

    if (effectiveStatus === 'withdrawn') {
      parts.push(
        classification.withdrawalReason
          ? `${t('chat.askUserQuestion.withdrawn')} · ${classification.withdrawalReason}`
          : t('chat.askUserQuestion.withdrawn'),
      );
    } else if (effectiveStatus === 'unanswered') {
      parts.push(t('chat.askUserQuestion.unanswered'));
    } else if (effectiveStatus === 'skipped') {
      parts.push(t('chat.askUserQuestion.skippedAnswer'));
    } else {
      const displayAnswers = item.answerItems
        .map((answer) => presentAskAnswerItem(answer, options).displayLabel.trim())
        .filter(Boolean);
      if (displayAnswers.length === 1) {
        parts.push(displayAnswers[0]);
      } else if (displayAnswers.length > 1) {
        parts.push(
          displayAnswers.map((entry) => `- ${entry.replace(/\r?\n/g, '\n  ')}`).join('\n'),
        );
      }
      if (showImages) {
        parts.push(imageNames.join(' · '));
      }
    }

    if (parts.length > 0) {
      itemBlocks.push(parts.join('\n\n'));
    }
  }

  if (itemBlocks.length === 0) return null;
  const hasUserResponse =
    classification.answeredCount > 0 ||
    classification.skippedCount > 0 ||
    (resolvedStatus === 'answered' && imageNames.length > 0);
  const heading = hasUserResponse ? '## User' : '## Cindy';
  return `${heading}\n\n${closeUnclosedCodeFences(itemBlocks.join('\n\n'))}`;
}

function formatPlanReviewMarkdownSection(
  message: Message,
  t: (key: string) => string,
): string | null {
  const card = parseCardRecord(message.content);
  if (!card) return null;

  const rawStatus = typeof card.status === 'string' ? card.status : undefined;
  const resolvedStatus: 'pending' | 'approved' | 'revised' | 'expired' | 'cancelled' =
    rawStatus === 'pending'
      ? 'pending'
      : rawStatus === 'approved'
        ? 'approved'
        : rawStatus === 'revised'
          ? 'revised'
          : rawStatus === 'cancelled'
            ? 'cancelled'
            : 'expired';
  const plan =
    typeof card.plan === 'string' ? card.plan.trimEnd().replace(/^\s*[\r\n]/u, '') : '';
  const feedback = typeof card.feedback === 'string' ? card.feedback.trim() : '';
  const title = t('chat.planReviewBubble.title');

  if (resolvedStatus === 'pending') {
    const header = `**${title}**`;
    const pendingHint = t('chat.planReviewBubble.pendingHint');
    const body = plan ? `${header}\n\n${pendingHint}\n\n${plan}` : `${header}\n\n${pendingHint}`;
    return `## Cindy\n\n${closeUnclosedCodeFences(body)}`;
  }

  if (resolvedStatus === 'revised') {
    const header = `**${title} — ${t('chat.planReviewBubble.revisionRequested')}**`;
    const body = feedback
      ? `${header}\n\n${t('chat.planReviewBubble.feedbackLabel')}\n\n${feedback}`
      : `${header}\n\n${t('chat.planReviewBubble.noFeedback')}`;
    return `## User\n\n${closeUnclosedCodeFences(body)}`;
  }

  if (resolvedStatus === 'approved') {
    const header = `**${title} — ${t('chat.planReviewBubble.approved')}**`;
    const body = plan ? `${header}\n\n${plan}` : header;
    return `## Cindy\n\n${closeUnclosedCodeFences(body)}`;
  }

  if (plan) {
    const statusLabel =
      resolvedStatus === 'cancelled'
        ? t('chat.planReviewBubble.cancelled')
        : t('chat.planReviewBubble.expired');
    const header = `**${title} — ${statusLabel}**`;
    return `## Cindy\n\n${closeUnclosedCodeFences(`${header}\n\n${plan}`)}`;
  }

  return null;
}

function formatUserMarkdownBody(
  message: Message,
  allowAnsweredAsyncReply = false,
): string | null {
  if (
    (!allowAnsweredAsyncReply && isAnsweredAsyncQuestionClientId(message.clientId)) ||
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

function formatAssistantMarkdownBody(
  message: Message,
  goalVerdicts: GoalVerdictMode = 'hide',
): string | null {
  if (isHiddenAssistantMessage(message)) return null;
  const base = sessionMessageDisplayText(message, 'markdown', goalVerdicts);
  if (!base) return null;
  const flattened = stripInternalWebCitations(richAnswerText(base));
  const starterOptions = readBotStarterOptions(message.agentMeta?.botStarterOptions);
  const withoutStarterOptions = stripStarterOptionList(flattened, starterOptions);
  const cleaned = withoutStarterOptions.trimEnd().replace(/^\s*[\r\n]/u, '');
  return cleaned || null;
}

export function formatExportableMarkdownSection(
  message: Message,
  t: (key: string) => string = defaultTranslate,
  goalVerdicts: GoalVerdictMode = 'hide',
): string | null {
  if (isRewoundMessage(message) || isSubagentInternalMessage(message)) return null;
  if (message.role === 'user') {
    const body = formatUserMarkdownBody(message);
    return body ? `## User\n\n${closeUnclosedCodeFences(body)}` : null;
  }
  if (message.role === 'assistant') {
    const body = formatAssistantMarkdownBody(message, goalVerdicts);
    return body ? `## Cindy\n\n${closeUnclosedCodeFences(body)}` : null;
  }
  if (message.role === 'ask_user') {
    return formatAskUserMarkdownSection(message, t);
  }
  if (message.role === 'plan_review') {
    return formatPlanReviewMarkdownSection(message, t);
  }
  return null;
}

function classifyMessageForAsyncPlacement(message: Message): AsyncQuestionPlacementRole {
  if (message.role === 'ask_user') {
    const parsed = parseAskUserCard(message);
    if (
      parsed?.requestId &&
      parsed.resolvedStatus === 'answered' &&
      parsed.classification.items.length > 0
    ) {
      return { kind: 'answered-ask', requestId: parsed.requestId };
    }
    return null;
  }
  if (message.role === 'user') {
    const requestId = answeredAsyncQuestionRequestId(message.clientId);
    return requestId ? { kind: 'answer-reply', requestId } : null;
  }
  return null;
}

export function buildExportableMarkdownSections(
  messagesOldestFirst: readonly Message[],
  t: (key: string) => string = defaultTranslate,
): string[] {
  const visibleMessages = messagesOldestFirst.filter(
    (message) => !isRewoundMessage(message) && !isSubagentInternalMessage(message),
  );
  const coveredAskRequestIds = new Set<string>();
  for (const message of visibleMessages) {
    if (message.role !== 'ask_user') continue;
    const parsed = parseAskUserCard(message);
    if (
      parsed?.requestId &&
      parsed.resolvedStatus === 'answered' &&
      parsed.classification.items.length > 0
    ) {
      coveredAskRequestIds.add(parsed.requestId);
    }
  }

  const orderedMessages = placeAnsweredAsyncQuestionsAtReplies(
    visibleMessages,
    classifyMessageForAsyncPlacement,
  );
  const tracker = createGoalVerdictMarkdownTracker();
  for (let index = orderedMessages.length - 1; index >= 0; index -= 1) {
    const message = orderedMessages[index];
    const goalVerdicts = tracker.observe(message);
    if (message.role === 'user' && isAnsweredAsyncQuestionClientId(message.clientId)) {
      const requestId = answeredAsyncQuestionRequestId(message.clientId);
      if (requestId && coveredAskRequestIds.has(requestId)) continue;
      const body = formatUserMarkdownBody(message, true);
      if (body) tracker.record(`## User\n\n${closeUnclosedCodeFences(body)}`);
      continue;
    }
    const section = formatExportableMarkdownSection(message, t, goalVerdicts);
    const hiddenSection =
      goalVerdicts === 'preserve' && message.role === 'assistant'
        ? formatExportableMarkdownSection(message, t, 'hide')
        : undefined;
    tracker.record(section, hiddenSection);
  }
  return tracker.finish().reverse();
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

  const messagesNewestFirst: Message[] = [];
  const completed = await forEachTaskMessagePageNewestFirst(sessionId, (page) => {
    if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return false;
    for (const message of page) {
      if (!isRewoundMessage(message) && !isSubagentInternalMessage(message)) {
        messagesNewestFirst.push(message);
      }
    }
    return true;
  });
  if (!completed || !isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return 'aborted';

  const latestSession = await fetchActiveSession(sessionId, owner, isStillCurrent);
  if (!latestSession) return 'aborted';

  const sectionsOldestFirst = buildExportableMarkdownSections(
    messagesNewestFirst.reverse(),
    t,
  );
  if (sectionsOldestFirst.length === 0) return 'empty';

  const unnamedLabel = t('ccAgent.common.unnamedSession');
  const displayTitle =
    getSessionDisplayTitle(latestSession, unnamedLabel, t).trim() || unnamedLabel;
  const defaultFileName = sanitizeMarkdownExportFileName(displayTitle, unnamedLabel);
  const content = buildSessionMarkdownDocument(displayTitle, sectionsOldestFirst);

  if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return 'aborted';
  const result = await window.electronAPI.dialog.saveMarkdownFile({
    sessionId,
    defaultFileName,
    content,
  });
  if (!isDataOwnerGenerationCurrent(owner) || !isStillCurrent()) return 'aborted';
  return result.status;
}
