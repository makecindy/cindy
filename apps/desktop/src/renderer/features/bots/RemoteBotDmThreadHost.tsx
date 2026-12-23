import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { Session } from '@/lib/ccAgent.types';
import type { ComposerBotMention } from '@/lib/fileTypes';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { BotDmThreadIndexPanel, BotDmThreadPanel } from './BotDmThreadViews';
import { isBotDmThreadUnread } from './botDmThreads';
import { BotDmThreadsProvider, type BotDmThreadsValue } from './botDmThreadsContext';
import { BOT_DM_THREAD_PARAM } from './botDmThreadRoute';
import { botDmThreadReadKey, getBotLastReadAt, subscribeBotReadState } from './botReadState';
import { hydrateRemoteBotDmTopic, readRemoteBotDmTopicSessions, useRemoteBotDmThreads } from './remoteBotDmThreads';
import { useThreadPanelResize } from './useThreadPanelResize';

const NO_MENTIONS: readonly ComposerBotMention[] = [];
const NO_THREAD_OPEN_ANIMATION = () => {};

interface OpenTopic {
  rootSessionId: string;
  rootClientId: string;
  sessionId: string | null;
  phase: 'opening' | 'ready' | 'failed';
  message?: string;
}

export function RemoteBotDmThreadHost({ bot, deviceId, deviceName, rootSessionId, online, children }: {
  bot: BotChatIdentity;
  deviceId: string;
  deviceName: string;
  rootSessionId: string;
  online: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const shown = useWindowShown();
  const [searchParams, setSearchParams] = useSearchParams();
  const [open, setOpen] = useState<OpenTopic | null>(null);
  const [indexOpen, setIndexOpen] = useState(false);
  const [readVersion, setReadVersion] = useState(0);
  const { data, read, refresh } = useRemoteBotDmThreads({
    deviceId, botId: bot.id, rootSessionId, online, shown, browsing: indexOpen || open !== null,
  });
  const connected = data !== null;
  const attempt = useRef(0);
  const topicToRestore = useRef(searchParams.get(BOT_DM_THREAD_PARAM));
  useEffect(() => () => { attempt.current += 1; }, []);
  useEffect(() => subscribeBotReadState(() => setReadVersion(version => version + 1)), []);

  const setLink = useCallback((sessionId: string | null) => {
    setSearchParams((params) => {
      if (params.get(BOT_DM_THREAD_PARAM) === sessionId) return params;
      const next = new URLSearchParams(params);
      if (sessionId) next.set(BOT_DM_THREAD_PARAM, sessionId);
      else next.delete(BOT_DM_THREAD_PARAM);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const openTopic = useCallback((root: Pick<OpenTopic, 'rootSessionId' | 'rootClientId'>, knownSessionId: string | null) => {
    const request = ++attempt.current;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => request === attempt.current && isDataOwnerGenerationCurrent(owner);
    let sessionId = knownSessionId;
    const show = (phase: OpenTopic['phase'], message?: string) => {
      if (isCurrent()) setOpen({ rootSessionId: root.rootSessionId, rootClientId: root.rootClientId, sessionId, phase, message });
    };
    setIndexOpen(false);
    setLink(sessionId);
    show('opening');
    void (async () => {
      if (!sessionId) {
        const result = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:dm-thread:ensure', [{
          botId: bot.id, rootSessionId: root.rootSessionId, rootClientId: root.rootClientId,
        }]) as { ok: true; sessionId: string } | { ok: false; errorCode?: string };
        if (!isCurrent()) return;
        if (!result.ok) {
          show('failed', t(result.errorCode === 'ROOT_UNAVAILABLE' ? 'bots.dmThread.rootUnavailable' : 'bots.dmThread.openFailed'));
          return;
        }
        sessionId = result.sessionId;
      }
      const topic = (await read())?.topics.find(row => row.sessionId === sessionId
        && row.rootSessionId === root.rootSessionId && row.rootClientId === root.rootClientId);
      if (!isCurrent()) return;
      const ready = topic ? await hydrateRemoteBotDmTopic(deviceId, deviceName, topic.sessionId, isCurrent) : false;
      if (!isCurrent()) return;
      if (ready) setLink(sessionId);
      show(ready ? 'ready' : 'failed', t('bots.dmThread.openFailed'));
    })().catch(() => show('failed', t('bots.dmThread.openFailed')));
  }, [bot.id, deviceId, deviceName, read, setLink, t]);

  const close = useCallback(() => {
    attempt.current += 1;
    setOpen(null);
    setLink(null);
    refresh();
  }, [refresh, setLink]);

  useEffect(() => {
    if (online) return;
    setIndexOpen(false);
    attempt.current += 1;
    setOpen(current => {
      if (current?.phase === 'ready') return current;
      if (current) topicToRestore.current = current.sessionId;
      return null;
    });
  }, [online]);

  useEffect(() => {
    if (!data || !topicToRestore.current) return;
    const topic = data.topics.find(row => row.sessionId === topicToRestore.current);
    topicToRestore.current = null;
    if (topic) openTopic(topic, topic.sessionId);
  }, [data, openTopic]);

  const readySessionId = open?.phase === 'ready' ? open.sessionId : null;
  const reconnectSessionId = useRef<string | null>(null);
  useEffect(() => {
    if (!connected) { reconnectSessionId.current = readySessionId; return; }
    const sessionId = reconnectSessionId.current;
    reconnectSessionId.current = null;
    if (!sessionId || sessionId !== readySessionId) return;
    const request = attempt.current;
    const owner = getDataOwnerGeneration();
    void hydrateRemoteBotDmTopic(deviceId, deviceName, sessionId,
      () => request === attempt.current && isDataOwnerGenerationCurrent(owner)).catch(() => undefined);
  }, [connected, deviceId, deviceName, readySessionId]);

  const topicIds = data?.topics.map(topic => topic.sessionId).sort().join('\n') ?? '';
  const [details, setDetails] = useState<ReadonlyMap<string, Session> | null>();
  useEffect(() => {
    if (!indexOpen || !connected) return;
    let current = true;
    const owner = getDataOwnerGeneration();
    const publish = (value: ReadonlyMap<string, Session> | null) => {
      if (current && isDataOwnerGenerationCurrent(owner)) setDetails(value);
    };
    void readRemoteBotDmTopicSessions(deviceId, topicIds ? topicIds.split('\n') : []).then(publish, () => publish(null));
    return () => { current = false; };
  }, [connected, deviceId, indexOpen, topicIds]);
  const toggleIndex = useCallback(() => {
    setDetails(undefined);
    setIndexOpen(previous => !previous);
  }, []);

  const layoutRef = useRef<HTMLDivElement>(null);
  const showIndex = connected && indexOpen;
  const resize = useThreadPanelResize(layoutRef, showIndex ? 'index' : (open?.rootClientId ?? null), NO_THREAD_OPEN_ANIMATION);
  const openRootClientId = open?.rootSessionId === rootSessionId ? open.rootClientId : null;
  const openThread = openRootClientId ? data?.threads.get(openRootClientId) : undefined;
  const value = useMemo<BotDmThreadsValue | null>(() => data && {
    botId: bot.id,
    botName: bot.name,
    bot,
    rootSessionId,
    threads: data.threads,
    openRootClientId,
    toggleIndex,
    isUnread: thread => getBotLastReadAt(botDmThreadReadKey(thread.sessionId)) !== null && isBotDmThreadUnread(thread),
    openThread: (rootClientId) => {
      if (openRootClientId === rootClientId && open?.phase !== 'failed') { setIndexOpen(false); return; }
      openTopic({ rootSessionId, rootClientId }, data.threads.get(rootClientId)?.sessionId ?? null);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readVersion re-renders the unread dots
  }, [bot, data, open?.phase, openRootClientId, openTopic, readVersion, rootSessionId, toggleIndex]);

  return (
    <BotDmThreadsProvider value={value}>
      <div ref={layoutRef} className="flex h-full min-w-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">{children}</div>
        {showIndex ? (
          <BotDmThreadIndexPanel
            resize={resize}
            onClose={toggleIndex}
            status={details === undefined ? 'loading' : details === null ? 'failed' : 'ready'}
            rows={data.topics.flatMap(topic => {
              const session = details?.get(topic.sessionId);
              return session ? [{ ...topic, title: session.title, updatedAt: Date.parse(session.updatedAt) }] : [];
            }).sort((a, b) => b.updatedAt - a.updatedAt)}
            onOpen={topic => openTopic(topic, topic.sessionId)}
          />
        ) : open ? (
          <BotDmThreadPanel
            key={JSON.stringify([open.rootSessionId, open.rootClientId])}
            visible={shown}
            bot={bot}
            deviceId={deviceId}
            readOnly={!data?.topics.some(topic => topic.sessionId === open.sessionId)}
            rootSessionId={open.rootSessionId}
            sidebarSessionId={rootSessionId}
            rootClientId={open.rootClientId}
            state={open.phase === 'ready' && open.sessionId ? { kind: 'ready', sessionId: open.sessionId }
              : open.phase === 'failed' ? { kind: 'failed', message: open.message ?? '' } : { kind: 'opening' }}
            mentions={NO_MENTIONS}
            lastAssistantAt={openThread?.lastAssistantAt ?? null}
            replyCount={openThread?.replyCount}
            onRetry={() => openTopic(open, open.sessionId)}
            onClose={close}
            resize={resize}
          />
        ) : null}
      </div>
    </BotDmThreadsProvider>
  );
}
