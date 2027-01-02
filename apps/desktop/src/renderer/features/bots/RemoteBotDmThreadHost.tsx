import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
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
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { toast } from '@/lib/toast';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { BotDmThreadIndexPanel, type BotDmThreadIndexRow } from './BotDmThreadIndexPanel';
import type { BotDmThreadPanelState } from './BotDmThreadViews';
import { useBotDmThreadList } from './botDmThreads';
import { useRemotePinnedDmTopics, type BotDmPinnedTopic, type BotDmPinnedTopicsValue } from './pinnedDmTopicSource';
import { BotDmThreadsProvider, type BotDmThreadsValue } from './botDmThreadsContext';
import { hydrateDmThreadTabState } from './botGroupSidebarSession';
import {
  commitRemoteBotDmThreadSession,
  findRemoteBotDmTopic,
  resolveRemoteBotDmThreadSession,
  useRemoteBotDmThreadProfile,
  useRemoteBotDmTopicIndex,
} from './remoteBotDmThreads';
import { followDmTopicRead, getConfirmedDmTopicTitle, newTopicTitle, topicTabTitle } from './dmTopicTitle';
import { useDmTopicListHandover } from './useDmTopicListHandover';
import { useThreadPanelResize } from './useThreadPanelResize';

const BotDmThreadPanel = lazy(() => import('./BotDmThreadViews').then((module) => ({ default: module.BotDmThreadPanel })));
const TITLE_LIMIT = 60;
const NO_THREAD_OPEN_ANIMATION = () => {};

type ListedTopic = Pick<BotDmThreadIndexRow, 'sessionId' | 'rootClientId' | 'title'>;

async function readRootMessage(rootSessionId: string, rootClientId: string) {
  const { makerChatStore } = await import('@/lib/makerChatStore');
  return makerChatStore.getSnapshot(rootSessionId).messages.find((message) => message.clientId === rootClientId);
}

function topicTitle(text: string | undefined): string {
  const line = text?.replace(/\s+/g, ' ').trim() ?? '';
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line;
}

