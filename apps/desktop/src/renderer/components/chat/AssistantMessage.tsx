import { BotChatReplyTarget } from '@/features/bots/BotChatQuoteViews';
import { BotBuddyReplyPill, BotStartedTasksFooter, type BotStartedTask, type ReplyAccessPrompt } from './BotStartedTasks';
import type { BuddyLetterReplyTarget } from '@/features/bots/botConversationPresentation';
import { useBotChatQuote } from '@/features/bots/botChatQuoteContext';
import { botReplyQuoteFor } from '@/features/bots/botDmQuote';
import { hasDraftFrame, hasRichAnswer, richAnswerText } from '@cindy/maker-shared/rich-answer';
import { BotLearningFooter } from '@/features/bots/BotLearningFooter';
import { MemoryReadsFooter } from '@/components/memory/MemoryReadsFooter';
import { BotStarterOptions } from '@/features/bots/BotStarterOptions';
import { stripStarterOptionList } from '../../../shared/botStarterOptions';
import { BotSessionTaskResultCard } from '@/features/bots/BotSessionTaskResultCard';
import { BotDmThreadPreview } from '@/features/bots/BotDmThreadPreview';
import { useBotDmThreadForMessage } from '@/features/bots/botDmThreadsContext';
import { botTaskResultKey, type BotCollaborationMeta } from '@cindy/maker-shared/botCollaboration';

