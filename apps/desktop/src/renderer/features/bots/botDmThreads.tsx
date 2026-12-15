import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { parseRemoteResourceChangedPayload, REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractIpcError } from '@/utils/ipcError';
import { makerChatStore } from '@/lib/makerChatStore';
import type { BotDmThreadSummary } from '../../../shared/botDmThread';
import { isBotDmThreadUnread, subscribeBotReadState } from './botReadState';

type ThreadSummaries = ReadonlyMap<string, BotDmThreadSummary>;
type SummarySnapshot = ThreadSummaries | 'unavailable';
type SummaryListener = (snapshot: SummarySnapshot) => void;
const EMPTY_SUMMARIES: ThreadSummaries = new Map();
const REMOTE_THREAD_REFRESH_MS = 10_000;
const summaryReaders = new Map<string, ReturnType<typeof createSummaryReader>>();

export interface BotDmThreadProjection {
  id: string;
  title?: string;
  role?: string;
  status?: string;
  threadRoot?: { rootSessionId: string; rootClientId: string } | null;
}

export type EnsureBotDmThreadOutcome =
  | { ok: true; sessionId: string; created: boolean; sessionSnapshot?: Session | null }
  | { ok: false; errorCode?: string };

export function parseRemoteBotDmThreadSupport(profile: unknown, rootSessionId: string): { supported: boolean; topicProjections: BotDmThreadProjection[] } {
  if (!profile || typeof profile !== 'object') return { supported: false, topicProjections: [] };
  const candidate = profile as { dmThreadsSupported?: unknown; canonicalSessionId?: unknown; sessions?: unknown };
  if (candidate.dmThreadsSupported !== true || candidate.canonicalSessionId !== rootSessionId) {
    return { supported: false, topicProjections: [] };
  }
  const topicProjections: BotDmThreadProjection[] = [];
  if (Array.isArray(candidate.sessions)) {
    for (const row of candidate.sessions) {
      if (!row || typeof row !== 'object') continue;
      const item = row as { id?: unknown; role?: unknown; status?: unknown; threadRoot?: unknown };
      const root = item.threadRoot && typeof item.threadRoot === 'object'
        ? item.threadRoot as { rootSessionId?: unknown; rootClientId?: unknown }
        : null;
      if (typeof item.id === 'string' && item.id && item.role === 'thread' && item.status !== 'deleted'
        && root?.rootSessionId === rootSessionId && typeof root.rootClientId === 'string' && root.rootClientId) {
        topicProjections.push({
          id: item.id, role: item.role,
          status: typeof item.status === 'string' ? item.status : undefined,
          threadRoot: { rootSessionId: root.rootSessionId, rootClientId: root.rootClientId },
        });
      }
    }
  }
  return { supported: true, topicProjections };
}

export async function hydrateRemoteDmThreadSession(
  deviceId: string,
  deviceName: string | undefined,
  threadSessionId: string,
  isCurrent?: () => boolean,
): Promise<Session | null> {
  const owner = getDataOwnerGeneration();
  const stillCurrent = () => isDataOwnerGenerationCurrent(owner) && (isCurrent ? isCurrent() : true);
  if (!stillCurrent()) return null;
  const existingOrigin = remoteProjectsStore.getSessionDeviceId(threadSessionId);
  if (remoteProjectsStore.hasLocalCompanionSessionOrigin(threadSessionId) || (existingOrigin && existingOrigin !== deviceId)) {
    throw new Error('Conflicting remote session owner');
  }
  remoteProjectsStore.pinSessionOrigin(deviceId, threadSessionId);
  const isReadCurrent = remoteProjectsStore.captureSessionRead(deviceId, threadSessionId);
  const fetched = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [threadSessionId]) as Session | null;
  if (!stillCurrent()) return null;
  if (remoteProjectsStore.hasLocalCompanionSessionOrigin(threadSessionId)) return null;
  const readIsCurrent = isReadCurrent();
  const currentMirror = remoteProjectsStore.getDeviceSessions(deviceId).find(row => row.id === threadSessionId);
  const session = readIsCurrent ? fetched : currentMirror ?? null;
  if (!session || session.id !== threadSessionId || session.source !== 'bot' || session.status === 'deleted'
    || (!readIsCurrent && session.deviceLinkConnectionStatus && session.deviceLinkConnectionStatus !== 'connected')) {
    return null;
  }
  if (!stillCurrent()) return null;
  remoteProjectsStore.markCompanionSessionOrigin(deviceId, threadSessionId);
  const resolvedName = currentMirror?.deviceLinkDeviceName ?? deviceName ?? remoteProjectsStore.getDeviceName?.(deviceId) ?? '';
  const merged = readIsCurrent ? isReadCurrent.mergeActivity(session) : session;
  if (readIsCurrent) {
    remoteProjectsStore.mergeDeviceSessions(
      deviceId,
      resolvedName,
      [merged],
      merged.status === 'archived' ? 'archived' : 'active',
    );
  }
  return { ...merged, id: threadSessionId, deviceLinkDeviceId: deviceId, ...(resolvedName ? { deviceLinkDeviceName: resolvedName } : {}) };
}