export function RemoteBotDmThreadHost({
  enabled,
  deviceId,
  deviceName,
  bot,
  rootSessionId,
  children,
}: {
  enabled: boolean;
  deviceId: string;
  deviceName?: string;
  bot: BotChatIdentity;
  rootSessionId: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const windowShown = useWindowShown();
  const focused = useSplitPaneFocus();
  const rightSidebarHost = useRightSidebarHost();
  const rightSidebarCollapsed = useRightSidebarCollapsed(rightSidebarHost);
  const { profile, supported } = useRemoteBotDmThreadProfile(deviceId, bot.id, enabled, rootSessionId);
  const active = enabled && supported;
  const useNativeSidebar = Boolean(active && rightSidebarHost && focused);
  const topicProjections = useMemo(() => (supported && profile ? profile.sessions : []).filter((session) =>
    session.role === 'thread' && session.status !== 'deleted'
      && session.threadRoot?.rootSessionId === rootSessionId), [profile, rootSessionId, supported]);
  const topicSessionIds = useMemo(() => topicProjections.map((session) => session.id).sort(), [topicProjections]);
  const { threads, unavailable, reload, readVersion } = useBotDmThreadList(
    bot.id,
    rootSessionId,
    topicSessionIds,
    active && windowShown,
    deviceId,
  );
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const projectionsRef = useRef(topicProjections);
  projectionsRef.current = topicProjections;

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
  const nativeOpenRootClientId = nativeThread && nativeThread.deviceId === deviceId
    && (!nativeThread.rootSessionId || nativeThread.rootSessionId === rootSessionId)
    ? nativeThread.rootClientId || null : null;

  const historyAvailable = active && !unavailable;
  const { indexOpen, setIndexOpen, handOver } = useDmTopicListHandover(rightSidebarCollapsed);
  const showIndex = historyAvailable && indexOpen;
  const index = useRemoteBotDmTopicIndex(deviceId, bot.id, rootSessionId, showIndex, windowShown);
  const { refresh: refreshIndex } = index;
  const { topics: pinnedTopics, refresh: refreshPinned } = useRemotePinnedDmTopics({
    deviceId,
    botId: bot.id,
    rootSessionId,
    profile,
    enabled: historyAvailable,
    visible: windowShown,
    indexOpen: showIndex,
    indexRows: showIndex && index.status === 'ready' ? index.rows : null,
  });
  const toggleIndex = useCallback(() => {
    supersedeDmThreadOpen();
    if (useNativeSidebar && rightSidebarHost && !rightSidebarHost.isCollapsed()) {
      requestRightSidebarVisibility('close', { sessionId: rootSessionId, userInitiated: true, animate: false });
    }
    setIndexOpen(previous => !previous);
  }, [rightSidebarHost, rootSessionId, setIndexOpen, useNativeSidebar]);
  const [open, setOpen] = useState<{ rootClientId: string; state: BotDmThreadPanelState } | null>(null);
  const threadLayoutRef = useRef<HTMLDivElement>(null);
  const threadResize = useThreadPanelResize(
    threadLayoutRef,
    showIndex ? 'index' : useNativeSidebar ? null : (open?.rootClientId ?? null),
    NO_THREAD_OPEN_ANIMATION,
  );
  const attempt = useRef(0);

  useEffect(() => {
    if (!active) {
      attempt.current += 1;
      setOpen(null);
      return;
    }
    return () => { attempt.current += 1; };
  }, [active]);

  const openNativeThread = useCallback((rootClientId: string, topic?: ListedTopic) => {
    const isCurrent = beginDmThreadOpen(rootSessionId);
    return handOver(async (replacesList) => {
      const listedTitle = getConfirmedDmTopicTitle(topic?.sessionId, deviceId, topic?.title);
      const root = listedTitle ? undefined : await readRootMessage(rootSessionId, rootClientId).catch(() => undefined);
      if (!isCurrent()) return null;
      const existingProjection = projectionsRef.current.find((session) =>
        session.threadRoot?.rootSessionId === rootSessionId && session.threadRoot.rootClientId === rootClientId);
      const knownSessionId = topic?.sessionId ?? threadsRef.current.get(rootClientId)?.sessionId ?? existingProjection?.id ?? null;
      return openDmThreadTab({
        botId: bot.id,
        sidebarSessionId: rootSessionId,
        rootSessionId,
        rootClientId,
        threadSessionId: knownSessionId,
        title: topicTabTitle(getConfirmedDmTopicTitle(knownSessionId, deviceId, topic?.title
          ?? remoteProjectsStore.getDeviceSessions(deviceId).find((session) => session.id === knownSessionId)?.title))
          ?? newTopicTitle(root?.content),
        deviceId,
        ...(deviceName ? { deviceName } : {}),
        botName: bot.name,
        ...(replacesList ? { animate: false } : {}),
      });
    });
  }, [bot.id, bot.name, deviceId, deviceName, handOver, rootSessionId]);

  const ensure = useCallback((rootClientId: string) => {
    supersedeDmThreadOpen();
    const request = ++attempt.current;
    const owner = getDataOwnerGeneration();
    setOpen({ rootClientId, state: { kind: 'opening' } });
    void (async () => {
      const root = await readRootMessage(rootSessionId, rootClientId).catch(() => undefined);
      if (request !== attempt.current || !isDataOwnerGenerationCurrent(owner)) return;
      const existingProjection = projectionsRef.current.find((session) =>
        session.threadRoot?.rootSessionId === rootSessionId && session.threadRoot.rootClientId === rootClientId);
      const knownSessionId = threadsRef.current.get(rootClientId)?.sessionId ?? existingProjection?.id ?? null;
      const keepReadTitle = knownSessionId ? followDmTopicRead(knownSessionId, deviceId) : null;
      const resolved = await resolveRemoteBotDmThreadSession({
        deviceId,
        botId: bot.id,
        rootSessionId,
        rootClientId,
        title: topicTitle(root?.content),
        knownSessionId,
        isCurrent: () => request === attempt.current && isDataOwnerGenerationCurrent(owner),
      }).catch(() => ({ ok: false as const, kind: 'failed' as const }));
      if (request !== attempt.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (!resolved.ok) {
        setOpen({
          rootClientId,
          state: resolved.kind === 'unavailable'
            ? { kind: 'unavailable' }
            : {
                kind: 'failed',
                message: t(resolved.kind === 'rootUnavailable' ? 'bots.dmThread.rootUnavailable' : 'bots.dmThread.openFailed'),
              },
        });
        return;
      }
      try {
        commitRemoteBotDmThreadSession(deviceId, deviceName, resolved.session);
      } catch {
        setOpen({ rootClientId, state: { kind: 'failed', message: t('bots.dmThread.openFailed') } });
        return;
      }
      if (resolved.session.id === knownSessionId) keepReadTitle?.(resolved.session.title);
      setOpen({ rootClientId, state: { kind: 'ready', sessionId: resolved.session.id } });
      reload();
    })();
  }, [bot.id, deviceId, deviceName, reload, rootSessionId, t]);

  const close = useCallback(() => {
    attempt.current += 1;
    setOpen(null);
    reload();
  }, [reload]);

  const threadBot = useMemo<BotChatIdentity>(() => ({
    id: bot.id,
    ...(bot.templateId ? { templateId: bot.templateId } : {}),
    ...(bot.deviceId ? { deviceId: bot.deviceId } : {}),
    ...(bot.deviceName ? { deviceName: bot.deviceName } : {}),
    name: bot.name,
    avatar: bot.avatar ?? null,
    avatarColor: bot.avatarColor ?? null,
  }), [bot.avatar, bot.avatarColor, bot.deviceId, bot.deviceName, bot.id, bot.name, bot.templateId]);

  const [selection, setSelection] = useState<{ topic: BotDmThreadIndexRow; failed: boolean } | null>(null);
  const isSelecting = useRef<() => boolean>(() => false);
  useEffect(() => showIndex ? () => {
    if (isSelecting.current()) supersedeDmThreadOpen();
    setSelection(null);
  } : undefined, [showIndex]);

  const openVerified = useCallback(async (topic: ListedTopic, isCurrent: () => boolean): Promise<'opened' | 'missing' | 'superseded'> => {
    const keepReadTitle = followDmTopicRead(topic.sessionId, deviceId);
    const session = await findRemoteBotDmTopic(deviceId, topic.sessionId);
    if (!isCurrent()) return 'superseded';
    if (!session) return 'missing';
    if (useNativeSidebar) {
      const opening = openNativeThread(topic.rootClientId, topic);
      keepReadTitle(session.title);
      return await opening ? 'opened' : 'superseded';
    }
    commitRemoteBotDmThreadSession(deviceId, deviceName, session);
    keepReadTitle(session.title);
    attempt.current += 1;
    setOpen({ rootClientId: topic.rootClientId, state: { kind: 'ready', sessionId: session.id } });
    setIndexOpen(false);
    return 'opened';
  }, [deviceId, deviceName, openNativeThread, setIndexOpen, useNativeSidebar]);

  const openIndexed = useCallback((topic: BotDmThreadIndexRow) => {
    if (selection && !selection.failed && selection.topic.sessionId === topic.sessionId && isSelecting.current()) return;
    const isLatest = beginDmThreadOpen(rootSessionId, topic.sessionId);
    const owner = getDataOwnerGeneration();
    const isCurrent = () => isLatest() && isDataOwnerGenerationCurrent(owner);
    isSelecting.current = isCurrent;
    const checking = { topic, failed: false };
    const settle = (next: typeof selection) => setSelection(current => current === checking ? next : current);
    setSelection(checking);
    void (async () => {
      const outcome = await openVerified(topic, isCurrent);
      if (outcome === 'opened') return;
      settle(null);
      if (outcome === 'missing') refreshIndex();
    })().catch(() => {
      settle(isCurrent() ? { topic, failed: true } : null);
    });
  }, [openVerified, refreshIndex, rootSessionId, selection]);

  const [openingPinnedId, setOpeningPinnedId] = useState<string | null>(null);
  const openPinned = useCallback((topic: BotDmPinnedTopic) => {
    const isLatest = beginDmThreadOpen(rootSessionId, topic.sessionId);
    const owner = getDataOwnerGeneration();
    const isCurrent = () => isLatest() && isDataOwnerGenerationCurrent(owner);
    setOpeningPinnedId(topic.sessionId);
    void openVerified(topic, isCurrent).then((outcome) => {
      if (outcome !== 'missing') return;
      refreshIndex();
      refreshPinned();
    }, () => {
      if (isCurrent()) toast.error(t('bots.dmThread.openFailed'));
    }).finally(() => setOpeningPinnedId((current) => current === topic.sessionId ? null : current));
  }, [openVerified, refreshIndex, refreshPinned, rootSessionId, t]);
  const pinned = useMemo<BotDmPinnedTopicsValue>(() => ({
    deviceId,
    topics: pinnedTopics,
    openingSessionId: openingPinnedId,
    open: openPinned,
  }), [deviceId, openPinned, openingPinnedId, pinnedTopics]);

  const value = useMemo<BotDmThreadsValue | null>(() => active ? {
    botId: bot.id,
    botName: bot.name,
    toggleIndex: historyAvailable ? toggleIndex : undefined,
    pinned,
    bot: threadBot,
    rootSessionId,
    threads,
    openRootClientId: useNativeSidebar ? nativeOpenRootClientId : (open?.rootClientId ?? null),
    isUnread: () => false,
    openThread: (rootClientId) => {
      if (useNativeSidebar) {
        void openNativeThread(rootClientId);
        return;
      }
      setIndexOpen(false);
      if (open?.rootClientId === rootClientId && open.state.kind !== 'failed') return;
      ensure(rootClientId);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readVersion re-renders the unread dots
  } : null, [active, bot.id, bot.name, ensure, historyAvailable, nativeOpenRootClientId, open, openNativeThread, pinned, readVersion, rootSessionId, setIndexOpen, threads, threadBot, toggleIndex, useNativeSidebar]);
  const openThread = open ? threads.get(open.rootClientId) : undefined;

  return (
    <BotDmThreadsProvider value={value}>
      <div ref={threadLayoutRef} className="flex h-full min-h-0 min-w-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {active && unavailable && (useNativeSidebar || open?.state.kind !== 'unavailable') && (
            <p role="status" className="shrink-0 px-5 py-2 text-13 text-[var(--text-secondary)]">
              {t('bots.dmThread.clientUnavailable')}
            </p>
          )}
          {children}
        </div>
        {showIndex ? (
          <BotDmThreadIndexPanel
            botId={bot.id}
            deviceId={deviceId}
            rows={index.rows}
            status={index.status}
            resize={threadResize}
            openingSessionId={selection && !selection.failed ? selection.topic.sessionId : null}
            onOpen={openIndexed}
            onRetryOpen={selection?.failed ? () => openIndexed(selection.topic) : undefined}
            onRetry={index.retry}
            onClose={() => setIndexOpen(false)}
          />
        ) : !useNativeSidebar && active && open ? (
          <Suspense fallback={null}>
            <BotDmThreadPanel
              key={JSON.stringify([deviceId, rootSessionId, open.rootClientId])}
              visible={windowShown}
              deviceId={deviceId}
              bot={threadBot}
              rootSessionId={rootSessionId}
              sidebarSessionId={rootSessionId}
              rootClientId={open.rootClientId}
              state={open.state}
              mentions={[]}
              replyCount={openThread?.replyCount}
              onRetry={() => ensure(open.rootClientId)}
              onClose={close}
              resize={threadResize}
            />
          </Suspense>
        ) : null}
      </div>
    </BotDmThreadsProvider>
  );
}
