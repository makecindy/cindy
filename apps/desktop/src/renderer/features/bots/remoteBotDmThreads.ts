import { useCallback, useEffect, useRef, useState } from 'react';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { BotDmThreadSummary } from '../../../shared/botDmThread';
import { SESSION_READ_BATCH_LIMIT } from '../../../shared/sessionRead';
import { isDmThreadUnavailable } from './botDmThreads';

const REFRESH_MS = 10_000;
const PUSH_SETTLE_MS = 120;

export interface RemoteBotDmTopic {
  sessionId: string;
  rootSessionId: string;
  rootClientId: string;
}

export interface RemoteBotDmThreadData {
  topics: readonly RemoteBotDmTopic[];
  threads: ReadonlyMap<string, BotDmThreadSummary>;
}

export function parseRemoteBotDmTopics(profile: unknown, botId: string, rootSessionId: string): RemoteBotDmTopic[] | null {
  const value = profile as {
    id?: unknown; dmThreadsSupported?: unknown; canonicalSessionId?: unknown;
    sessions?: Array<{ id?: unknown; role?: unknown; status?: unknown; threadRoot?: { rootSessionId?: unknown; rootClientId?: unknown } | null } | null>;
  } | null;
  if (value?.id !== botId || value.dmThreadsSupported !== true || value.canonicalSessionId !== rootSessionId
    || !Array.isArray(value.sessions)) return null;
  return value.sessions.flatMap(row => {
    const root = row?.threadRoot;
    return typeof row?.id === 'string' && row.role === 'thread' && row.status === 'active'
      && typeof root?.rootSessionId === 'string' && typeof root.rootClientId === 'string'
      ? [{ sessionId: row.id, rootSessionId: root.rootSessionId, rootClientId: root.rootClientId }] : [];
  });
}

async function readRemoteBotDmThreads(
  deviceId: string, botId: string, rootSessionId: string, isCurrent: () => boolean,
): Promise<RemoteBotDmThreadData | null> {
  const invoke = window.electronAPI.deviceLink.invoke;
  const topics = parseRemoteBotDmTopics(await invoke(deviceId, 'local-db:bots:get', [botId]), botId, rootSessionId);
  if (!topics || !isCurrent()) return null;
  try {
    const rows = await invoke(deviceId, 'local-db:bots:dm-thread:list', [{ botId, rootSessionId }]) as BotDmThreadSummary[];
    const threads = new Map(rows.map(row => [row.rootClientId, row]));
    const isReplaced = (topic: RemoteBotDmTopic) => topic.rootSessionId === rootSessionId
      && (threads.get(topic.rootClientId)?.sessionId ?? topic.sessionId) !== topic.sessionId;
    return { topics: topics.filter(topic => !isReplaced(topic)), threads };
  } catch (error) {
    if (isDmThreadUnavailable(error)) return null;
    throw error;
  }
}

export async function readRemoteBotDmTopicSessions(
  deviceId: string, sessionIds: readonly string[], isCurrent: () => boolean,
): Promise<ReadonlyMap<string, Session>> {
  const sessions = new Map<string, Session>();
  for (let start = 0; start < sessionIds.length && isCurrent(); start += SESSION_READ_BATCH_LIMIT) {
    const rows = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get-many',
      [sessionIds.slice(start, start + SESSION_READ_BATCH_LIMIT)]) as Array<Session | null>;
    for (const row of rows) if (row) sessions.set(row.id, row);
  }
  return sessions;
}

