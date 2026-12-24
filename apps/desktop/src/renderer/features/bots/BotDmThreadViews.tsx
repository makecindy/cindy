import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { isDesktopOwnUserBubble } from '@/appearance/userBubblePreference';
import { parseOrcaCommunicationContent } from '@/components/chat/userMessageDisplayText';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';
import { ApiError } from '@/lib/httpClient';
import { aroundClientId } from '@/lib/messageService';
import type { Message } from '@/lib/ccAgent.types';
import { extractIpcError } from '@/utils/ipcError';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import type { ComposerBotMention } from '@/lib/fileTypes';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { ThreadPanel, ThreadPanelRoot } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';
import { BotGroupTimelineItem } from './BotGroupTimelineItem';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { botDmThreadReadKey, markBotRead } from './botReadState';

function useRootMessage(rootSessionId: string, rootClientId: string, visible: boolean, deviceId?: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, rootSessionId, rootClientId]);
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
        if ((error instanceof ApiError ? error.code : extractIpcError(error)?.code) === 'NOT_FOUND') {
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

export interface BotDmThreadIndexRow {
  sessionId: string;
  rootSessionId: string;
  rootClientId: string;
  title: string;
  updatedAt: number;
}

export function BotDmThreadIndexPanel({ rows, status, resize, onOpen, onClose }: {
  rows: readonly BotDmThreadIndexRow[];
  status: 'loading' | 'failed' | 'ready';
  resize: ThreadPanelResize;
  onOpen: (row: BotDmThreadIndexRow) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <ThreadPanel title={t('bots.groupChat.server.thread.indexTitle')} resize={resize} onClose={onClose}>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {rows.map(row => (
          <button key={row.sessionId} type="button"
            className="block w-full rounded-lg px-3 py-2 text-left hover:bg-[var(--surface-hover)]"
            onClick={() => onOpen(row)}>
            <span className="block truncate text-13 text-[var(--text-primary)]">{row.title || t('bots.groupChat.server.topic')}</span>
            <span className="text-12 text-[var(--text-secondary)]">{new Date(row.updatedAt).toLocaleDateString()}</span>
          </button>
        ))}
        {rows.length === 0 && <p className="p-3 text-13 text-[var(--text-secondary)]">
          {status === 'loading' ? t('bots.groupChat.server.thread.syncingHistory')
            : status === 'failed' ? t('bots.dmThread.openFailed') : t('bots.groupChat.server.thread.indexEmptySearch')}
        </p>}
      </div>
    </ThreadPanel>
  );
}

export function BotDmThreadPanel({ bot, rootSessionId, sidebarSessionId = rootSessionId, rootClientId, state, mentions, lastAssistantAt, replyCount, onRetry, onClose, resize, embedded = false, visible = true, deviceId, readOnly }: {
  bot: BotChatIdentity;
  rootSessionId: string;
  sidebarSessionId?: string;
  rootClientId: string;
  state: BotDmThreadPanelState;
  mentions: readonly ComposerBotMention[];
  lastAssistantAt: number | null;
  replyCount?: number;
  onRetry: () => void;
  onClose: () => void;
  resize?: ThreadPanelResize;
  embedded?: boolean;
  visible?: boolean;
  deviceId?: string;
  readOnly?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const viewerAccountId = useOptionalAuthUser()?.id ?? null;
  const pluginUi = usePluginUiMessageCandidates();
  const { root, status: rootStatus, retry: retryRoot } = useRootMessage(rootSessionId, rootClientId, visible, deviceId);
  const panelRef = useRef<HTMLElement>(null);
  const threadSessionId = state.kind === 'ready' ? state.sessionId : null;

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
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!panelRef.current?.contains(document.activeElement)) return;
      if (document.activeElement?.closest('[role="dialog"],[role="menu"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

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
            sidebarTargetSessionId={sidebarSessionId}
            botIdentity={{ ...bot, sessionId: state.sessionId }}
            botMentions={mentions}
            readOnly={readOnly}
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