export async function ensureBotDmThread(opts: {
  botId: string;
  rootSessionId: string;
  rootClientId: string;
  title?: string;
  deviceId?: string | null;
  deviceName?: string;
  isCurrent?: () => boolean;
}): Promise<EnsureBotDmThreadOutcome> {
  const owner = getDataOwnerGeneration();
  const stillCurrent = () => isDataOwnerGenerationCurrent(owner) && (opts.isCurrent ? opts.isCurrent() : true);
  const payload = { botId: opts.botId, rootSessionId: opts.rootSessionId, rootClientId: opts.rootClientId, title: opts.title };
  if (!opts.deviceId) return window.electronAPI.localDb.bots.dmThread.ensure(payload);
  if (!stillCurrent()) return { ok: false };
  const result = await window.electronAPI.deviceLink.invoke(opts.deviceId, 'local-db:bots:dm-thread:ensure', [payload]) as EnsureBotDmThreadOutcome | null;
  if (!stillCurrent()) return { ok: false };
  if (!result || !result.ok) return { ok: false, errorCode: result?.errorCode };
  if (typeof result.sessionId !== 'string' || !result.sessionId) throw new Error('Topic unavailable');
  const sessionSnapshot = await hydrateRemoteDmThreadSession(opts.deviceId, opts.deviceName, result.sessionId, stillCurrent);
  if (!stillCurrent()) return { ok: false };
  if (!sessionSnapshot) throw new Error('Topic unavailable');
  return { ok: true, sessionId: result.sessionId, created: Boolean(result.created), sessionSnapshot };
}

function createSummaryReader(botId: string, rootSessionId: string, deviceId: string | null, owner: ReturnType<typeof getDataOwnerGeneration>, dispose: () => void) {
  const listeners = new Map<SummaryListener, string[]>();
  let topicIds = new Set<string>();
  let listedTopicIds = new Set<string>();
  let runningTopics = '';
  let snapshot: SummarySnapshot | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let reading = false;
  let dirty = false;
  let visibilityCycle = 0;
  const current = () => listeners.size > 0 && isDataOwnerGenerationCurrent(owner);
  const hasTopic = (sessionId: string) => topicIds.has(sessionId) || listedTopicIds.has(sessionId);
  const getRunningTopics = () => {
    const running = makerChatStore.getRunningSnapshot();
    return [...new Set([...topicIds, ...listedTopicIds])].filter(id => running.get(id)?.isRunning).join(',');
  };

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
      const rawRows = deviceId
        ? await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:dm-thread:list', [{ botId, rootSessionId }]) as BotDmThreadSummary[] | null
        : await window.electronAPI.localDb.bots.dmThread.list({ botId, rootSessionId });
      const rows = Array.isArray(rawRows) ? rawRows : [];
      if (current() && cycle === visibilityCycle) {
        listedTopicIds = new Set(rows.map(row => row.sessionId).filter((id): id is string => typeof id === 'string' && id.length > 0));
        runningTopics = getRunningTopics();
      }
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
        const cleanups: Array<() => void> = [];
        if (deviceId) {
          const offPush = window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
            if (push.deviceId !== deviceId || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
            if (push.channel === 'local-db:messages:created') {
              const sid = (push.payload as { sessionId?: string } | null)?.sessionId;
              if (sid && hasTopic(sid)) reload();
            } else if (push.channel === REMOTE_RESOURCE_CHANGED_CHANNEL) {
              const changed = parseRemoteResourceChangedPayload(push.payload);
              if (changed?.collectionId === 'teammates' && (!changed.resourceRefs?.length || changed.resourceRefs.some(ref => ref.id === botId))) reload();
            }
          });
          const offStatus = window.electronAPI?.deviceLink?.onStatusChanged?.(state => { if (state.status === 'online') reload(); });
          const offReopened = window.electronAPI?.deviceLink?.onPeerLinkReopened?.(payload => { if (payload.deviceId === deviceId) reload(); });
          for (const off of [offPush, offStatus, offReopened]) if (off) cleanups.push(off);
          pollTimer = setInterval(reload, REMOTE_THREAD_REFRESH_MS);
        } else {
          const offCreated = window.electronAPI?.localDb?.messages?.onCreated?.((payload, stamp) => {
            if (hasTopic(payload.sessionId) && isDataOwnerPushCurrent(stamp)) reload();
          });
          if (offCreated) cleanups.push(offCreated);
        }
        cleanups.push(makerChatStore.subscribeAll(() => {
          const nextRunning = getRunningTopics();
          if (nextRunning === runningTopics) return;
          runningTopics = nextRunning;
          reload();
        }));
        window.addEventListener('focus', reload);
        cleanups.push(() => window.removeEventListener('focus', reload));
        unsubscribe = () => { for (const stop of cleanups) stop(); };
        void read();
      } else if (topicsChanged) {
        reload();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) { updateTopics(); return; }
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        if (pollTimer !== undefined) clearInterval(pollTimer);
        pollTimer = undefined;
        dirty = false;
        snapshot = undefined;
        topicIds.clear();
        listedTopicIds.clear();
        visibilityCycle++;
        unsubscribe?.();
        unsubscribe = undefined;
        if (!reading) dispose();
      };
    },
  };
}