export async function hydrateRemoteBotDmTopic(
  deviceId: string, deviceName: string, sessionId: string, chatSessionId: string, isCurrent: () => boolean,
): Promise<boolean> {
  const store = remoteProjectsStore;
  const previousOrigin = store.getSessionDeviceId(sessionId);
  const wasLocal = store.hasLocalCompanionSessionOrigin(sessionId);
  const read = store.captureSessionRead(deviceId, sessionId);
  const fetched = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [sessionId]) as Session | null;
  if (!isCurrent() || store.hasLocalCompanionSessionOrigin(chatSessionId) || store.getSessionDeviceId(chatSessionId) !== deviceId) return false;
  const origin = store.getSessionDeviceId(sessionId);
  const isLocal = store.hasLocalCompanionSessionOrigin(sessionId);
  if ((origin !== previousOrigin && origin !== deviceId) || (isLocal && !wasLocal)) return false;
  const mirror = store.getDeviceSessions(deviceId).find(row => row.id === sessionId);
  const fresh = read();
  const session = fresh ? fetched : mirror;
  if (session?.id !== sessionId || session.source !== 'bot' || session.status !== 'active'
    || (!fresh && session.deviceLinkConnectionStatus !== 'connected')) return false;
  const name = mirror?.deviceLinkDeviceName ?? deviceName;
  if (isLocal || (origin && origin !== deviceId)) {
    return fresh && store.rebindCompanionSessionOrigin(deviceId, name, read.mergeActivity(session), { merge: true });
  }
  store.markCompanionSessionOrigin(deviceId, sessionId);
  if (fresh) store.mergeDeviceSessions(deviceId, name, [read.mergeActivity(session)]);
  return true;
}

interface Connection {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  sequence: number;
  published: number;
  unsupported: boolean;
  reading: boolean;
  dirty: boolean;
}

export function useRemoteBotDmThreads({ deviceId, botId, rootSessionId, online, shown, browsing }: {
  deviceId: string;
  botId: string;
  rootSessionId: string;
  online: boolean;
  shown: boolean;
  browsing: boolean;
}) {
  const [data, setData] = useState<RemoteBotDmThreadData | null>(null);
  const topicIds = useRef<ReadonlySet<string>>(new Set());
  const active = useRef<Connection | null>(null);

  useEffect(() => {
    if (!online) return;
    active.current = { owner: getDataOwnerGeneration(), sequence: 0, published: 0, unsupported: false, reading: false, dirty: false };
    return () => {
      active.current = null;
      topicIds.current = new Set();
      setData(null);
    };
  }, [botId, deviceId, online, rootSessionId]);

  const read = useCallback(async (isWanted: () => boolean = () => true): Promise<RemoteBotDmThreadData | null> => {
    const connection = active.current;
    if (!connection || !isDataOwnerGenerationCurrent(connection.owner)) return null;
    const sequence = ++connection.sequence;
    const isCurrent = () => active.current === connection && isDataOwnerGenerationCurrent(connection.owner) && isWanted();
    const next = await readRemoteBotDmThreads(deviceId, botId, rootSessionId, isCurrent);
    if (!isCurrent()) return null;
    if (sequence > connection.published) {
      connection.published = sequence;
      connection.unsupported = !next;
      topicIds.current = new Set(next?.topics.map(topic => topic.sessionId));
      setData(next);
    }
    return next;
  }, [botId, deviceId, rootSessionId]);

  const refresh = useCallback(() => {
    const connection = active.current;
    if (!connection || connection.unsupported) return;
    if (connection.reading) { connection.dirty = true; return; }
    connection.reading = true;
    void read().catch(() => undefined).finally(() => {
      connection.reading = false;
      if (!connection.dirty) return;
      connection.dirty = false;
      if (active.current === connection) refresh();
    });
  }, [read]);

  useEffect(() => {
    if (!online || !shown) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deviceLink = window.electronAPI.deviceLink;
    const offPush = deviceLink.onRemotePush((push, stamp) => {
      if (push.deviceId !== deviceId || push.channel !== 'local-db:messages:created' || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
      const payload = push.payload as { sessionId?: string; message?: { clientId?: string } } | null;
      if (!payload?.sessionId || !(topicIds.current.has(payload.sessionId) || (payload.sessionId === rootSessionId
        && payload.message?.clientId?.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX)))) return;
      timer ??= setTimeout(() => { timer = undefined; refresh(); }, PUSH_SETTLE_MS);
    });
    const offReopened = deviceLink.onPeerLinkReopened?.(event => {
      if (event.deviceId !== deviceId) return;
      if (active.current) active.current.unsupported = false;
      refresh();
    });
    window.addEventListener('focus', refresh);
    refresh();
    return () => {
      clearTimeout(timer);
      offPush();
      offReopened?.();
      window.removeEventListener('focus', refresh);
    };
  }, [deviceId, online, refresh, rootSessionId, shown]);

  useEffect(() => {
    if (!online || !shown || !browsing) return;
    const timer = setInterval(() => { if (!active.current?.reading) refresh(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [browsing, online, refresh, shown]);

  return { data, read, refresh };
}
