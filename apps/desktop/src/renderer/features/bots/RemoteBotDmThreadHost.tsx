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
  const [verified, setVerified] = useState(false);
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
      const topic = (await read(isCurrent))?.topics.find(row => row.sessionId === sessionId
        && row.rootSessionId === root.rootSessionId && row.rootClientId === root.rootClientId);
      if (!isCurrent()) return;
      const ready = topic ? await hydrateRemoteBotDmTopic(deviceId, deviceName, topic.sessionId, rootSessionId, isCurrent) : false;
      if (!isCurrent()) return;
      if (ready) { setLink(sessionId); setVerified(true); }
      show(ready ? 'ready' : 'failed', t('bots.dmThread.openFailed'));
    })().catch(() => show('failed', t('bots.dmThread.openFailed')));
  }, [bot.id, deviceId, deviceName, read, rootSessionId, setLink, t]);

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

  const listed = Boolean(open && data?.topics.some(topic => topic.sessionId === open.sessionId
    && topic.rootSessionId === open.rootSessionId && topic.rootClientId === open.rootClientId));
  const readySessionId = open?.phase === 'ready' ? open.sessionId : null;
  const verifying = useRef<number | null>(null);
  useEffect(() => { if (!data) setVerified(false); }, [data]);
  useEffect(() => {
    const request = attempt.current;
    if (!data || !listed || !readySessionId || verified || verifying.current === request) return;
    verifying.current = request;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => request === attempt.current && isDataOwnerGenerationCurrent(owner);
    void hydrateRemoteBotDmTopic(deviceId, deviceName, readySessionId, rootSessionId, isCurrent)
      .then(ready => { if (ready && isCurrent()) setVerified(true); })
      .catch(() => undefined)
      .finally(() => { if (verifying.current === request) verifying.current = null; });
  }, [data, deviceId, deviceName, listed, readySessionId, rootSessionId, verified]);

  const [details, setDetails] = useState<ReadonlyMap<string, Session> | null>();
  const readingDetails = useRef<object | null>(null);
  useEffect(() => () => { readingDetails.current = null; }, [connected, indexOpen]);
  useEffect(() => {
    if (!indexOpen || !data || readingDetails.current) return;
    const request = {};
    readingDetails.current = request;
    const owner = getDataOwnerGeneration();
    const finish = (value: ReadonlyMap<string, Session> | null) => {
      if (readingDetails.current !== request) return;
      readingDetails.current = null;
      if (isDataOwnerGenerationCurrent(owner)) setDetails(previous => value ?? previous ?? null);
    };
    void readRemoteBotDmTopicSessions(deviceId, data.topics.map(topic => topic.sessionId),
      () => readingDetails.current === request && isDataOwnerGenerationCurrent(owner)).then(finish, () => finish(null));
  }, [data, deviceId, indexOpen]);
  const toggleIndex = useCallback(() => {
    setDetails(undefined);
    setIndexOpen(previous => !previous);
  }, []);

  const layoutRef = useRef<HTMLDivElement>(null);
  const showIndex = connected && indexOpen;
  const resize = useThreadPanelResize(layoutRef, showIndex ? 'index' : (open?.rootClientId ?? null), NO_THREAD_OPEN_ANIMATION);
  const openRootClientId = open?.rootSessionId === rootSessionId ? open.rootClientId : null;
  const openThread = openRootClientId ? data?.threads.get(openRootClientId) : undefined;
  const openSummary = openThread?.sessionId === open?.sessionId ? openThread : undefined;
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
      const current = openRootClientId === rootClientId ? open : null;
      if (current?.phase === 'opening' || (current?.phase === 'ready' && listed)) { setIndexOpen(false); return; }
      const known = data.topics.find(topic => topic.rootSessionId === rootSessionId && topic.rootClientId === rootClientId)
        ?? data.threads.get(rootClientId);
      openTopic({ rootSessionId, rootClientId }, known?.sessionId ?? (current?.phase === 'failed' ? current.sessionId : null));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readVersion re-renders the unread dots
  }, [bot, data, listed, open, openRootClientId, openTopic, readVersion, rootSessionId, toggleIndex]);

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
            readOnly={!listed || !verified}
            rootSessionId={open.rootSessionId}
            sidebarSessionId={rootSessionId}
            rootClientId={open.rootClientId}
            state={open.phase === 'ready' && open.sessionId ? { kind: 'ready', sessionId: open.sessionId }
              : open.phase === 'failed' ? { kind: 'failed', message: open.message ?? '' } : { kind: 'opening' }}
            mentions={NO_MENTIONS}
            lastAssistantAt={openSummary?.lastAssistantAt ?? null}
            replyCount={openSummary?.replyCount}
            onRetry={() => openTopic(open, open.sessionId)}
            onClose={close}
            resize={resize}
          />
        ) : null}
      </div>
    </BotDmThreadsProvider>
  );
}
