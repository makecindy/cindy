import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { parseRemoteResourceChangedPayload, REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { BotDmThreadIndexRow } from './BotDmThreadIndexPanel';
import { isDmThreadUnavailable } from './botDmThreads';
import { readDmTopicPins } from './dmTopicPin';
import { applyReadDmTopicTitles, followDmTopicTitles, onDmTopicDeviceRecovered } from './dmTopicTitle';
import { remoteMessageCount } from './remoteBotRoster';
import { useRemoteBotValue, useRemoteTopicUnreadCount } from './remoteBotsSnapshot';

export interface RemoteBotDmThreadProjection {
  id: string;
  role?: string;
  status?: string;
  threadRoot?: { rootSessionId: string; rootClientId: string };
  lastMessagePreview?: string;
  lastMessageAt?: number;
  unreadCount?: number;
}

export interface RemoteBotDmThreadProfile {
  id: string;
  name: string;
  avatar: string | null;
  avatarColor: string | null;
  dmThreadsSupported: boolean;
  canonicalSessionId: string | null;
  sessions: RemoteBotDmThreadProjection[];
}

export interface RemoteBotDmThreadEnsureResult {
  ok: boolean;
  sessionId?: string;
  errorCode?: string;
  created?: boolean;
}

export type RemoteBotDmThreadResolveResult =
  | { ok: true; session: Session }
  | { ok: false; kind: 'unavailable' | 'rootUnavailable' | 'failed' };

const isDisplayableTime = (value: unknown): value is number =>
  typeof value === 'number' && !Number.isNaN(new Date(value).getTime());

export function parseRemoteBotDmThreadProfile(raw: unknown): RemoteBotDmThreadProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id) return null;
  const sessions: RemoteBotDmThreadProjection[] = [];
  if (Array.isArray(row.sessions)) {
    for (const entry of row.sessions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const session = entry as Record<string, unknown>;
      if (typeof session.id !== 'string' || !session.id) continue;
      const unreadCount = remoteMessageCount(session.unreadCount);
      const root = session.threadRoot && typeof session.threadRoot === 'object'
        ? session.threadRoot as Record<string, unknown> : null;
      sessions.push({
        id: session.id,
        ...(typeof session.role === 'string' ? { role: session.role } : {}),
        ...(typeof session.status === 'string' ? { status: session.status } : {}),
        ...(root && typeof root.rootSessionId === 'string' && typeof root.rootClientId === 'string'
          ? { threadRoot: { rootSessionId: root.rootSessionId, rootClientId: root.rootClientId } } : {}),
        ...(typeof session.lastMessagePreview === 'string' ? { lastMessagePreview: session.lastMessagePreview } : {}),
        ...(isDisplayableTime(session.lastMessageAt) ? { lastMessageAt: session.lastMessageAt } : {}),
        ...(unreadCount !== undefined ? { unreadCount } : {}),
      });
    }
  }
  return {
    id: row.id,
    name: typeof row.name === 'string' ? row.name : '',
    avatar: typeof row.avatar === 'string' ? row.avatar : null,
    avatarColor: typeof row.avatarColor === 'string' ? row.avatarColor : null,
    dmThreadsSupported: row.dmThreadsSupported === true,
    canonicalSessionId: typeof row.canonicalSessionId === 'string' && row.canonicalSessionId ? row.canonicalSessionId : null,
    sessions,
  };
}

