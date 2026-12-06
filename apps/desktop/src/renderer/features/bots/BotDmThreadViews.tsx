/**
 * 私聊话题与群聊复用 ThreadPanel 和根消息行；原文放在话题 Session 的消息滚动区内
 * （回复、工具进度、确认、停止都在里面），所以这里不另做一套消息列表。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { isForegroundComposerEscapeLayer, registerComposerEscapeLayer } from '@/components/chat/composerEscapeLayers';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';
import { aroundClientId } from '@/lib/messageService';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import type { ComposerBotMention } from '@/lib/fileTypes';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { ThreadPanel, ThreadPanelRoot } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';
import { BotGroupTimelineItem } from './BotGroupTimelineItem';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { botDmThreadReadKey, markBotRead } from './botReadState';

function useRootMessage(rootSessionId: string, rootClientId: string, visible: boolean) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, rootSessionId, rootClientId]);
  const [fetched, setFetched] = useState<{ key: string; message: ChatMessage }>();
  const snapshot = useSyncExternalStore(
    (listener) => makerChatStore.subscribe(rootSessionId, listener),
    () => makerChatStore.getSnapshot(rootSessionId),
    () => makerChatStore.getSnapshot(rootSessionId),
  );
  const loaded = snapshot?.messages?.find(row => row.clientId === rootClientId && (row.role === 'user' || row.role === 'assistant'));
  const root = loaded ?? (fetched?.key === key ? fetched.message : null);
  const needsFetch = !root && visible && Boolean(rootSessionId && rootClientId);
  useEffect(() => {
    if (!needsFetch || !window.electronAPI?.localDb?.messages?.aroundClientId || !isDataOwnerGenerationCurrent(owner)) return;
    let cancelled = false;
    void aroundClientId(rootSessionId, rootClientId, { radius: 0 }).then(rows => {
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      const message = mapServerMessages(rows).find(row => row.clientId === rootClientId && (row.role === 'user' || row.role === 'assistant'));
      if (message) setFetched({ key, message });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [key, needsFetch, owner, rootClientId, rootSessionId]);
  return root;
}

export type BotDmThreadPanelState =
  | { kind: 'opening' }
  | { kind: 'ready'; sessionId: string }
  | { kind: 'failed'; message: string };

/**
 * The topic beside the private chat: its root message on top, then the topic's own task view.
 * Read while open — the newest companion reply in it counts as seen.
 */
export function BotDmThreadPanel({ bot, rootSessionId, rootClientId, state, mentions, lastAssistantAt, replyCount, onRetry, onClose, resize, embedded = false, visible = true }: {
  bot: BotChatIdentity;
  rootSessionId: string;
  rootClientId: string;
  state: BotDmThreadPanelState;
  mentions: readonly ComposerBotMention[];
  /** The topic's latest companion reply, from the timeline's topic list. */
  lastAssistantAt: number | null;
  replyCount?: number;
  onRetry: () => void;
  onClose: () => void;
  /** Drag and arrow-key sizing supplied by the host, shared with group topics. */
  resize?: ThreadPanelResize;
  embedded?: boolean;
  /** False when hosted in a background or collapsed RightSidebar tab so unread dots are not silently cleared. */
  visible?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const pluginUi = usePluginUiMessageCandidates();
  const root = useRootMessage(rootSessionId, rootClientId, visible);
  const panelRef = useRef<HTMLElement>(null);
  const threadSessionId = state.kind === 'ready' ? state.sessionId : null;

  // Seen only while the window AND tab actually show it: a reply that arrived while hidden is read on return.
  useEffect(() => {
    if (!threadSessionId || !visible) return;
    const markRead = () => {
      if (document.visibilityState !== 'visible') return;
      markBotRead(botDmThreadReadKey(threadSessionId), Math.max(Date.now(), lastAssistantAt ?? 0));
    };
    markRead();
    document.addEventListener('visibilitychange', markRead);
    window.addEventListener('focus', markRead);
    return () => {
      document.removeEventListener('visibilitychange', markRead);
      window.removeEventListener('focus', markRead);
    };
  }, [lastAssistantAt, threadSessionId, visible]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const isActive = () => panel.contains(document.activeElement);
    let unregister = registerComposerEscapeLayer(panel, isActive);
    const onFocusIn = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && panel.contains(event.relatedTarget)) return;
      unregister();
      unregister = registerComposerEscapeLayer(panel, isActive);
    };
    panel.addEventListener('focusin', onFocusIn);
    return () => {
      panel.removeEventListener('focusin', onFocusIn);
      unregister();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const panel = panelRef.current;
      if (!panel || !isForegroundComposerEscapeLayer(panel)) return;
      // The task view's own overlays (menus, approvals) close first.
      if (document.activeElement?.closest('[role="dialog"],[role="menu"]')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const isBot = root?.role === 'assistant';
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
            showActions={false}
            onChanged={() => undefined}
          />
        </section>
      ) : (
        <p className="py-3 text-12 text-[var(--text-tertiary)]">
          {t('bots.dmThread.rootNotLoaded')}
        </p>
      )}
  </ThreadPanelRoot>;
  return (
    <ThreadPanel embedded={embedded} panelRef={panelRef} rootClientId={rootClientId} onClose={onClose} resize={resize}>
      <div className="flex min-h-0 flex-1 flex-col">
        {state.kind === 'ready' ? (
          <CCAgentSessionView
            key={state.sessionId}
            sessionIdProp={state.sessionId}
            messageStreamHeader={threadRoot}
            compact
            compactToolbar
            hideRuntimeControls={isSidebarWindow()}
            focusComposerOnOpen={visible}
            viewVisible={visible}
            navigationMode="sidebar-embedded"
            sidebarTargetSessionId={rootSessionId}
            botIdentity={{ ...bot, sessionId: state.sessionId }}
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
                <p className="text-13 leading-5 text-[var(--text-secondary)]">{state.message}</p>
                <Button variant="secondary" size="sm" onClick={onRetry}>{t('bots.retry')}</Button>
              </div>
            )}
          </>
        )}
      </div>
    </ThreadPanel>
  );
}