import { ChatBubble, CHAT_BUBBLE_COLUMN_CLASS } from './ChatBubble';
import { memo, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { FailedSamplingNotice } from './FailedSamplingNotice';
import { ModelMismatchNotice } from './ModelMismatchNotice';
import type { ModelMismatchInfo } from '../../../shared/modelMismatch';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import { getGhostCardEntry, subscribeGhostCards } from '@/cindy-brain/ghostCardStore';
import { CARD_EXPAND_TOGGLE_EVENT, GhostToolCard } from './GhostToolCard';
import { visibleReadingBlock } from './pluginMessageDocument';
import type { KnownLocalFileRef } from '@/lib/localPathResolver';
import type { AgentKind as RendererAgentKind } from '@/lib/ccAgent.types';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import type { RegionalMoney } from '../../../shared/regionalMoney';
import { isPluginEngineKind } from '../../../shared/pluginEngines';
import { useAgentCapabilities, type AgentKind as MakerAgentKind } from '@/hooks/useAgentCapabilities';
import { useSessionFileOrigin } from './ChatSessionFileContext';
import { originDeviceId } from '@/lib/sessionFileOrigin';
import { buildSessionMessageDeepLink } from '@/lib/deepLink';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { insertSessionLinkIntoComposer } from '@/lib/composerActionsBus';
import { MarkdownRenderer, readMessageBlocks } from './MarkdownRenderer';
import { canReuseSyntax } from './remarkMessageSnapshot';
import { MessageActionContext, PluginMessageBody, PluginMessageSurface } from '@/cindy-brain/PluginMessageSurface';
import { handleAssistantCopy } from '@/lib/assistantSelectionCopy';
import { MessageActionBar } from './MessageActionBar';
import { PluginUiSlot, renderPluginUiBody, type PluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { shareSelectionStore } from './shareSelectionStore';
import { useForkAtMessage } from './useForkAtMessage';
import { useDeleteMessage } from './useDeleteMessage';
import {
  isInteractiveSessionNavigationMode,
  useSessionNavigationMode,
} from '@/features/cc-agent/embeddedSessionNavigation';

const USE_LINE_COMMIT_STREAMING: boolean = false;

function splitAtLastNewline(text: string): { committedText: string; pendingLine: string } {
  const idx = text.lastIndexOf('\n');
  if (idx < 0) return { committedText: '', pendingLine: text };
  return {
    committedText: text.slice(0, idx + 1),
    pendingLine: text.slice(idx + 1),
  };
}

const StreamingBody = memo(function StreamingBody({
  workingDir,
  content,
  localFileRefs,
  currentSessionId,
  currentSessionTitle,
  streamFadeKey,
  allowPrivilegedLinks,
}: {
  workingDir: string;
  content: string;
  localFileRefs?: readonly KnownLocalFileRef[];
  currentSessionId?: string;
  currentSessionTitle?: string | null;
  streamFadeKey?: string;
  allowPrivilegedLinks: boolean;
}) {
  const { committedText, pendingLine } = useMemo(
    () => splitAtLastNewline(content),
    [content],
  );
  return (
    <>
      {committedText && (
        <MarkdownRenderer
            renderRichAnswers
          workingDir={workingDir}
          content={committedText}
          isStreaming
          streamFadeKey={streamFadeKey}
          localFileRefs={localFileRefs}
          currentSessionId={currentSessionId}
          currentSessionTitle={currentSessionTitle}
          allowPrivilegedLinks={allowPrivilegedLinks}
        />
      )}
      {pendingLine && (
        <span className="whitespace-pre-wrap break-words">{pendingLine}</span>
      )}
    </>
  );
});

export function assistantDisplayContent(content: string, botStarterOptions?: readonly string[]): string {
  return stripStarterOptionList(stripGoalVerdictBlock(content), botStarterOptions ?? []);
}

interface AssistantMessageProps {
  messageSnapshot?: object;
  pluginUi: PluginUiMessageCandidates;
  workingDir: string;
  allowPrivilegedLinks?: boolean;
  localFileRefs?: readonly KnownLocalFileRef[];
  currentSessionId?: string;
  currentSessionTitle?: string | null;
  content: string;
  isStreaming?: boolean;
  createdAt?: string;
  messageClientId?: string;
  replyToClientId?: string;
  agentKind?: RendererAgentKind | 'acp';
  remoteHostId?: string | null;
  forkBlocked?: boolean;
  cloudOnly?: boolean;
  sessionRunning?: boolean;
  showActionBar?: boolean;
  simplifiedBotConversation?: boolean;
  failedSamplingAttempt?: boolean;
  botLearning?: unknown;
  memoryReads?: unknown;
  botStarterOptions?: string[];
  starterOptionsLocked?: boolean;
  botTaskResults?: BotCollaborationMeta[];
  botStartedTasks?: readonly BotStartedTask[];
  replyAccess?: readonly ReplyAccessPrompt[];
  turnMoney?: RegionalMoney;
  turnCostUsd?: number;
  turnCostIsEstimate?: boolean;
  userTurnMoney?: RegionalMoney;
  userTurnCostUsd?: number;
  userTurnCostIsEstimate?: boolean;
  turnUsageDetails?: TurnUsageDetails;
  userTurnUsageDetails?: TurnUsageDetails;
  modelMismatch?: ModelMismatchInfo;
  ghostReplyPending?: boolean;
  buddyLetterReplyTarget?: BuddyLetterReplyTarget;
}

export const AssistantMessage = memo(function AssistantMessage({
  messageSnapshot,
  pluginUi,
  workingDir,
  allowPrivilegedLinks = true,
  localFileRefs,
  currentSessionId,
  currentSessionTitle,
  content,
  failedSamplingAttempt,
  isStreaming,
  createdAt,
  messageClientId,
  replyToClientId,
  agentKind,
  remoteHostId,
  forkBlocked,
  cloudOnly = false,
  sessionRunning,
  showActionBar = false,
  simplifiedBotConversation = false,
  botTaskResults,
  botStartedTasks,
  replyAccess,
  botLearning,
  memoryReads,
  botStarterOptions,
  starterOptionsLocked,
  turnMoney,
  turnCostUsd,
  turnCostIsEstimate,
  userTurnMoney,
  userTurnCostUsd,
  userTurnCostIsEstimate,
  turnUsageDetails,
  userTurnUsageDetails,
  modelMismatch,
  ghostReplyPending,
  buddyLetterReplyTarget,
}: AssistantMessageProps) {
  const { t } = useTranslation();
  const renderCardEntry = useSyncExternalStore(subscribeGhostCards, () =>
    messageClientId ? getGhostCardEntry(messageClientId) : undefined,
  );
  const ghostRenderCard = renderCardEntry?.status === 'ready' ? renderCardEntry : null;
  const [showOriginal, setShowOriginal] = useState(false);
  const [buddyReplyExpanded, setBuddyReplyExpanded] = useState(false);

  const makerKind: MakerAgentKind = agentKind === 'codex' || agentKind === 'pi' ? agentKind : 'claude-code';
  const pluginEngineTask = isPluginEngineKind(agentKind);
  const sessionFileOrigin = useSessionFileOrigin();
  const { capabilities } = useAgentCapabilities(
    pluginEngineTask ? null : makerKind,
    currentSessionId ? originDeviceId(sessionFileOrigin) : undefined,
  );
  const remoteDeviceId = originDeviceId(sessionFileOrigin) ?? null;
  const isRemote = Boolean(remoteHostId);
  const sharedGuest = isSharedTaskPeer(remoteDeviceId ?? '');
  const learningSurface = sharedGuest
    ? 'task-readonly'
    : simplifiedBotConversation
      ? 'teammate'
      : 'task';
  const memoryTargetDeviceId = sharedGuest ? null : remoteDeviceId;
  const forkSupported =
    !isRemote && (pluginEngineTask || !agentKind || (capabilities?.fork?.supported ?? true));
  const handleFork = useForkAtMessage({
    sessionId: currentSessionId,
    messageClientId,
    forkBlocked: forkBlocked || isStreaming,
  });
  const handleDelete = useDeleteMessage({
    sessionId: currentSessionId,
    messageClientId,
    blocked: sessionRunning || isStreaming,
  });
  const navigationMode = useSessionNavigationMode();
  const canFork =
    !cloudOnly &&
    isInteractiveSessionNavigationMode(navigationMode) &&
    Boolean(currentSessionId && messageClientId) &&
    forkSupported;
  const messageDeepLink = currentSessionId && messageClientId
    ? buildSessionMessageDeepLink(currentSessionId, messageClientId, {
        deviceId: getStickySessionDeviceId(currentSessionId),
      })
    : undefined;
  const handleShareAsImage = useMemo(
    () =>
      currentSessionId && messageClientId
        ? () => shareSelectionStore.enter(currentSessionId, messageClientId)
        : undefined,
    [currentSessionId, messageClientId],
  );
  const botQuote = useBotChatQuote(simplifiedBotConversation ? currentSessionId : undefined);
  const handleAddToChat = useCallback(() => {
    if (botQuote && messageClientId) {
      const quote = botReplyQuoteFor({ clientId: messageClientId, role: 'assistant', content });
      if (quote) botQuote.quote(quote);
      return;
    }
    if (!currentSessionId || !messageDeepLink) return;
    insertSessionLinkIntoComposer({
      targetSessionId: currentSessionId,
      href: messageDeepLink,
      ...(cloudOnly ? { messageText: content } : {}),
    });
  }, [botQuote, cloudOnly, content, currentSessionId, messageClientId, messageDeepLink]);

  const displayContent = assistantDisplayContent(content, botStarterOptions);
  const messageBody = useRef<HTMLDivElement>(null);
  const allowMessageAction = pluginUi.messageAccess && !isStreaming && showActionBar && !ghostRenderCard &&
    !isRemote && !sharedGuest && !remoteDeviceId && !ghostReplyPending;
  const richReply = !isStreaming && (allowMessageAction || !!messageSnapshot) && hasRichAnswer(content);
  const syntaxSnapshot = useMemo(() => {
    if (isStreaming || richReply) return;
    return messageSnapshot ?? (allowMessageAction && canReuseSyntax(displayContent) ? {} : undefined);
  }, [isStreaming, richReply, messageSnapshot, allowMessageAction, displayContent]);
  const surface = useMemo(() => allowMessageAction && currentSessionId && messageClientId
    ? new PluginMessageSurface(currentSessionId, messageClientId, displayContent,
      () => readMessageBlocks(displayContent, allowPrivilegedLinks, syntaxSnapshot), !richReply,
      () => visibleReadingBlock(messageBody.current)?.dispatchEvent(new CustomEvent(CARD_EXPAND_TOGGLE_EVENT, { bubbles: true })))
    : null, [allowMessageAction, currentSessionId, messageClientId, displayContent, allowPrivilegedLinks, syntaxSnapshot, richReply]);
  const streamFadeKey = messageClientId
    ? `${currentSessionId ?? ''}\u0000${messageClientId}`
    : undefined;

  const botBubble = simplifiedBotConversation
    && Boolean(content.trim() || failedSamplingAttempt || ghostRenderCard);
  const buddyReplyCapsule = simplifiedBotConversation
    && Boolean(buddyLetterReplyTarget)
    && !isStreaming
    && !failedSamplingAttempt
    && !ghostRenderCard
    && !replyAccess?.length
    && !(botStarterOptions && botStarterOptions.length > 0)
    && Boolean(displayContent.trim());
  const buddyReplyPreview = useMemo(
    () => (buddyReplyCapsule
      ? richAnswerText(displayContent).split('\n').find((line) => line.trim())?.trim() ?? ''
      : ''),
    [buddyReplyCapsule, displayContent],
  );
  const buddyReplyPill = buddyReplyCapsule && buddyLetterReplyTarget ? (
    <BotBuddyReplyPill
      senderSessionId={buddyLetterReplyTarget.senderSessionId}
      senderTitle={buddyLetterReplyTarget.senderTitle ?? null}
      hostSessionId={currentSessionId}
      preview={buddyReplyPreview}
      expanded={buddyReplyExpanded}
      onToggle={() => setBuddyReplyExpanded((value) => !value)}
    />
  ) : null;
  const dmThread = useBotDmThreadForMessage(simplifiedBotConversation && !sharedGuest ? currentSessionId : undefined, messageClientId);

  const copyText = !isStreaming && showActionBar ? richAnswerText(content) : '';
  const actionBar = !isStreaming && showActionBar ? (
    <MessageActionBar
      pluginUi={pluginUi}
      sessionId={currentSessionId}
      clientId={messageClientId}
      createdAt={createdAt}
      copyText={copyText}
      copyLinkText={messageDeepLink}
      align="left"
      simplifiedBotConversation={simplifiedBotConversation}
      readAloudMessage={!sharedGuest && !ghostReplyPending && currentSessionId && messageClientId
        ? { sessionId: currentSessionId, messageId: messageClientId, text: displayContent === content ? copyText : richAnswerText(displayContent) }
        : undefined}
      companionFooter={botBubble}
      replyAction={dmThread && botBubble ? {
        inline: true,
        onClick: dmThread.open,
        label: dmThread.thread
          ? t('bots.groupChat.server.openTopic', { count: dmThread.thread.replyCount })
          : t('bots.groupChat.server.startTopic'),
      } : undefined}
      onFork={!sharedGuest && canFork ? handleFork : undefined}
      onAddToChat={messageDeepLink ? handleAddToChat : undefined}
      onShareAsImage={handleShareAsImage}
      onDelete={!cloudOnly && !sharedGuest && currentSessionId && messageClientId ? handleDelete : undefined}
      turnMoney={turnMoney}
      turnCostUsd={turnCostUsd}
      turnCostIsEstimate={turnCostIsEstimate}
      userTurnMoney={userTurnMoney}
      userTurnCostUsd={userTurnCostUsd}
      userTurnCostIsEstimate={userTurnCostIsEstimate}
      turnUsageDetails={userTurnUsageDetails ?? turnUsageDetails}
    />
  ) : null;

  const buddyReplyCollapsed = Boolean(buddyReplyCapsule) && !buddyReplyExpanded;
  return (
    <MessageActionContext.Provider value={surface}><div
      data-selection-quote-scope=""
      className={cn(
        'flex w-full flex-col items-start gap-1.5',
        !buddyReplyCollapsed && 'group/message',
        !buddyReplyCollapsed && botBubble && 'chat-bubble-layout',
      )}
      onCopy={handleAssistantCopy}
    >
      {buddyReplyCapsule ? buddyReplyPill : null}
      {buddyReplyCollapsed ? null : <>
      <ChatBubble
        data-plugin-appearance-region
        data-plugin-appearance-speaker="assistant"
        bare={!botBubble}
        {...(botBubble ? { 'data-bot-reply-bubble': '' } : {})}
        className={botBubble ? cn(CHAT_BUBBLE_COLUMN_CLASS, (hasRichAnswer(content) || hasDraftFrame(content)) ? 'w-full' : 'w-fit') : undefined}
      >
        {botBubble && botQuote && messageClientId ? (
          <BotChatReplyTarget message={{ clientId: messageClientId, replyToClientId }} context={botQuote} />
        ) : null}
        {failedSamplingAttempt && <FailedSamplingNotice />}
        <div data-selection-quote-body="" data-selection-quote-role="assistant" className="contents" ref={messageBody}>
          <PluginMessageBody surface={surface}>
          {renderPluginUiBody(pluginUi.messageBody ? { position: 'message.body', role: 'assistant', sessionId: currentSessionId, clientId: messageClientId,
            disabled: !!ghostRenderCard || !!remoteHostId,
            context: () => ({ message: { clientId: messageClientId, role: 'assistant', content, isStreaming } }) } : undefined,
          ghostRenderCard && messageClientId && !showOriginal ? (
            <GhostToolCard
              callId={messageClientId}
              ghostId={ghostRenderCard.ghostId}
              toolName=""
              toolInput={undefined}
              html={ghostRenderCard.html}
              height={ghostRenderCard.height}
              running={false}
              sessionId={currentSessionId}
            />
          ) : isStreaming && USE_LINE_COMMIT_STREAMING && !hasRichAnswer(content) && !hasDraftFrame(content) ? (
            <StreamingBody
              workingDir={workingDir}
              content={displayContent}
              localFileRefs={localFileRefs}
              currentSessionId={currentSessionId}
              currentSessionTitle={currentSessionTitle}
              streamFadeKey={streamFadeKey}
              allowPrivilegedLinks={allowPrivilegedLinks}
            />
          ) : (
            <MarkdownRenderer
              messageSnapshot={syntaxSnapshot}
              renderRichAnswers
              workingDir={workingDir}
              content={displayContent}
              isStreaming={isStreaming}
              streamFadeKey={streamFadeKey}
              galleryMessageKey={messageClientId}
              localFileRefs={localFileRefs}
              currentSessionId={currentSessionId}
              currentSessionTitle={currentSessionTitle}
              allowPrivilegedLinks={allowPrivilegedLinks}
            />
          ))}
          </PluginMessageBody>
        </div>
        {pluginUi.turnFooter && !isStreaming && showActionBar && <PluginUiSlot position="turn.footer" sessionId={currentSessionId} clientId={messageClientId} role="assistant" />}
        {ghostRenderCard && (
          <button
            type="button"
            onClick={() => setShowOriginal((v) => !v)}
            className="mt-1 text-11 underline decoration-dotted underline-offset-2"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {showOriginal ? t('chat.ghostHook.viewGhostCard') : t('chat.ghostHook.viewOriginal')}
          </button>
        )}
        {ghostReplyPending && !ghostRenderCard && (
          <div className="mt-1 flex items-center gap-1.5 text-11" style={{ color: 'var(--text-tertiary)' }}>
            <span className="inline-flex animate-spin motion-reduce:animate-none">
              <Loader2 size={11} />
            </span>
            {t('chat.ghostHook.processing')}
          </div>
        )}
        {!sharedGuest && (botStartedTasks?.length || replyAccess) ? (
          <BotStartedTasksFooter tasks={botStartedTasks ?? []} replyAccess={replyAccess}
            hostSessionId={currentSessionId} messageClientId={messageClientId} />
        ) : null}
        {modelMismatch && <ModelMismatchNotice mismatch={modelMismatch} />}
      </ChatBubble>
      {botBubble && actionBar}
      {dmThread?.thread && !isStreaming ? (
        <BotDmThreadPreview thread={dmThread.thread} bot={dmThread.bot} unread={dmThread.unread} onOpen={dmThread.open} />
      ) : null}
      {simplifiedBotConversation && !isStreaming && content.trim() && botStarterOptions?.length
        ? <BotStarterOptions options={botStarterOptions} locked={starterOptionsLocked === true} /> : null}
      {!isStreaming && content.trim()
        && (simplifiedBotConversation || (Array.isArray(botLearning) && botLearning.length > 0)) && (
        <BotLearningFooter
          receipts={botLearning}
          surface={learningSurface}
          task={workingDir ? { workingDir, remoteHostId } : undefined}
          remoteDeviceId={memoryTargetDeviceId}
        />
      )}
      {!isStreaming && content.trim() && Array.isArray(memoryReads) && memoryReads.length > 0 && (
        <MemoryReadsFooter
          reads={memoryReads}
          surface={learningSurface}
          task={workingDir ? { workingDir, remoteHostId } : undefined}
          remoteDeviceId={memoryTargetDeviceId}
          compactTop={Array.isArray(botLearning) && botLearning.length > 0}
        />
      )}
      {simplifiedBotConversation && !isStreaming && botTaskResults?.length ? (
        <div className="w-full max-w-[560px] min-w-0" data-bot-task-results>
          {botTaskResults.map(card => <BotSessionTaskResultCard key={botTaskResultKey(card)}
            data={{ ...card }} sessionId={currentSessionId} attached />)}
        </div>
      ) : null}
      {!botBubble && actionBar}
      </>}
    </div></MessageActionContext.Provider>
  );
});
import { isSharedTaskPeer } from '@cindy/device-link';