export function useRemoteBotDmThreadProfile(
  deviceId: string | null | undefined,
  botId: string | null | undefined,
  enabled: boolean,
  canonicalSessionId: string | null | undefined,
) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId ?? null, botId ?? null, canonicalSessionId ?? null, enabled]);
  const [state, setState] = useState<{ key: string; profile: RemoteBotDmThreadProfile | null; failed?: boolean }>();
  const [retryCount, setRetryCount] = useState(0);
  const failedRef = useRef(false);
  const inFlightRef = useRef(false);
  const pendingRecoveryRef = useRef(false);
  useEffect(() => {
    if (!enabled || !deviceId || !botId) {
      inFlightRef.current = false;
      failedRef.current = false;
      pendingRecoveryRef.current = false;
      return;
    }
    let cancelled = false;
    inFlightRef.current = true;
    failedRef.current = false;
    pendingRecoveryRef.current = false;
    const currentOwner = getDataOwnerGeneration();
    void window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:get', [botId]).then((raw) => {
      if (cancelled || !isDataOwnerGenerationCurrent(currentOwner)) return;
      inFlightRef.current = false;
      failedRef.current = false;
      pendingRecoveryRef.current = false;
      setState({ key, profile: parseRemoteBotDmThreadProfile(raw), failed: false });
    }).catch((error: unknown) => {
      if (cancelled || !isDataOwnerGenerationCurrent(currentOwner)) return;
      inFlightRef.current = false;
      if (isDmThreadUnavailable(error)) {
        pendingRecoveryRef.current = false;
        failedRef.current = false;
        setState({ key, profile: null, failed: false });
        return;
      }
      if (pendingRecoveryRef.current) {
        pendingRecoveryRef.current = false;
        failedRef.current = false;
        setRetryCount((count) => count + 1);
        return;
      }
      failedRef.current = true;
      setState({ key, profile: null, failed: true });
    });
    return () => {
      cancelled = true;
      inFlightRef.current = false;
      pendingRecoveryRef.current = false;
    };
  }, [botId, deviceId, enabled, key, retryCount]);
  useEffect(() => () => {
    failedRef.current = false;
    inFlightRef.current = false;
    pendingRecoveryRef.current = false;
    setState(undefined);
  }, [key]);
  useEffect(() => {
    if (!enabled || !deviceId || !botId) return;
    return onDmTopicDeviceRecovered((recoveredDeviceId) => {
      if (recoveredDeviceId && recoveredDeviceId !== deviceId) return;
      if (failedRef.current) {
        failedRef.current = false;
        setRetryCount((count) => count + 1);
      } else if (inFlightRef.current) {
        pendingRecoveryRef.current = true;
      }
    });
  }, [botId, deviceId, enabled]);
  const profile = state?.key === key ? state.profile : undefined;
  const supported = enabled && !!deviceId && !!profile && profile.id === botId
    && profile.dmThreadsSupported && !!canonicalSessionId && profile.canonicalSessionId === canonicalSessionId;
  return { profile, supported };
}

export async function findRemoteBotDmTopic(deviceId: string, sessionId: string): Promise<Session | null> {
  try {
    const session = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [sessionId]) as Session | null;
    return session?.id === sessionId && session.source === 'bot' && session.status === 'active' ? session : null;
  } catch (error) {
    if (extractCode(error) === 'NOT_FOUND') return null;
    throw error;
  }
}

type RemoteBotDmTopicActivity = Pick<BotDmThreadIndexRow,
  'rootSessionId' | 'rootClientId' | 'lastMessagePreview' | 'lastMessageAt' | 'unreadCount'>;

