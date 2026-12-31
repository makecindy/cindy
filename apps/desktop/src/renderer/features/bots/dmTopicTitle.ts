import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { isDefaultDraftSessionTitle, normalizeAutoTitle } from '@cindy/maker-shared/session-title';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { Session } from '@/lib/ccAgent.types';
import { readLocalSessionInFlight } from '@/lib/localSessionReadFlight';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { patchMeta } from '@/lib/sessionService';
import { stripBotGroupAttachmentLinks } from '../../../shared/botGroupChat';

export const DM_TOPIC_TITLE_MAX_CHARS = 128;
const MAX_IDLE_TITLES = 32;

interface TopicTitleEntry {
  sessionId: string;
  deviceId?: string;
  title?: string;
  renamed?: boolean;
  pending?: { title: string };
  revision: number;
  readers: number;
  readAgain?: boolean;
  justRead?: boolean;
  reading?: Promise<void>;
  writing?: Promise<void>;
  listeners: Set<() => void>;
}

type TopicTitleFollower = (sessionId: string, title: string, deviceId?: string) => void;

const entries = new Map<string, TopicTitleEntry>();
const followers = new Set<TopicTitleFollower>();
const recoveryListeners = new Set<(deviceId?: string) => void>();
let boundApi: unknown = null;
let unbind: (() => void) | null = null;
let ownerBound = false;

function entryKey(sessionId: string, deviceId?: string): string {
  return JSON.stringify([deviceId ?? null, sessionId]);
}

