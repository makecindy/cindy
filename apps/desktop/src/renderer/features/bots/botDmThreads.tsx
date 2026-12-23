import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { makerChatStore } from '@/lib/makerChatStore';
import type { BotDmThreadSummary } from '../../../shared/botDmThread';
import { isBotDmThreadUnread, subscribeBotReadState } from './botReadState';

type ThreadSummaries = ReadonlyMap<string, BotDmThreadSummary>;
type SummarySnapshot = ThreadSummaries | 'unavailable';
type SummaryListener = (snapshot: SummarySnapshot) => void;
const EMPTY_SUMMARIES: ThreadSummaries = new Map();
const summaryReaders = new Map<string, ReturnType<typeof createSummaryReader>>();

function createSummaryReader(botId: string, rootSessionId: string, owner: ReturnType<typeof getDataOwnerGeneration>, dispose: () => void) {
  const listeners = new Map<SummaryListener, string[]>();
  let topicIds = new Set<string>();
  let runningTopics = '';
  let snapshot: SummarySnapshot | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let reading = false;
  let dirty = false;
  let visibilityCycle = 0;
  const current = () => listeners.size > 0 && isDataOwnerGenerationCurrent(owner);

  const read = async () => {
    if (!current()) return;
    if (reading) { dirty = true; return; }
    reading = true;
    const cycle = visibilityCycle;
    const publish = (next: SummarySnapshot) => {
      if (!current() || cycle !== visibilityCycle) return;
      snapshot = next;
      for (const listener of listeners.keys()) listener(next);
    };
    try {
      const rows = await window.electronAPI.localDb.bots.dmThread.list({ botId, rootSessionId });
      publish(new Map(rows.map(row => [row.rootClientId, row])));
    } catch (error) {
      if (isDmThreadUnavailable(error)) publish('unavailable');
    } finally {
      reading = false;
      if (!listeners.size) dispose();
      if (dirty) { dirty = false; void read(); }
    }
  };

  const reload = () => {
    if (timer !== undefined || !current()) return;
    timer = setTimeout(() => { timer = undefined; void read(); }, 120);
  };
  const getRunningTopics = () => {
    const running = makerChatStore.getRunningSnapshot();
    return [...topicIds].filter(id => running.get(id)?.isRunning).join(',');
  };
  const updateTopics = () => {
    const nextIds = new Set([...listeners.values()].flat());
    const added = [...nextIds].some(id => !topicIds.has(id));
    const removed = [...topicIds].some(id => !nextIds.has(id));
    topicIds = nextIds;
    runningTopics = getRunningTopics();
    return added || removed;
  };

  return {
    reload,
    subscribe(listener: SummaryListener, ids: string[]) {
      const first = !listeners.size;
      listeners.set(listener, ids);
      const topicsChanged = updateTopics();
      if (snapshot) listener(snapshot);
      if (first) {
        const offCreated = window.electronAPI?.localDb?.messages?.onCreated?.((payload, stamp) => {
          if (!isDataOwnerPushCurrent(stamp)) return;
          if (topicIds.has(payload.sessionId) || (payload.sessionId === rootSessionId
            && payload.message?.clientId?.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX))) reload();
        });
        const offRunning = makerChatStore.subscribeAll(() => {
          const nextRunning = getRunningTopics();
          if (nextRunning === runningTopics) return;
          runningTopics = nextRunning;
          reload();
        });
        window.addEventListener('focus', reload);
        unsubscribe = () => { offCreated?.(); offRunning(); window.removeEventListener('focus', reload); };
        void read();
      } else if (topicsChanged) {
        reload();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) {
          updateTopics();
          return;
        }
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        dirty = false;
        snapshot = undefined;
        topicIds.clear();
        visibilityCycle++;
        unsubscribe?.();
        unsubscribe = undefined;
        if (!reading) dispose();
      };
    },
  };
}

export function isDmThreadUnavailable(error: unknown): boolean {
  return extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY';
}

export function useBotDmThreadList(botId: string | null, rootSessionId: string | null, topicSessionIds: readonly string[], visible: boolean) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, botId, rootSessionId]);
  const [result, setResult] = useState<{ key: string; snapshot: SummarySnapshot }>();
  const reload = useCallback(() => summaryReaders.get(key)?.reload(), [key]);
  const topicIds = JSON.stringify(topicSessionIds);
  useEffect(() => {
    if (!botId || !rootSessionId || !visible || !isDataOwnerGenerationCurrent(owner)) return;
    const reader = summaryReaders.get(key) ?? createSummaryReader(botId, rootSessionId, owner, () => summaryReaders.delete(key));
    summaryReaders.set(key, reader);
    return reader.subscribe(snapshot => setResult({ key, snapshot }), JSON.parse(topicIds) as string[]);
  }, [botId, key, owner, rootSessionId, topicIds, visible]);
  const [readVersion, setReadVersion] = useState(0);
  useEffect(() => {
    if (visible && botId && rootSessionId) return subscribeBotReadState(() => setReadVersion(version => version + 1));
  }, [botId, rootSessionId, visible]);
  const snapshot = result?.key === key ? result.snapshot : undefined;
  return { threads: snapshot && snapshot !== 'unavailable' ? snapshot : EMPTY_SUMMARIES,
    unavailable: snapshot === 'unavailable', reload, readVersion };
}

export { isBotDmThreadUnread };