async function readRemoteBotDmTopicIndex(
  deviceId: string, botId: string, rootSessionId: string, knownIds: ReadonlySet<string> | null, isCurrent: () => boolean,
): Promise<{ topicIds: ReadonlySet<string>; topics: ReadonlyMap<string, RemoteBotDmTopicActivity>; rows: BotDmThreadIndexRow[] | null } | null> {
  const profile = parseRemoteBotDmThreadProfile(await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:get', [botId]));
  if (!isCurrent()) return null;
  if (profile?.id !== botId || !profile.dmThreadsSupported || profile.canonicalSessionId !== rootSessionId) {
    throw new Error('Remote topic list is unavailable');
  }
  const topics = new Map(profile.sessions.flatMap(({ id, role, status, threadRoot, ...activity }) =>
    role === 'thread' && status === 'active' && threadRoot?.rootSessionId === rootSessionId
      ? [[id, { ...threadRoot, ...activity }] as const] : []));
  const ids = [...topics.keys()];
  if (knownIds?.size === ids.length && ids.every(id => knownIds.has(id))) return { topicIds: knownIds, topics, rows: null };
  const read = await readDmTopicPins(ids, deviceId, isCurrent);
  if (!isCurrent()) return null;
  const rows: BotDmThreadIndexRow[] = [];
  for (const { sessionId, value, errorCode } of read) {
    if (!value && errorCode !== 'NOT_FOUND') throw new Error('Remote topic details are unavailable');
    const topic = topics.get(sessionId);
    if (topic && value?.status === 'active') {
      const updatedAt = Date.parse(value.updatedAt);
      rows.push({ sessionId, ...topic, title: value.title, updatedAt: isDisplayableTime(updatedAt) ? updatedAt : -Infinity });
    }
  }
  return { topicIds: new Set(ids), topics, rows };
}

type RemoteBotDmTopicIndex = { status: 'loading' | 'failed' | 'ready'; rows: readonly BotDmThreadIndexRow[] };
const LOADING_INDEX: RemoteBotDmTopicIndex = { status: 'loading', rows: [] };
const INDEX_SETTLE_MS = 120;

export function changesTopicCounts(payload: unknown, botId: string): boolean {
  const changed = parseRemoteResourceChangedPayload(payload);
  const kind = changed?.activity?.kind;
  return changed?.collectionId === 'teammates' && (kind === 'read-position' || kind === 'topic-message')
    && !!changed.resourceRefs?.some(ref => ref.kind === 'bot' && ref.id === botId);
}

export function clearsMainChat(push: { channel: string; payload: unknown }, rootSessionId: string): boolean {
  if (push.channel !== 'local-db:sessions:patched') return false;
  const { sessionId, patch } = (push.payload ?? {}) as { sessionId?: unknown; patch?: Partial<Session> | null };
  return sessionId === rootSessionId && patch?.clearedAt !== undefined;
}

export function useRemoteTopicChanges(deviceId: string, botId: string) {
  const readChanges = useRef<(() => void) | null>(null);
  const topicState = useRemoteBotValue(deviceId, botId, bot => `${bot.topicUnreadCount}:${bot.topicTimestamp}`);
  const seenTopicState = useRef(topicState);
  useEffect(() => {
    if (seenTopicState.current === topicState) return;
    seenTopicState.current = topicState;
    readChanges.current?.();
  }, [topicState]);
  return readChanges;
}

export function useRemoteBotDmTopicIndex(
  deviceId: string, botId: string, rootSessionId: string, open: boolean, visible: boolean,
) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [index, setIndex] = useState(LOADING_INDEX);
  const readNow = useRef<(() => void) | null>(null);
  const readChanges = useRemoteTopicChanges(deviceId, botId);
  const listedIds = useRef<ReadonlySet<string> | null>(null);
  const topicUnread = useRemoteTopicUnreadCount(deviceId, botId);
  useEffect(() => open ? () => {
    listedIds.current = null;
    setIndex(LOADING_INDEX);
  } : undefined, [botId, deviceId, open, owner, rootSessionId]);
  useEffect(() => {
    if (!open || !visible) return;
    let cancelled = false;
    let reading = false;
    let outdated = false;
    let pending: 'topics' | 'all' | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changedWhileReading = new Set<string>();
    const renamedWhileReading = new Map<string, string>();
    const isCurrent = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    const run = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (reading || !pending || !isCurrent()) return;
      const need = pending;
      pending = null;
      reading = true;
      outdated = false;
      changedWhileReading.clear();
      renamedWhileReading.clear();
      try {
        const result = await readRemoteBotDmTopicIndex(deviceId, botId, rootSessionId,
          need === 'topics' ? listedIds.current : null, () => isCurrent() && !outdated);
        if (result && isCurrent() && !outdated) {
          listedIds.current = result.topicIds;
          if (result.rows) {
            const rows = result.rows.map(row => ({ ...row, title: renamedWhileReading.get(row.sessionId) ?? row.title }));
            applyReadDmTopicTitles(rows, deviceId);
            setIndex({ status: 'ready', rows });
          } else {
            setIndex(previous => ({ ...previous, rows: previous.rows.map(({ sessionId, title, updatedAt, ...row }) =>
              ({ ...(result.topics.get(sessionId) ?? row), sessionId, title, updatedAt })) }));
          }
          if ([...changedWhileReading].some(id => result.topicIds.has(id))) pending = 'all';
        }
      } catch {
        if (isCurrent() && !outdated) setIndex(previous => previous.status === 'ready' ? previous : { status: 'failed', rows: [] });
      } finally {
        reading = false;
        if (outdated) pending = pending === 'all' ? 'all' : need;
      }
      void run();
    };
    const request = (need: 'topics' | 'all') => {
      if (pending !== 'all') pending = need;
      if (!reading) timer ??= setTimeout(() => { void run(); }, INDEX_SETTLE_MS);
    };
    const offTitles = followDmTopicTitles((sessionId, title, sourceDeviceId) => {
      if (reading && sourceDeviceId === deviceId) renamedWhileReading.set(sessionId, title);
    });
    const offPush = window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
      if (push.deviceId !== deviceId || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
      if (push.channel === REMOTE_RESOURCE_CHANGED_CHANNEL) {
        if (changesTopicCounts(push.payload, botId)) request('topics');
        return;
      }
      if (clearsMainChat(push, rootSessionId)) {
        outdated = reading;
        request('topics');
        return;
      }
      const payload = push.payload as {
        sessionId?: string; id?: string; source?: string; patch?: Partial<Session>; message?: { clientId?: string };
      } | null;
      const sessionId = payload?.sessionId ?? payload?.id;
      if (!payload || !sessionId) return;
      if (push.channel === 'local-db:sessions:created') {
        if (payload.source && payload.source !== 'bot') return;
        if (!listedIds.current?.has(sessionId)) { request('topics'); return; }
      } else if (push.channel === 'local-db:messages:created') {
        if (sessionId === rootSessionId && payload.message?.clientId?.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX)) {
          request('topics');
          return;
        }
      } else if (push.channel === 'local-db:messages:deleted') {
        if (sessionId === rootSessionId) { request('topics'); return; }
      } else if (push.channel !== 'local-db:sessions:patched' || !payload.patch
        || !('title' in payload.patch || 'status' in payload.patch)) return;
      if (listedIds.current?.has(sessionId)) request('all');
      else if (reading) changedWhileReading.add(sessionId);
    });
    readNow.current = () => { pending = 'all'; void run(); };
    readChanges.current = () => request('topics');
    readNow.current();
    return () => {
      cancelled = true;
      readNow.current = null;
      readChanges.current = null;
      clearTimeout(timer);
      offPush();
      offTitles();
    };
  }, [botId, deviceId, open, owner, rootSessionId, visible]);
  const rows = useMemo(() => topicUnread === undefined
    ? index.rows.map(row => ({ ...row, unreadCount: undefined })) : index.rows, [index.rows, topicUnread]);
  const refresh = useCallback(() => { readNow.current?.(); }, []);
  const retry = useCallback(() => {
    setIndex(LOADING_INDEX);
    readNow.current?.();
  }, []);
  return { ...index, rows, refresh, retry };
}

