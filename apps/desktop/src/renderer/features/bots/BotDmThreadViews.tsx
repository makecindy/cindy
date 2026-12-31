import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { isDesktopOwnUserBubble } from '@/appearance/userBubblePreference';
import { parseOrcaCommunicationContent } from '@/components/chat/userMessageDisplayText';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isWindowShown } from '@/hooks/useWindowVisible';
import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import { makerChatStore, mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';
import { ApiError } from '@/lib/httpClient';
import { createLogger } from '@/lib/logger';
import { aroundClientId } from '@/lib/messageService';
import { extractIpcError } from '@/utils/ipcError';
import { clearSessionAttention, clearSystemSessionAttention, getSessionAttentionKind, isManualUnreadHeld, subscribeSessionCompletion } from '@/lib/sessionAttentionStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import type { ComposerBotMention } from '@/lib/fileTypes';
import type { Message } from '@/lib/ccAgent.types';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { useDmTopicTitle } from './dmTopicTitle';
import { hasBlockingEscapeOverlay, isPlainUnconsumedEscape } from '@/features/right-sidebar/plugins/web-browser/lib/browserCommentEscape';
import { ThreadPanel, ThreadPanelRoot } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';
import { BotGroupTimelineItem } from './BotGroupTimelineItem';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { botDmThreadReadKey, markBotRead } from './botReadState';
import { useRemotePeerConnection, useRemoteTopicReadsSupported, useRemoteTopicUnreadCount } from './remoteBotsSnapshot';
import { markRemoteBotRead } from './useRemoteBots';

const log = createLogger('BotDmThreadPanel');

function useRootMessage(rootSessionId: string, rootClientId: string, visible: boolean, deviceId?: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId ?? null, rootSessionId, rootClientId]);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; status: 'missing' | 'failed' | 'pending' } | { key: string; status: 'ready'; message: ChatMessage }>();
  const snapshot = useSyncExternalStore(
    (listener) => makerChatStore.subscribe(rootSessionId, listener),
    () => makerChatStore.getSnapshot(rootSessionId),
    () => makerChatStore.getSnapshot(rootSessionId),
  );
  const loaded = snapshot?.messages?.find(row => row.clientId === rootClientId && (row.role === 'user' || row.role === 'assistant'));
  const current = result?.key === key ? result : undefined;
  const root = loaded ?? (current?.status === 'ready' ? current.message : null);
  const needsFetch = !root && visible && Boolean(rootSessionId && rootClientId);
  useEffect(() => {
    if (!needsFetch || !isDataOwnerGenerationCurrent(owner)) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout>;
    const isCurrent = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    const read = async (retry: boolean) => {
      try {
        const rows = deviceId
          ? await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:messages:around-client-id', [rootSessionId, rootClientId, { radius: 0 }]) as Message[]
          : await aroundClientId(rootSessionId, rootClientId, { radius: 0 });
        if (!isCurrent()) return;
        const message = mapServerMessages(rows).find(row => row.clientId === rootClientId && (row.role === 'user' || row.role === 'assistant'));
        setResult(message ? { key, status: 'ready', message } : { key, status: 'missing' });
      } catch (error) {
        if (!isCurrent()) return;
        const code = error instanceof ApiError ? error.code : extractIpcError(error)?.code;
        if (code === 'NOT_FOUND') {
          setResult({ key, status: 'missing' });
        } else if (retry) {
          retryTimer = setTimeout(() => { if (isCurrent()) void read(false); }, 250);
        } else {
          setResult({ key, status: 'failed' });
        }
      }
    };
    setResult({ key, status: 'pending' });
    void read(true);
    return () => { cancelled = true; clearTimeout(retryTimer); };
  }, [attempt, deviceId, key, needsFetch, owner, rootClientId, rootSessionId]);
  return { root, status: current?.status ?? 'pending', retry: () => setAttempt(count => count + 1) };
}

export type BotDmThreadPanelState =
  | { kind: 'opening' }
  | { kind: 'unavailable' }
  | { kind: 'ready'; sessionId: string }
  | { kind: 'failed'; message: string };

