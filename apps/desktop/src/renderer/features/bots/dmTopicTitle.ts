import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { readLocalSessionInFlight } from '@/lib/localSessionReadFlight';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { patchMeta } from '@/lib/sessionService';

interface TopicTitleEntry {
  sessionId: string;
  deviceId?: string;
  title?: string;
  pending?: { title: string };
  revision: number;
  reading?: Promise<void>;
  listeners: Set<() => void>;
}

const entries = new Map<string, TopicTitleEntry>();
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
    entry = { sessionId, deviceId, revision: 0, listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function notify(entry: TopicTitleEntry): void {
  for (const listener of entry.listeners) listener();
}

function applyTitle(entry: TopicTitleEntry, title: string): void {
  entry.revision += 1;
  entry.title = title;
  notify(entry);
}

function applyPatched(payload: unknown, deviceId?: string): void {
  const { sessionId, patch } = (payload ?? {}) as { sessionId?: unknown; patch?: Partial<Session> };
  if (typeof sessionId !== 'string' || typeof patch?.title !== 'string') return;
  applyTitle(entryFor(sessionId, deviceId), patch.title);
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
    if (row?.id === entry.sessionId && typeof row.title === 'string') applyTitle(entry, row.title);
  };
  const request: Promise<void> = read().catch(() => undefined).finally(() => {
    if (entry.reading === request) entry.reading = undefined;
  });
  entry.reading = request;
  return request;
}

function recoverRemoteTitles(deviceId?: string): void {
  for (const [key, entry] of entries) {
    if (!entry.deviceId || (deviceId && entry.deviceId !== deviceId)) continue;
    if (entry.listeners.size > 0) void readTitle(entry, true);
    else if (!entry.pending) entries.delete(key);
  }
}

function resetTitles(): void {
  for (const [key, entry] of entries) {
    entry.title = undefined;
    entry.pending = undefined;
    entry.reading = undefined;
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
    link?.onStatusChanged?.(({ status }) => {
      const recovered = status === 'online' && linkStatus !== 'online';
      linkStatus = status;
      if (recovered) recoverRemoteTitles();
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

export function namedTopicTitle(title: string | null | undefined): string | undefined {
  return title && !isDefaultDraftSessionTitle(title) ? title : undefined;
}

export function getDmTopicTitle(sessionId: string | null | undefined, deviceId?: string): string | undefined {
  const entry = sessionId ? entries.get(entryKey(sessionId, deviceId)) : undefined;
  return entry?.pending?.title ?? entry?.title;
}

export function useDmTopicTitle(
  sessionId: string | null | undefined,
  deviceId?: string,
  { read = true }: { read?: boolean } = {},
): string | undefined {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const subscribe = useCallback((listener: () => void) => {
    if (!sessionId) return () => {};
    startDmTopicTitleSync();
    const entry = entryFor(sessionId, deviceId);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && entry.title === undefined && !entry.pending
        && entries.get(entryKey(sessionId, deviceId)) === entry) entries.delete(entryKey(sessionId, deviceId));
    };
  }, [deviceId, sessionId]);
  const title = useSyncExternalStore(subscribe, () => getDmTopicTitle(sessionId, deviceId));
  useEffect(() => {
    if (sessionId && read) void readTitle(entryFor(sessionId, deviceId));
  }, [deviceId, owner, read, sessionId]);
  return title;
}

export async function renameDmTopic(input: {
  sessionId: string;
  deviceId?: string;
  previousTitle: string;
  title: string;
}): Promise<void> {
  startDmTopicTitleSync();
  const owner = getDataOwnerGeneration();
  const entry = entryFor(input.sessionId, input.deviceId);
  entry.title ??= input.previousTitle;
  const pending = { title: input.title };
  const revision = entry.revision;
  entry.pending = pending;
  notify(entry);
  try {
    await patchMeta(
      input.sessionId,
      { title: input.title },
      input.deviceId ? { kind: 'device-link', deviceId: input.deviceId } : { kind: 'local' },
    );
    if (!isDataOwnerGenerationCurrent(owner) || entry.title === input.title) return;
    if (entry.revision === revision) applyTitle(entry, input.title);
    else await readTitle(entry, true);
  } finally {
    if (entry.pending === pending) {
      entry.pending = undefined;
      notify(entry);
    }
  }
}