function entryFor(sessionId: string, deviceId?: string): TopicTitleEntry {
  const key = entryKey(sessionId, deviceId);
  let entry = entries.get(key);
  if (!entry) {
    entry = { sessionId, deviceId, revision: 0, readers: 0, listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function notify(entry: TopicTitleEntry): void {
  for (const listener of entry.listeners) listener();
}

function isIdle(entry: TopicTitleEntry): boolean {
  return entry.listeners.size === 0 && !entry.pending;
}

function releaseEntries(released: readonly TopicTitleEntry[]): void {
  for (const entry of released) {
    const key = entryKey(entry.sessionId, entry.deviceId);
    if (!isIdle(entry) || entries.get(key) !== entry) continue;
    entries.delete(key);
    if (entry.title !== undefined) entries.set(key, entry);
  }
  const isWorthKeeping = (entry: TopicTitleEntry) => Number(Boolean(entry.justRead || entry.renamed));
  const idle = [...entries].filter(([, candidate]) => isIdle(candidate))
    .sort(([, left], [, right]) => isWorthKeeping(left) - isWorthKeeping(right));
  for (const [idleKey] of idle.slice(0, -MAX_IDLE_TITLES)) entries.delete(idleKey);
}

function setTitle(entry: TopicTitleEntry, title: string, source: 'read' | 'change' = 'read'): void {
  entry.revision += 1;
  entry.renamed = source === 'change' || (entry.title === title && entry.renamed);
  entry.title = title;
}

function applyTitle(entry: TopicTitleEntry, title: string, source?: 'read' | 'change'): void {
  setTitle(entry, title, source);
  notify(entry);
}

function tellFollowers(sessionId: string, title: string, deviceId?: string): void {
  for (const follower of followers) follower(sessionId, title, deviceId);
}

function applyPatched(payload: unknown, deviceId?: string): void {
  const { sessionId, patch } = (payload ?? {}) as { sessionId?: unknown; patch?: Partial<Session> };
  if (typeof sessionId !== 'string' || typeof patch?.title !== 'string') return;
  const entry = entries.get(entryKey(sessionId, deviceId));
  if (entry) applyTitle(entry, patch.title, 'change');
  tellFollowers(sessionId, patch.title, deviceId);
}

function readTitle(entry: TopicTitleEntry, force = false): Promise<void> {
  if (entry.reading && !force) return entry.reading;
  const owner = getDataOwnerGeneration();
  const revision = entry.revision;
  const read = async (): Promise<void> => {
    const row = (entry.deviceId
      ? await window.electronAPI.deviceLink.invoke(entry.deviceId, 'local-db:sessions:get', [entry.sessionId])
      : await readLocalSessionInFlight(entry.sessionId)) as Session | null;
    if (entry.reading !== request || entry.revision !== revision || !isDataOwnerGenerationCurrent(owner)) return;
    if (row?.id !== entry.sessionId || typeof row.title !== 'string') return;
    applyTitle(entry, row.title);
    if (force) tellFollowers(entry.sessionId, row.title, entry.deviceId);
  };
  const request: Promise<void> = read().then(() => false, () => true).then((failed) => {
    if (entry.reading !== request) return;
    entry.reading = undefined;
    if (entry.readAgain && entry.readers > 0) return readTitle(entry);
    entry.readAgain = failed;
  });
  entry.reading = request;
  entry.readAgain = false;
  return request;
}

function recoverRemoteTitles(deviceId?: string): void {
  for (const listener of recoveryListeners) listener(deviceId);
  for (const [key, entry] of entries) {
    if (!entry.deviceId || (deviceId && entry.deviceId !== deviceId)) continue;
    entry.justRead = false;
    if (entry.reading) entry.readAgain = true;
    else if (entry.readers > 0) void readTitle(entry);
    else if (isIdle(entry)) entries.delete(key);
  }
}

function resetTitles(): void {
  for (const [key, entry] of entries) {
    entry.title = undefined;
    entry.renamed = false;
    entry.pending = undefined;
    entry.reading = undefined;
    entry.writing = undefined;
    entry.revision += 1;
    if (entry.listeners.size > 0) notify(entry);
    else entries.delete(key);
  }
}

export function startDmTopicTitleSync(): void {
  if (!ownerBound) {
    ownerBound = true;
    subscribeDataOwnerGeneration(resetTitles);
  }
  const api = window.electronAPI;
  if (boundApi === api) return;
  unbind?.();
  boundApi = api;
  const link = api?.deviceLink;
  let linkStatus: string | undefined;
  const onlineDevices = new Set<string>();
  const stops = [
    api?.localDb?.sessionsPush?.onPatched((payload, stamp) => {
      if (isDataOwnerPushCurrent(stamp)) applyPatched(payload);
    }),
    link?.onRemotePush?.((push, stamp) => {
      if (push.channel === 'local-db:sessions:patched' && isDeviceLinkRemotePushCurrent(push, stamp)) {
        applyPatched(push.payload, push.deviceId);
      }
    }),
    link?.onStatusChanged?.(({ status, directDataDeviceIds, dataPathChangedDeviceId }) => {
      const recovered = status === 'online' && linkStatus !== 'online';
      linkStatus = status;
      if (recovered) recoverRemoteTitles();
      else if (dataPathChangedDeviceId && directDataDeviceIds?.includes(dataPathChangedDeviceId)) {
        recoverRemoteTitles(dataPathChangedDeviceId);
      }
    }),
    link?.onPresenceChanged?.(({ deviceId, online }) => {
      if (!online) onlineDevices.delete(deviceId);
      else if (!onlineDevices.has(deviceId)) {
        onlineDevices.add(deviceId);
        recoverRemoteTitles(deviceId);
      }
    }),
    link?.onPeerLinkReopened?.(({ deviceId }) => recoverRemoteTitles(deviceId)),
  ];
  unbind = () => stops.forEach((stop) => stop?.());
}

export function followDmTopicTitles(follower: TopicTitleFollower): () => void {
  startDmTopicTitleSync();
  followers.add(follower);
  return () => { followers.delete(follower); };
}

export function onDmTopicDeviceRecovered(listener: (deviceId?: string) => void): () => void {
  startDmTopicTitleSync();
  recoveryListeners.add(listener);
  return () => { recoveryListeners.delete(listener); };
}

export function topicTabTitle(title: string | null | undefined): string | undefined {
  return title ? Array.from(title).slice(0, DM_TOPIC_TITLE_MAX_CHARS).join('') : undefined;
}

export function newTopicTitle(rootContent: string | undefined): string | undefined {
  return normalizeAutoTitle(stripBotGroupAttachmentLinks(rootContent ?? '')) || undefined;
}

function confirmedTitle(entry?: TopicTitleEntry, fallbackTitle?: string): string | undefined {
  const title = entry?.title ?? fallbackTitle;
  return title && (entry?.renamed || !isDefaultDraftSessionTitle(title)) ? title : undefined;
}

export function getConfirmedDmTopicTitle(
  sessionId: string | null | undefined,
  deviceId?: string,
  fallbackTitle?: string,
): string | undefined {
  return confirmedTitle(sessionId ? entries.get(entryKey(sessionId, deviceId)) : undefined, fallbackTitle);
}

function getShownTitle(sessionId: string | null | undefined, deviceId?: string): string | undefined {
  const entry = sessionId ? entries.get(entryKey(sessionId, deviceId)) : undefined;
  return entry?.pending?.title ?? confirmedTitle(entry);
}

function subscribeTitles(listener: () => void, sessionIds: readonly string[], deviceId?: string): () => void {
  startDmTopicTitleSync();
  const subscribed = sessionIds.map((sessionId) => entryFor(sessionId, deviceId));
  for (const entry of subscribed) entry.listeners.add(listener);
  return () => {
    for (const entry of subscribed) entry.listeners.delete(listener);
    releaseEntries(subscribed);
  };
}

function useTitle(
  select: typeof getShownTitle,
  sessionId: string | null | undefined,
  deviceId?: string,
): string | undefined {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const windowShown = useWindowShown();
  const subscribe = useCallback((listener: () => void) => (
    subscribeTitles(listener, sessionId ? [sessionId] : [], deviceId)
  ), [deviceId, sessionId]);
  const title = useSyncExternalStore(subscribe, () => select(sessionId, deviceId));
  useEffect(() => {
    if (!sessionId || !windowShown) return;
    const entry = entryFor(sessionId, deviceId);
    entry.readers += 1;
    const known = entry.readers > 1 && entry.title !== undefined && !entry.readAgain;
    if (!known && !entry.justRead) void readTitle(entry);
    entry.justRead = false;
    return () => { entry.readers -= 1; };
  }, [deviceId, owner, sessionId, windowShown]);
  return title;
}

export function followDmTopicRead(sessionId: string, deviceId: string): (title: string) => void {
  const entry = entries.get(entryKey(sessionId, deviceId));
  const revision = entry?.revision;
  return (title) => {
    if (!entry || entry.revision !== revision) return;
    if (entry.title !== title) applyTitle(entry, title);
    entry.justRead = entry.readers === 0;
  };
}

export function useDmTopicTitle(sessionId: string | null | undefined, deviceId?: string): string | undefined {
  return useTitle(getShownTitle, sessionId, deviceId);
}

export function useConfirmedDmTopicTitle(sessionId: string | null | undefined, deviceId?: string): string | undefined {
  return useTitle(getConfirmedDmTopicTitle, sessionId, deviceId);
}

export function applyReadDmTopicTitles(topics: readonly { sessionId: string; title: string }[], deviceId: string): void {
  for (const topic of topics) {
    const entry = entries.get(entryKey(topic.sessionId, deviceId));
    if (entry && entry.title !== topic.title) applyTitle(entry, topic.title);
  }
}

export function useListedDmTopics<T extends { sessionId: string; title: string }>(
  topics: readonly T[],
  deviceId?: string,
): readonly T[] {
  const ids = JSON.stringify(topics.map((topic) => topic.sessionId).sort());
  const subscribe = useCallback((listener: () => void) => (
    subscribeTitles(listener, JSON.parse(ids) as string[], deviceId)
  ), [deviceId, ids]);
  const titles = useSyncExternalStore(subscribe, () => JSON.stringify(
    topics.map((topic) => {
      const entry = entries.get(entryKey(topic.sessionId, deviceId));
      return entry?.pending?.title ?? entry?.title ?? topic.title;
    }),
  ));
  const listedTitles = useRef(new Map<string, string>());
  useEffect(() => {
    const listed = new Map<string, string>();
    const listeners = new Set<() => void>();
    for (const topic of topics) {
      const key = entryKey(topic.sessionId, deviceId);
      const entry = entryFor(topic.sessionId, deviceId);
      if (!entry.renamed && listedTitles.current.get(key) !== topic.title && entry.title !== topic.title) {
        setTitle(entry, topic.title);
        for (const listener of entry.listeners) listeners.add(listener);
      }
      listed.set(key, topic.title);
    }
    listedTitles.current = listed;
    for (const listener of listeners) listener();
  }, [deviceId, topics]);
  return useMemo(() => {
    const shown = JSON.parse(titles) as string[];
    return topics.map((topic, index) => ({ ...topic, title: shown[index] ?? topic.title }));
  }, [titles, topics]);
}

export async function renameDmTopic({ sessionId, deviceId, title }: {
  sessionId: string;
  deviceId?: string;
  title: string;
}): Promise<void> {
  startDmTopicTitleSync();
  const owner = getDataOwnerGeneration();
  const entry = entryFor(sessionId, deviceId);
  const pending = { title };
  entry.pending = pending;
  notify(entry);
  const write = async (): Promise<void> => {
    if (entry.pending !== pending || !isDataOwnerGenerationCurrent(owner)) return;
    const revision = entry.revision;
    await patchMeta(sessionId, { title }, deviceId ? { kind: 'device-link', deviceId } : { kind: 'local' });
    if (!isDataOwnerGenerationCurrent(owner) || (entry.title === title && entry.renamed)) return;
    if (entry.revision === revision || entry.title === title) {
      applyTitle(entry, title, 'change');
      tellFollowers(sessionId, title, deviceId);
    } else await readTitle(entry, true);
  };
  const writing = entry.writing ? entry.writing.then(write) : write();
  const settled = writing.catch(() => undefined);
  entry.writing = settled;
  try {
    await writing;
  } finally {
    if (entry.writing === settled) entry.writing = undefined;
    if (entry.pending === pending) {
      entry.pending = undefined;
      notify(entry);
      releaseEntries([entry]);
    }
  }
}
