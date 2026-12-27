import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import type { BotDmThreadSummary } from '../../../shared/botDmThread';
import { isBotDmThreadUnread, subscribeBotReadState } from './botReadState';

type ThreadSummaries = ReadonlyMap<string, BotDmThreadSummary>;
type SummarySnapshot = ThreadSummaries | 'unavailable';
type SummaryListener = (snapshot: SummarySnapshot) => void;
const EMPTY_SUMMARIES: ThreadSummaries = new Map();
const summaryReaders = new Map<string, ReturnType<typeof createSummaryReader>>();
type RunningChatStore = typeof import('@/lib/makerChatStore').makerChatStore;
let loadedChatStore: RunningChatStore | undefined;
let loadingChatStore: Promise<RunningChatStore> | undefined;
function loadChatStore(): Promise<RunningChatStore> {
  loadingChatStore ??= import('@/lib/makerChatStore').then((module) => (loadedChatStore = module.makerChatStore));
  return loadingChatStore;
}

function createSummaryReader(botId: string, rootSessionId: string, owner: ReturnType<typeof getDataOwnerGeneration>, dispose: () => void, deviceId?: string) {
  const listeners = new Map<SummaryListener, string[]>();
  let topicIds = new Set<string>();
  let runningTopics = '';
  let snapshot: SummarySnapshot | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let runningStoreOff: (() => void) | undefined;
  let runningLoadToken = 0;
  let reading = false;
  let readSequence = 0;
  let dirty = false;
  let visibilityCycle = 0;
  const current = () => listeners.size > 0 && isDataOwnerGenerationCurrent(owner);

  const read = async () => {
    if (!current()) return;
    if (reading) { dirty = true; return; }
    reading = true;
    readSequence++;
    const cycle = visibilityCycle;
    const publish = (next: SummarySnapshot) => {
      if (!current() || cycle !== visibilityCycle) return;
      snapshot = next;
      for (const listener of listeners.keys()) listener(next);
    };
    try {
      const rows = deviceId
        ? await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:dm-thread:list', [{ botId, rootSessionId }])
        : await window.electronAPI.localDb.bots.dmThread.list({ botId, rootSessionId });
      if (!Array.isArray(rows)) throw new Error('Invalid topic list');
      publish(new Map((rows as BotDmThreadSummary[]).map(row => [row.rootClientId, row])));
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
    if (!loadedChatStore) return '';
    const running = loadedChatStore.getRunningSnapshot();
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
    subscribe(listener: SummaryListener, ids: string[], fresh = false) {
      const first = !listeners.size;
      const subscribedAt = readSequence;
      const receive: SummaryListener = next => {
        if (!fresh || readSequence > subscribedAt) listener(next);
      };
      listeners.set(receive, ids);
      const topicsChanged = updateTopics();
      if (snapshot) receive(snapshot);
      if (first) {
        const offCreated = deviceId
          ? window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
              if (!isDataOwnerPushCurrent(stamp) || push.deviceId !== deviceId || push.channel !== 'local-db:messages:created') return;
              const payload = push.payload as { sessionId?: unknown; message?: { clientId?: unknown } } | null;
              const sessionId = payload?.sessionId;
              if (typeof sessionId !== 'string') return;
              if (topicIds.has(sessionId) || (sessionId === rootSessionId
                && typeof payload?.message?.clientId === 'string'
                && payload.message.clientId.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX))) reload();
            })
          : window.electronAPI?.localDb?.messages?.onCreated?.((payload, stamp) => {
              if (!isDataOwnerPushCurrent(stamp)) return;
              if (topicIds.has(payload.sessionId) || (payload.sessionId === rootSessionId
                && payload.message?.clientId?.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX))) reload();
            });
        if (!deviceId) {
          const token = ++runningLoadToken;
          void loadChatStore().then((store) => {
            if (token !== runningLoadToken || !listeners.size) return;
            runningTopics = getRunningTopics();
            runningStoreOff = store.subscribeAll(() => {
              const nextRunning = getRunningTopics();
              if (nextRunning === runningTopics) return;
              runningTopics = nextRunning;
              reload();
            });
          }).catch(() => undefined);
        }
        window.addEventListener('focus', reload);
        unsubscribe = () => {
          runningLoadToken += 1;
          offCreated?.();
          runningStoreOff?.();
          runningStoreOff = undefined;
          window.removeEventListener('focus', reload);
        };
        void read();
      } else if (topicsChanged || fresh) {
        reload();
      }
      return () => {
        listeners.delete(receive);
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
  const code = extractIpcError(error)?.code;
  if (code === 'UNSUPPORTED_CAPABILITY' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  return /\[(?:UNSUPPORTED_CAPABILITY|DEVICE_LINK_CHANNEL_NOT_ALLOWED|CHANNEL_NOT_ALLOWED)\]/.test(text)
    || /no local IPC handler for channel/.test(text);
}

function useThreadSummaries(botId: string | null, rootSessionId: string | null, topicSessionIds: readonly string[], visible: boolean, deviceId?: string, completionToken?: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, botId, rootSessionId, deviceId ?? null]);
  const [result, setResult] = useState<{ key: string; snapshot: SummarySnapshot; completionToken?: string }>();
  const reload = useCallback(() => summaryReaders.get(key)?.reload(), [key]);
  const topicIds = JSON.stringify(topicSessionIds);
  useEffect(() => {
    if (!botId || !rootSessionId || !visible || !isDataOwnerGenerationCurrent(owner)) return;
    const reader = summaryReaders.get(key) ?? createSummaryReader(botId, rootSessionId, owner, () => summaryReaders.delete(key), deviceId);
    summaryReaders.set(key, reader);
    return reader.subscribe(snapshot => setResult({ key, snapshot, completionToken }), JSON.parse(topicIds) as string[], !!completionToken);
  }, [botId, key, owner, rootSessionId, topicIds, visible, deviceId, completionToken]);
  const snapshot = result?.key === key && result.completionToken === completionToken ? result.snapshot : undefined;
  return { threads: snapshot && snapshot !== 'unavailable' ? snapshot : EMPTY_SUMMARIES,
    unavailable: snapshot === 'unavailable', reload };
}

export function useCompletedThreadReplyAt(botId: string, rootSessionId: string, rootClientId: string, threadId: string | null, completionToken?: string) {
  const { threads } = useThreadSummaries(botId, rootSessionId, threadId ? [threadId] : [],
    !!threadId && !!completionToken, undefined, completionToken);
  const thread = threads.get(rootClientId);
  if (!thread || thread.sessionId !== threadId || thread.rootSessionId !== rootSessionId) return null;
  return thread.lastAssistantAt === thread.lastReplyAt ? thread.lastAssistantAt : null;
}

export function useBotDmThreadList(botId: string | null, rootSessionId: string | null, topicSessionIds: readonly string[], visible: boolean, deviceId?: string) {
  const summaries = useThreadSummaries(botId, rootSessionId, topicSessionIds, visible, deviceId);
  const [readVersion, setReadVersion] = useState(0);
  useEffect(() => {
    if (visible && botId && rootSessionId) return subscribeBotReadState(() => setReadVersion(version => version + 1));
  }, [botId, rootSessionId, visible]);
  return { ...summaries, readVersion };
}

export { isBotDmThreadUnread };