export function BotDmThreadPanel({ focusMessageId, focusNonce, bot, rootSessionId, sidebarSessionId = rootSessionId, rootClientId, state, mentions, replyCount, lastAssistantAt, onRetry, onClose, resize, embedded = false, visible = true, deviceId }: {
  bot: BotChatIdentity;
  rootSessionId: string;
  deviceId?: string;
  sidebarSessionId?: string;
  rootClientId: string;
  state: BotDmThreadPanelState;
  mentions: readonly ComposerBotMention[];
  replyCount?: number;
  lastAssistantAt?: number | null;
  onRetry: () => void;
  onClose: () => void;
  resize?: ThreadPanelResize;
  embedded?: boolean;
  focusMessageId?: string;
  focusNonce?: number;
  visible?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const viewerAccountId = useOptionalAuthUser()?.id ?? null;
  const pluginUi = usePluginUiMessageCandidates();
  const { root, status: rootStatus, retry: retryRoot } = useRootMessage(rootSessionId, rootClientId, visible, deviceId);
  const panelRef = useRef<HTMLElement>(null);
  const threadSessionId = state.kind === 'ready' ? state.sessionId : null;
  const title = useDmTopicTitle(threadSessionId, deviceId);
  const jump = useMemo(() => threadSessionId && focusMessageId ? {
    kind: 'conversation-search' as const, sessionId: threadSessionId,
    messageId: focusMessageId, messageIdKind: 'clientId' as const, messageClientId: focusMessageId,
  } : null, [threadSessionId, focusMessageId, focusNonce]);
  const [consumed, setConsumed] = useState<typeof jump>(null);
  const consumeJump = useCallback(() => setConsumed(jump), [jump]);
  const pendingJump = visible && jump !== consumed ? jump : null;
  const remoteTopicUnread = useRemoteTopicUnreadCount(deviceId, bot.id);
  const remoteReadsSupported = useRemoteTopicReadsSupported(deviceId, bot.id);
  const connection = useRemotePeerConnection(deviceId);
  const reportable = !deviceId || isSidebarWindow() || remoteTopicUnread !== undefined;
  const readableThreadId = reportable && visible && !pendingJump ? threadSessionId : null;
  const completion = useAgentIslandActivity(deviceId ? '' : readableThreadId ?? '', 'completed');
  const readOwner = useRef(getDataOwnerGeneration());
  const activeThread = useRef<{ sessionId: string; token?: string } | null>(null);
  const token = completion?.attention ? completion.completionToken : undefined;

  useLayoutEffect(() => {
    activeThread.current = readableThreadId ? { sessionId: readableThreadId, token } : null;
    return () => { activeThread.current = null; };
  }, [readableThreadId, token]);

  const onReadThrough = useCallback((at: number, savedAt: number, finishedAt: number, confirmShown?: () => boolean) => {
    const active = activeThread.current;
    if (!threadSessionId || active?.sessionId !== threadSessionId || !Number.isFinite(at)) return;
    const canRead = () => activeThread.current === active && isDataOwnerGenerationCurrent(readOwner.current)
      && isWindowShown() && document.hasFocus();
    if (!canRead()) return;
    if (deviceId) {
      const readAt = confirmShown && (remoteTopicUnread === 0 || !confirmShown()) ? finishedAt : savedAt;
      if (readAt > 0 && (remoteTopicUnread !== undefined || isSidebarWindow())) markRemoteBotRead(deviceId, bot.id, readAt, threadSessionId, finishedAt);
      return;
    }
    markBotRead(botDmThreadReadKey(threadSessionId), at);
    if (!completion || !token || active.token !== token || isManualUnreadHeld(threadSessionId)) return;
    const restored = completion.startedAtMs === completion.lastActivityAtMs;
    if (at < Math.max(lastAssistantAt ?? 0, restored ? 0 : completion.startedAtMs ?? 0)) return;
    void window.electronAPI.localDb.bots.dmThread.list({ botId: bot.id, rootSessionId })
      .then(threads => {
        if (!canRead() || isManualUnreadHeld(threadSessionId)) return;
        const latest = threads.find(row => row.sessionId === threadSessionId && row.rootClientId === rootClientId)?.lastAssistantAt;
        if (latest == null || !Number.isFinite(latest) || at < latest) return;
        return window.electronAPI.notificationClearSessionAttention?.(threadSessionId, 'passive', token);
      })
      .catch(() => undefined);
  }, [bot.id, deviceId, remoteTopicUnread, remoteReadsSupported, connection, rootClientId, rootSessionId, threadSessionId, lastAssistantAt, completion, token]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isPlainUnconsumedEscape(event)) return;
      const panel = panelRef.current;
      const focused = document.activeElement;
      const target = event.target;
      if (!(target instanceof Element) || !panel?.contains(target) || !focused || !panel.contains(focused)) return;
      if (isEditableKeyboardTarget(target) || isEditableKeyboardTarget(focused)) return;
      if (focused.closest('[role="dialog"],[role="menu"]') || target.closest('[role="dialog"],[role="menu"]')) return;
      if (panel.querySelector('[data-user-message-edit], [data-composer-suggestion-panel]')) return;
      if (hasBlockingEscapeOverlay(document)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const localReadableThreadId = deviceId ? null : readableThreadId;
  const activeRead = useRef<((at: number) => void) | null>(null);
  const readAttempt = useRef(0);
  const [completionVersion, setCompletionVersion] = useState(0);
  const dismissedInForeground = useRef(false);
  useLayoutEffect(() => {
    const reset = () => {
      readAttempt.current++;
      dismissedInForeground.current = false;
    };
    reset();
    if (!localReadableThreadId) return;
    const unsubscribe = subscribeSessionCompletion(sessionId => {
      if (sessionId !== localReadableThreadId) return;
      reset();
      setCompletionVersion(version => version + 1);
    });
    window.addEventListener('blur', reset);
    return () => {
      unsubscribe();
      window.removeEventListener('blur', reset);
    };
  }, [localReadableThreadId]);

  const onLocalReadThrough = useCallback(function readThrough(at: number) {
    const isCurrent = () => activeRead.current === readThrough && isDataOwnerGenerationCurrent(readOwner.current)
      && isWindowShown() && document.hasFocus();
    if (!localReadableThreadId || !Number.isFinite(at) || !isCurrent()) return;
    const attempt = ++readAttempt.current;
    markBotRead(botDmThreadReadKey(localReadableThreadId), at);
    const covers = (latest: number | null | undefined) => typeof latest === 'number'
      && Number.isFinite(latest) && latest > 0 && at >= latest;
    if (isManualUnreadHeld(localReadableThreadId)) return;
    if (token && completion) {
      const restored = completion.startedAtMs === completion.lastActivityAtMs;
      if (at < Math.max(lastAssistantAt ?? 0, restored ? 0 : completion.startedAtMs ?? 0)) return;
    } else if (!covers(lastAssistantAt)) return;
    const kind = getSessionAttentionKind(localReadableThreadId);
    const retry = kind === undefined && window.electronAPI.platform === 'win32' && !dismissedInForeground.current;
    if (kind === 'awaiting' || (kind !== 'done' && !token && !retry)) return;

    void window.electronAPI.localDb.bots.dmThread.list({ botId: bot.id, rootSessionId }).then(rows => {
      if (attempt !== readAttempt.current || !isCurrent() || getSessionAttentionKind(localReadableThreadId) !== kind) return;
      const thread = rows.find(row => row.rootClientId === rootClientId && row.sessionId === localReadableThreadId);
      if (!covers(thread?.lastAssistantAt) || isManualUnreadHeld(localReadableThreadId)) return;
      const options = { dismissReadCompletions: true, expectedCompletionToken: token };
      if (kind !== 'done') {
        clearSystemSessionAttention(localReadableThreadId, 'passive', undefined, options);
      } else if (!clearSessionAttention(localReadableThreadId, { intent: 'passive', ...options })) {
        return;
      }
      dismissedInForeground.current = true;
    }).catch(error => {
      log.warn('Topic read confirmation failed', { code: extractIpcError(error)?.code ?? 'INTERNAL' });
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- MessageStream rechecks the visible reply when another done invalidates a pending read.
  }, [bot.id, localReadableThreadId, rootClientId, rootSessionId, lastAssistantAt, completion, token, completionVersion]);

  useLayoutEffect(() => {
    activeRead.current = onLocalReadThrough;
    return () => { activeRead.current = null; };
  }, [onLocalReadThrough]);

  const isBot = root?.role === 'assistant';
  const rootOwnBubble = Boolean(
    root?.role === 'user'
    && !parseOrcaCommunicationContent(root.content)
    && isDesktopOwnUserBubble(
      {
        sharedAuthorName: root.sharedAuthorName,
        sharedAuthorAccountId: root.sharedAuthorAccountId,
        sourcePlugin: root.sourcePlugin,
        automationOrigin: root.automationOrigin,
        hookSource: root.hookSource,
        isSyntheticTrigger: root.isSyntheticTrigger,
        isLocalPending: Boolean(root.isPendingPersist),
      },
      { accountId: viewerAccountId },
    ),
  );
  const threadRoot = <ThreadPanelRoot replyCount={replyCount}>
      {root ? (
        <section data-dm-thread-root="">
          <BotGroupTimelineItem
            pluginUi={pluginUi}
            message={{
              id: root.clientId, sequence: 0, kind: 'message',
              authorKind: isBot ? 'bot' : 'user', authorBotId: isBot ? bot.id : null,
              authorName: isBot ? bot.name : t('bots.dmThread.you'), content: root.content,
              mentions: { all: false, botIds: [] }, noticeCode: null, planId: null,
              files: [], attachments: [], createdAt: root.createdAt ? Date.parse(root.createdAt) : 0,
            }}
            continued={false}
            authorName={isBot ? bot.name : t('bots.dmThread.you')}
            avatar={{ name: bot.name, avatar: bot.avatar ?? null, avatarColor: bot.avatarColor ?? null }}
            members={[]}
            mentionLabels={[]}
            locale={i18n.language}
            shareScope={`bot-dm-root:${rootSessionId}:${rootClientId}`}
            sharing={false}
            ownBubble={rootOwnBubble}
            showActions={false}
            onChanged={() => undefined}
          />
        </section>
      ) : rootStatus === 'pending' ? (
        <Spinner size={18} role="status" aria-label={t('ccAgent.common.loading')} />
      ) : rootStatus === 'failed' ? (
        <Button variant="secondary" size="sm" onClick={retryRoot}>{t('bots.retry')}</Button>
      ) : (
        <p className="py-3 text-12 text-[var(--text-tertiary)]">
          {t('bots.dmThread.rootNotLoaded')}
        </p>
      )}
  </ThreadPanelRoot>;
  return (
    <ThreadPanel title={title} embedded={embedded} panelRef={panelRef} rootClientId={rootClientId} onClose={onClose} resize={resize}>
      <div className="flex min-h-0 flex-1 flex-col">
        {state.kind === 'ready' ? (
          <CCAgentSessionView
            key={state.sessionId}
            sessionIdProp={state.sessionId}
            dmThreadRootSessionId={deviceId ? undefined : rootSessionId}
            searchJumpProp={pendingJump}
            onSearchJumpConsumed={consumeJump}
            messageStreamHeader={threadRoot}
            compact
            compactToolbar
            hideRuntimeControls={isSidebarWindow()}
            focusComposerOnOpen={visible}
            viewVisible={visible}
            onBotReadThrough={readableThreadId ? (deviceId ? onReadThrough : onLocalReadThrough) : undefined}
            navigationMode="sidebar-embedded"
            sidebarTargetSessionId={sidebarSessionId}
            botIdentity={{ ...bot, sessionId: state.sessionId, dmThread: true }}
            botMentions={mentions}
          />
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4 pt-3">{threadRoot}</div>
            {state.kind === 'opening' ? (
              <div className="flex shrink-0 justify-center px-5 py-6">
                <Spinner size={18} className="text-[var(--text-tertiary)]" role="status" aria-label={t('ccAgent.common.loading')} />
              </div>
            ) : (
              <div role="alert" className="flex shrink-0 flex-col items-center gap-3 px-5 py-6 text-center">
                <p className="text-13 leading-5 text-[var(--text-secondary)]">{state.kind === 'unavailable' ? t('bots.dmThread.clientUnavailable') : state.message}</p>
                {state.kind === 'failed' && (
                  <Button variant="secondary" size="sm" onClick={onRetry}>{t('bots.retry')}</Button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </ThreadPanel>
  );
}