export async function ensureRemoteBotDmThread(
  deviceId: string,
  body: { botId: string; rootSessionId: string; rootClientId: string; title?: string },
): Promise<RemoteBotDmThreadEnsureResult> {
  const value = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:dm-thread:ensure', [body]);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const row = value as Record<string, unknown>;
  return {
    ok: row.ok === true,
    ...(typeof row.sessionId === 'string' && row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(typeof row.errorCode === 'string' ? { errorCode: row.errorCode } : {}),
    ...(typeof row.created === 'boolean' ? { created: row.created } : {}),
  };
}

export async function readRemoteBotDmThreadSession(deviceId: string, sessionId: string): Promise<Session> {
  const value = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [sessionId]);
  const session = value as Session | null;
  if (!session || session.id !== sessionId || session.source !== 'bot' || session.status !== 'active') {
    throw new Error('Invalid remote topic session');
  }
  return session;
}

export function commitRemoteBotDmThreadSession(deviceId: string, deviceName: string | null | undefined, session: Session): void {
  const existing = remoteProjectsStore.getSessionDeviceId(session.id);
  if (existing && existing !== deviceId) throw new Error('Conflicting remote topic owner');
  remoteProjectsStore.pinSessionOrigin(deviceId, session.id);
  remoteProjectsStore.addSessionDetail(deviceId, session);
}

export async function resolveRemoteBotDmThreadSession(input: {
  deviceId: string;
  botId: string;
  rootSessionId: string;
  rootClientId: string;
  title?: string;
  isCurrent: () => boolean;
  knownSessionId?: string | null;
}): Promise<RemoteBotDmThreadResolveResult> {
  let sessionId = input.knownSessionId ?? null;
  let session: Session | null = null;
  if (sessionId) {
    try {
      session = await readRemoteBotDmThreadSession(input.deviceId, sessionId);
    } catch {
      session = null;
      sessionId = null;
    }
  }
  if (!sessionId) {
    if (!input.isCurrent()) return { ok: false, kind: 'failed' };
    let result: RemoteBotDmThreadEnsureResult;
    try {
      result = await ensureRemoteBotDmThread(input.deviceId, {
        botId: input.botId,
        rootSessionId: input.rootSessionId,
        rootClientId: input.rootClientId,
        ...(input.title ? { title: input.title } : {}),
      });
    } catch (error) {
      return { ok: false, kind: isRemoteTopicUnavailable(error) ? 'unavailable' : 'failed' };
    }
    if (!result.ok || !result.sessionId) {
      return { ok: false, kind: result.errorCode === 'ROOT_UNAVAILABLE' ? 'rootUnavailable' : 'failed' };
    }
    if (!input.isCurrent()) return { ok: false, kind: 'failed' };
    sessionId = result.sessionId;
    try {
      session = await readRemoteBotDmThreadSession(input.deviceId, sessionId);
    } catch (error) {
      return { ok: false, kind: isRemoteTopicUnavailable(error) ? 'unavailable' : 'failed' };
    }
  }
  if (!session) return { ok: false, kind: 'failed' };
  return { ok: true, session };
}

function isRemoteTopicUnavailable(error: unknown): boolean {
  const code = extractCode(error);
  if (code === 'UNSUPPORTED_CAPABILITY' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  return /\[(?:UNSUPPORTED_CAPABILITY|DEVICE_LINK_CHANNEL_NOT_ALLOWED|CHANNEL_NOT_ALLOWED)\]/.test(text)
    || /no local IPC handler for channel/.test(text);
}

function extractCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const row = error as { code?: unknown; message?: unknown };
  if (typeof row.code === 'string') return row.code;
  if (typeof row.message === 'string') {
    const match = /\[([A-Z0-9_]+)\]/.exec(row.message);
    if (match) return match[1];
  }
  return undefined;
}