export function isDmThreadUnavailable(error: unknown): boolean {
  if (extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY') return true;
  const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (rawCode === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' || rawCode === 'CHANNEL_NOT_ALLOWED') return true;
  return /\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]/.test(error instanceof Error ? error.message : String(error));
}

export function useBotDmThreadList(botId: string | null, rootSessionId: string | null, topicSessionIds: readonly string[], visible: boolean, deviceId?: string | null) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const normalizedDeviceId = deviceId || null;
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, normalizedDeviceId ?? '', botId, rootSessionId]);
  const [result, setResult] = useState<{ key: string; snapshot: SummarySnapshot }>();
  const reload = useCallback(() => summaryReaders.get(key)?.reload(), [key]);
  const topicIds = JSON.stringify(topicSessionIds);
  useEffect(() => {
    if (!botId || !rootSessionId || !visible || !isDataOwnerGenerationCurrent(owner)) return;
    const reader = summaryReaders.get(key)
      ?? createSummaryReader(botId, rootSessionId, normalizedDeviceId, owner, () => summaryReaders.delete(key));
    summaryReaders.set(key, reader);
    return reader.subscribe(snapshot => setResult({ key, snapshot }), JSON.parse(topicIds) as string[]);
  }, [botId, key, normalizedDeviceId, owner, rootSessionId, topicIds, visible]);
  const [readVersion, setReadVersion] = useState(0);
  useEffect(() => {
    if (visible && botId && rootSessionId) return subscribeBotReadState(() => setReadVersion(version => version + 1));
  }, [botId, rootSessionId, visible]);
  const snapshot = result?.key === key ? result.snapshot : undefined;
  return { threads: snapshot && snapshot !== 'unavailable' ? snapshot : EMPTY_SUMMARIES,
    unavailable: snapshot === 'unavailable', reload, readVersion };
}

export function useRemoteBotDmThreadSupport(deviceId: string | null, botId: string, rootSessionId: string, enabled: boolean) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = deviceId ? JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, botId, rootSessionId]) : null;
  const [state, setState] = useState<{ key: string; supported: boolean; topicProjections: BotDmThreadProjection[] } | null>(null);
  useEffect(() => {
    if (!deviceId || !key || !enabled || !isDataOwnerGenerationCurrent(owner)) return;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return;
    let cancelled = false, confirmed = false, transient = false, probeId = 0;
    const probe = () => {
      const currentProbe = ++probeId;
      void invoke(deviceId, 'local-db:bots:get', [botId]).then((profile) => {
        if (cancelled || currentProbe !== probeId || !isDataOwnerGenerationCurrent(owner)) return;
        const parsed = parseRemoteBotDmThreadSupport(profile, rootSessionId);
        confirmed = parsed.supported;
        transient = false;
        setState({ key, ...parsed });
      }).catch((error: unknown) => {
        if (cancelled || currentProbe !== probeId || !isDataOwnerGenerationCurrent(owner)) return;
        confirmed = false;
        transient = !isDmThreadUnavailable(error);
        setState({ key, supported: false, topicProjections: [] });
      });
    };
    const retryIfTransient = () => { if (!confirmed && transient) probe(); };
    const offStatus = window.electronAPI?.deviceLink?.onStatusChanged?.(s => { if (s.status === 'online') retryIfTransient(); });
    const offReopened = window.electronAPI?.deviceLink?.onPeerLinkReopened?.(p => { if (p.deviceId === deviceId) probe(); });
    window.addEventListener('focus', retryIfTransient);
    probe();
    return () => { cancelled = true; probeId += 1; offStatus?.(); offReopened?.(); window.removeEventListener('focus', retryIfTransient); };
  }, [botId, deviceId, enabled, key, owner, rootSessionId]);
  return key && state?.key === key ? state : null;
}

export { isBotDmThreadUnread };
