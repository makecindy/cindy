import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { parseConversationSearchJump } from '../../../shared/conversationSearchJump';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import {
  useRightSidebarCollapsed,
  useRightSidebarVisibleTabId,
  useRightSidebarHost,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { beginDmThreadOpen, supersedeDmThreadOpen } from '@/features/right-sidebar/lib/dmThreadOpenIntent';
import { requestRightSidebarVisibility } from '@/features/right-sidebar/lib/sidebarCommands';
import { openDmThreadTab } from '@/features/right-sidebar/lib/openTopicTab';
import { getBucket as getSidebarTabBucket, subscribe as subscribeSidebarTabs } from '@/features/right-sidebar/store';
import { makerChatStore } from '@/lib/makerChatStore';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { ComposerBotMention } from '@/lib/fileTypes';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { BotDmThreadIndexPanel, type BotDmThreadIndexRow } from './BotDmThreadIndexPanel';
import { BotDmThreadPanel, type BotDmThreadPanelState } from './BotDmThreadViews';
import { isBotDmThreadUnread, isDmThreadUnavailable, useBotDmThreadList } from './botDmThreads';
import { useLocalPinnedDmTopics, type BotDmPinnedTopic, type BotDmPinnedTopicsValue } from './pinnedDmTopicSource';
import { BotDmThreadsProvider, type BotDmThreadsValue } from './botDmThreadsContext';
import { hydrateDmThreadTabState } from './botGroupSidebarSession';
import { useBotProfiles, type BotProfile } from './botStore';
import { followDmTopicTitles, getConfirmedDmTopicTitle, newTopicTitle, topicTabTitle } from './dmTopicTitle';
import { useDmTopicListHandover } from './useDmTopicListHandover';
import { useThreadPanelResize } from './useThreadPanelResize';
import { BOT_DM_THREAD_PARAM } from './botDmThreadRoute';


const TITLE_LIMIT = 60;

function topicTitle(text: string | undefined): string {
  const line = text?.replace(/\s+/g, ' ').trim() ?? '';
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line;
}

const NO_THREAD_OPEN_ANIMATION = () => {};
const NO_SESSIONS: BotProfile['sessions'] = [];

export function BotDmThreadHost({ enabled, bot, rootSessionId, mentions, children }: {
  enabled: boolean;
  bot: BotChatIdentity;
  rootSessionId: string;
  mentions: readonly ComposerBotMention[];
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const windowShown = useWindowShown();
  const focused = useSplitPaneFocus();
  const rightSidebarHost = useRightSidebarHost();
  const rightSidebarCollapsed = useRightSidebarCollapsed(rightSidebarHost);
  const useNativeSidebar = Boolean(enabled && rightSidebarHost && focused);
  const [searchParams, setSearchParams] = useSearchParams();
  const profile = useBotProfiles().find((candidate) => candidate.id === bot.id);
  const topicProjections = useMemo(() => (profile?.sessions ?? []).filter((session) =>
    session.role === 'thread' && session.status !== 'deleted' && session.threadRoot?.rootSessionId === rootSessionId), [profile?.sessions, rootSessionId]);
  const topicSessionIds = useMemo(() => topicProjections.map((session) => session.id).sort(), [topicProjections]);
  const { threads, unavailable, reload, readVersion } = useBotDmThreadList(bot.id, rootSessionId, topicSessionIds, enabled && windowShown);

  const sidebarBucket = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        useNativeSidebar
          ? subscribeSidebarTabs((changedId) => {
              if (changedId === rootSessionId) listener();
            })
          : () => {},
      [rootSessionId, useNativeSidebar],
    ),
    () => (useNativeSidebar ? getSidebarTabBucket(rootSessionId) : null),
    () => null,
  );
  const visibleTopicTabId = useRightSidebarVisibleTabId(rightSidebarHost, rootSessionId);
  const nativeActiveTab = !rightSidebarCollapsed
    ? sidebarBucket?.tabs.find((tab) => tab.id === (visibleTopicTabId === undefined ? sidebarBucket.activeTabId : visibleTopicTabId))
    : undefined;
  const nativeThread = nativeActiveTab?.kind === 'dm-thread' ? hydrateDmThreadTabState(nativeActiveTab.state) : null;
  const nativeOpenRootClientId = nativeThread && (!nativeThread.rootSessionId || nativeThread.rootSessionId === rootSessionId)
    ? nativeThread.rootClientId || null : null;

  const historyAvailable = enabled && !window.electronAPI?.hostClientMode && !unavailable;
  const { indexOpen, setIndexOpen, handOver } = useDmTopicListHandover(rightSidebarCollapsed);
  const toggleIndex = useCallback(() => {
    supersedeDmThreadOpen();
    if (useNativeSidebar && rightSidebarHost && !rightSidebarHost.isCollapsed()) {
      requestRightSidebarVisibility('close', { sessionId: rootSessionId, userInitiated: true, animate: false });
    }
    setIndexOpen(previous => !previous);
  }, [rightSidebarHost, rootSessionId, setIndexOpen, useNativeSidebar]);
  const [open, setOpen] = useState<{ rootSessionId: string; rootClientId: string; state: BotDmThreadPanelState; focusMessageId?: string; focusNonce?: number } | null>(null);
  const threadLayoutRef = useRef<HTMLDivElement>(null);
  const threadResize = useThreadPanelResize(
    threadLayoutRef,
    indexOpen ? 'index' : useNativeSidebar ? null : (open?.rootClientId ?? null),
    NO_THREAD_OPEN_ANIMATION,
  );
  const openNativeThread = useCallback(
    (rootClientId: string, knownSessionId?: string | null, origin = rootSessionId, focusMessageId?: string, listedTitle?: string) => {
      const root = makerChatStore
        .getSnapshot(origin)
        .messages.find((message) => message.clientId === rootClientId);
      const existingProjection = profile?.sessions.find(
        (session) => session.role === 'thread' && session.status !== 'deleted' && session.threadRoot?.rootSessionId === origin
          && session.threadRoot.rootClientId === rootClientId && (!knownSessionId || session.id === knownSessionId),
      );
      const threadSessionId = knownSessionId ?? existingProjection?.id ?? null;
      void handOver((replacesList) => openDmThreadTab({
        botId: bot.id,
        sidebarSessionId: rootSessionId,
        rootSessionId: origin,
        rootClientId,
        ...(focusMessageId ? { focusMessageId } : {}),
        threadSessionId,
        title: topicTabTitle(getConfirmedDmTopicTitle(threadSessionId, undefined, listedTitle ?? existingProjection?.title))
          ?? newTopicTitle(root?.content),
        ...(replacesList ? { animate: false } : {}),
      }));
    },
    [bot.id, handOver, profile?.sessions, rootSessionId],
  );
  const attempt = useRef(0);
  const handledLink = useRef<string | null>(null);
  const linkIntent = useRef<{
    threadId: string;
    address: string;
    navigationKey: string;
    isCurrent: () => boolean;
  } | null>(null);
  const showExisting = useCallback((origin: string, rootClientId: string, sessionId: string) => {
    setOpen({ rootSessionId: origin, rootClientId, state: { kind: 'ready', sessionId } });
    handledLink.current = sessionId;
    setSearchParams((params) => {
      const next = new URLSearchParams(params);
      next.set(BOT_DM_THREAD_PARAM, sessionId);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const ensure = useCallback((rootClientId: string) => {
    supersedeDmThreadOpen();
    const request = ++attempt.current;
    const owner = getDataOwnerGeneration();
    setOpen({ rootSessionId, rootClientId, state: { kind: 'opening' } });
    const root = makerChatStore.getSnapshot(rootSessionId).messages.find((message) => message.clientId === rootClientId);
    void window.electronAPI.localDb.bots.dmThread.ensure({
      botId: bot.id, rootSessionId, rootClientId, title: topicTitle(root?.content),
    }).then((result) => {
      if (request !== attempt.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) {
        setOpen({ rootSessionId, rootClientId, state: { kind: 'failed', message: t(result.errorCode === 'ROOT_UNAVAILABLE'
          ? 'bots.dmThread.rootUnavailable' : 'bots.dmThread.openFailed') } });
        return;
      }
      showExisting(rootSessionId, rootClientId, result.sessionId);
      reload();
    }).catch((error) => {
      if (request !== attempt.current || !isDataOwnerGenerationCurrent(owner)) return;
      setOpen({ rootSessionId, rootClientId, state: isDmThreadUnavailable(error)
        ? { kind: 'unavailable' } : { kind: 'failed', message: t('bots.dmThread.openFailed') } });
    });
  }, [bot.id, reload, rootSessionId, showExisting, t]);

  const clearLink = useCallback(() => {
    setSearchParams((params) => {
      if (!params.has(BOT_DM_THREAD_PARAM)) return params;
      const next = new URLSearchParams(params);
      next.delete(BOT_DM_THREAD_PARAM);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const close = useCallback(() => {
    attempt.current += 1;
    setOpen(null);
    clearLink();
    reload();
  }, [clearLink, reload]);

  const linked = searchParams.get(BOT_DM_THREAD_PARAM);
  const location = useLocation();
  const jump = parseConversationSearchJump(location.state?.searchJump);
  const focusMessageId = jump && jump.sessionId === linked ? jump.messageClientId : undefined;
  const linkKey = focusMessageId ? JSON.stringify([linked, focusMessageId, location.key]) : linked;
  const address = location.pathname + location.search + location.hash;
  const needsDetail = historyAvailable && (indexOpen || Boolean(linked && !topicProjections.some(row => row.id === linked)));
  const [detail, setDetail] = useState<Pick<BotProfile, 'id' | 'sessions'> | null>();
  const [detailAttempt, setDetailAttempt] = useState(0);
  useEffect(() => {
    if (!windowShown) return;
    setDetail((previous) => (needsDetail && previous?.id === bot.id ? previous : undefined));
    if (!needsDetail) return;
    let current = true;
    const owner = getDataOwnerGeneration();
    const renamedWhileReading = new Map<string, string>();
    let reading = true;
    const unfollow = followDmTopicTitles((sessionId, title, deviceId) => {
      if (deviceId) return;
      if (reading) renamedWhileReading.set(sessionId, title);
      setDetail((previous) => previous?.sessions.some((session) => session.id === sessionId)
        ? { ...previous, sessions: previous.sessions.map((session) => session.id === sessionId ? { ...session, title } : session) }
        : previous);
    });
    const finish = (next: Pick<BotProfile, 'id' | 'sessions'> | null) => {
      if (current && isDataOwnerGenerationCurrent(owner)) setDetail(next);
      reading = false;
      renamedWhileReading.clear();
    };
    void window.electronAPI.localDb.bots.get(bot.id).then((value: unknown) => {
      const result = value as BotProfile | null;
      finish(result?.id === bot.id && Array.isArray(result.sessions) ? {
        ...result,
        sessions: result.sessions.map((session) => ({ ...session, title: renamedWhileReading.get(session.id) ?? session.title })),
      } : null);
    }).catch(() => finish(null));
    return () => { current = false; unfollow(); };
  }, [bot.id, detailAttempt, needsDetail, profile?.sessions, windowShown]);
  const detailTopics = useMemo(() => {
    const ended = new Set(profile?.sessions.filter((session) => session.status !== 'active' || session.threadLinkArchived)
      .map((session) => session.id));
    return (detail?.sessions ?? []).filter((session) => session.role === 'thread' && session.status === 'active'
      && !session.threadLinkArchived && !ended.has(session.id));
  }, [detail, profile?.sessions]);
  const openSessionId = open?.state.kind === 'ready' ? open.state.sessionId : null;
  useEffect(() => {
    if (!linked) { handledLink.current = null; linkIntent.current = null; return; }
    if (!enabled || handledLink.current === linkKey) return;
    const previous = linkIntent.current;
    const retry = previous?.navigationKey !== location.key && (previous?.address === address || Boolean(focusMessageId));
    const isCurrent = !previous || previous.threadId !== linked || retry
      ? beginDmThreadOpen(rootSessionId, linked)
      : previous.isCurrent;
    linkIntent.current = { threadId: linked, address, navigationKey: location.key, isCurrent };
    const projection = topicProjections.find(session => session.id === linked)
      ?? (historyAvailable ? detailTopics.find(session => session.id === linked) : undefined);
    if (!projection?.threadRoot) return;
    const origin = projection.threadRoot.rootSessionId;
    if (focusMessageId && (projection.status !== 'active' || projection.threadLinkArchived || origin !== rootSessionId)) return;
    handledLink.current = linkKey;
    if (!isCurrent()) {
      clearLink();
      return;
    }
    if (useNativeSidebar) {
      openNativeThread(projection.threadRoot.rootClientId, linked, origin, focusMessageId, projection.title);
      clearLink();
      return;
    }
    setIndexOpen(false);
    if (projection.status === 'active' && !projection.threadLinkArchived) {
      attempt.current += 1;
      setOpen({ rootSessionId: origin, rootClientId: projection.threadRoot.rootClientId,
        state: { kind: 'ready', sessionId: linked }, focusMessageId, focusNonce: attempt.current });
      return;
    }
    if (openSessionId === linked) return;
    if (origin === rootSessionId) ensure(projection.threadRoot.rootClientId);
    else {
      attempt.current += 1;
      showExisting(origin, projection.threadRoot.rootClientId, linked);
    }
  }, [address, clearLink, enabled, historyAvailable, ensure, linked, linkKey, location.key, focusMessageId, openNativeThread, openSessionId, detailTopics, rootSessionId, setIndexOpen, showExisting, topicProjections, useNativeSidebar]);

  const openListed = useCallback((topic: Pick<BotDmThreadIndexRow, 'sessionId' | 'rootSessionId' | 'rootClientId' | 'title'>) => {
    if (useNativeSidebar) {
      openNativeThread(topic.rootClientId, topic.sessionId, topic.rootSessionId, undefined, topic.title);
      return;
    }
    setIndexOpen(false);
    attempt.current += 1;
    showExisting(topic.rootSessionId, topic.rootClientId, topic.sessionId);
  }, [openNativeThread, setIndexOpen, showExisting, useNativeSidebar]);
  const pinnedTopics = useLocalPinnedDmTopics({
    sessions: profile?.sessions ?? NO_SESSIONS,
    indexed: detailTopics,
    rootSessionId,
    enabled: historyAvailable,
    visible: windowShown,
  });
  const openPinned = useCallback((topic: BotDmPinnedTopic) => {
    supersedeDmThreadOpen();
    openListed(topic);
  }, [openListed]);
  const pinned = useMemo<BotDmPinnedTopicsValue>(() => ({ topics: pinnedTopics, open: openPinned }), [openPinned, pinnedTopics]);

  const inlineOpenRootClientId = open?.rootSessionId === rootSessionId ? open.rootClientId : null;
  const value = useMemo<BotDmThreadsValue | null>(() => enabled ? {
    botId: bot.id,
    botName: bot.name,
    toggleIndex: historyAvailable ? toggleIndex : undefined,
    pinned,
    bot,
    rootSessionId,
    threads,
    openRootClientId: useNativeSidebar ? nativeOpenRootClientId : inlineOpenRootClientId,
    isUnread: (thread) => isBotDmThreadUnread(thread),
    openThread: (rootClientId) => {
      if (useNativeSidebar) {
        openNativeThread(rootClientId);
        return;
      }
      setIndexOpen(false);
      if (open?.rootSessionId !== rootSessionId || open.rootClientId !== rootClientId || open.state.kind === 'failed') ensure(rootClientId);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readVersion re-renders the unread dots
  } : null, [bot, historyAvailable, toggleIndex, enabled, ensure, inlineOpenRootClientId, nativeOpenRootClientId, open, openNativeThread, pinned, rootSessionId, setIndexOpen, threads, readVersion, useNativeSidebar]);

  const indexRows = useMemo(() => {
    if (!indexOpen) return [];
    return detailTopics.flatMap(session => {
      if (!session.threadRoot) return [];
      return [{ ...session, sessionId: session.id, ...session.threadRoot }];
    });
  }, [indexOpen, detailTopics]);
  const historyRoot = open && open.rootSessionId !== rootSessionId ? open.rootSessionId : null;
  const { threads: historyThreads } = useBotDmThreadList(
    bot.id, historyRoot, openSessionId ? [openSessionId] : [],
    historyAvailable && windowShown && !indexOpen && !useNativeSidebar && !!openSessionId,
  );
  const openThread = open ? (historyRoot ? historyThreads : threads).get(open.rootClientId) : undefined;
  return (
    <BotDmThreadsProvider value={value}>
      <div ref={threadLayoutRef} className="flex h-full min-w-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {enabled && unavailable && (useNativeSidebar || open?.state.kind !== 'unavailable') && (
            <p role="status" className="shrink-0 px-5 py-2 text-13 text-[var(--text-secondary)]">
              {t('bots.dmThread.clientUnavailable')}
            </p>
          )}
          {children}
        </div>
        {historyAvailable && indexOpen ? (
          <BotDmThreadIndexPanel
            botId={bot.id}
            rows={indexRows}
            status={detail === undefined ? 'loading' : detail === null ? 'failed' : 'ready'}
            resize={threadResize}
            onRetry={() => setDetailAttempt((attempt) => attempt + 1)}
            onClose={() => setIndexOpen(false)}
            onOpen={openListed}
          />
        ) : !useNativeSidebar && enabled && open ? (
          <BotDmThreadPanel
            key={JSON.stringify([open.rootSessionId, open.rootClientId])}
            visible={windowShown}
            bot={bot}
            rootSessionId={open.rootSessionId}
            sidebarSessionId={rootSessionId}
            rootClientId={open.rootClientId}
            state={open.state}
            focusMessageId={open.focusMessageId}
            focusNonce={open.focusNonce}
            mentions={mentions}
            replyCount={openThread?.replyCount}
            lastAssistantAt={open.state.kind === 'ready' && openThread?.sessionId === open.state.sessionId ? openThread.lastAssistantAt : undefined}
            onRetry={() => ensure(open.rootClientId)}
            onClose={close}
            resize={threadResize}
          />
        ) : null}
      </div>
    </BotDmThreadsProvider>
  );
}
