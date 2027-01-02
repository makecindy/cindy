import { useCallback, useMemo, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { readSessionBatch, type SessionReadResult } from '@/lib/sessionBatchRead';
import { patchMeta } from '@/lib/sessionService';
import { SESSION_READ_BATCH_LIMIT } from '../../../shared/sessionRead';

const MAX_IDLE_PINS = 256;

interface TopicPinEntry {
  sessionId: string;
  deviceId?: string;
  pinnedAt?: string | null;
  pending?: { pinnedAt: string | null };
  revision: number;
  reading?: object;
  writing?: Promise<void>;
  listeners: Set<() => void>;
}

type TopicPinFollower = (sessionId: string, pinnedAt: string | null, deviceId?: string) => void;

const entries = new Map<string, TopicPinEntry>();
const followers = new Set<TopicPinFollower>();
let boundApi: unknown = null;
let unbind: (() => void) | null = null;
let ownerBound = false;

function entryKey(sessionId: string, deviceId?: string): string {
  return JSON.stringify([deviceId ?? null, sessionId]);
}

function entryFor(sessionId: string, deviceId?: string): TopicPinEntry {
  const key = entryKey(sessionId, deviceId);
  let entry = entries.get(key);
  if (!entry) {
    entry = { sessionId, deviceId, revision: 0, listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function notify(entry: TopicPinEntry): void {
  for (const listener of entry.listeners) listener();
}

function isIdle(entry: TopicPinEntry): boolean {
  return entry.listeners.size === 0 && !entry.pending && !entry.reading;
}

function releaseEntries(released: readonly TopicPinEntry[]): void {
  for (const entry of released) {
    const key = entryKey(entry.sessionId, entry.deviceId);
    if (!isIdle(entry) || entries.get(key) !== entry) continue;
    entries.delete(key);
    if (entry.pinnedAt !== undefined) entries.set(key, entry);
  }
  const idle = [...entries].filter(([, entry]) => isIdle(entry));
  for (const [key] of idle.slice(0, -MAX_IDLE_PINS)) entries.delete(key);
}

function applyPinnedAt(entry: TopicPinEntry, pinnedAt: string | null): void {
  entry.revision += 1;
  if (entry.pinnedAt === pinnedAt) return;
  entry.pinnedAt = pinnedAt;
  notify(entry);
}

function readPinnedAt(value: unknown): string | null | undefined {
  return value === null || typeof value === 'string' ? value : undefined;
}

function applyPatched(payload: unknown, deviceId?: string): void {
  const { sessionId, patch } = (payload ?? {}) as { sessionId?: unknown; patch?: Partial<Session> };
  const pinnedAt = readPinnedAt(patch?.pinnedAt);
  if (typeof sessionId !== 'string' || pinnedAt === undefined) return;
  const entry = entries.get(entryKey(sessionId, deviceId));
  if (entry) applyPinnedAt(entry, pinnedAt);
  for (const follower of followers) follower(sessionId, pinnedAt, deviceId);
}

function resetPins(): void {
  for (const [key, entry] of entries) {
    entry.pinnedAt = undefined;
    entry.pending = undefined;
    entry.reading = undefined;
    entry.writing = undefined;
    entry.revision += 1;
    if (entry.listeners.size > 0) notify(entry);
    else entries.delete(key);
  }
}

function startDmTopicPinSync(): void {
  if (!ownerBound) {
    ownerBound = true;
    subscribeDataOwnerGeneration(resetPins);
  }
  const api = window.electronAPI;
  if (boundApi === api) return;
  unbind?.();
  boundApi = api;
  const stops = [
    api?.localDb?.sessionsPush?.onPatched((payload, stamp) => {
      if (isDataOwnerPushCurrent(stamp)) applyPatched(payload);
    }),
    api?.deviceLink?.onRemotePush?.((push, stamp) => {
      if (push.channel === 'local-db:sessions:patched' && isDeviceLinkRemotePushCurrent(push, stamp)) {
        applyPatched(push.payload, push.deviceId);
      }
    }),
  ];
  unbind = () => stops.forEach((stop) => stop?.());
}

export function followDmTopicPins(follower: TopicPinFollower): () => void {
  startDmTopicPinSync();
  followers.add(follower);
  return () => { followers.delete(follower); };
}

export async function readDmTopicPins(
  sessionIds: readonly string[],
  deviceId?: string,
  isCurrent: () => boolean = () => true,
): Promise<SessionReadResult[]> {
  startDmTopicPinSync();
  const owner = getDataOwnerGeneration();
  const request = {};
  const revisions = new Map<TopicPinEntry, number>();
  for (const sessionId of new Set(sessionIds)) {
    const entry = entryFor(sessionId, deviceId);
    entry.reading = request;
    revisions.set(entry, entry.revision);
  }
  const targets = [...revisions.keys()];
  const results: SessionReadResult[] = [];
  try {
    for (let start = 0; start < targets.length; start += SESSION_READ_BATCH_LIMIT) {
      const chunk = targets.slice(start, start + SESSION_READ_BATCH_LIMIT);
      const batch = await readSessionBatch(chunk.map((entry) => entry.sessionId), deviceId);
      if (!isDataOwnerGenerationCurrent(owner) || !isCurrent()) return results;
      results.push(...batch);
      const read = new Map(batch.map((result) => [result.sessionId, result]));
      for (const entry of chunk) {
        const result = read.get(entry.sessionId);
        if (entry.reading !== request || entry.revision !== revisions.get(entry)) continue;
        if (result?.value) applyPinnedAt(entry, readPinnedAt(result.value.pinnedAt) ?? null);
        else if (result?.errorCode === 'NOT_FOUND') applyPinnedAt(entry, null);
      }
      if (batch.some((result) => !result.value && result.errorCode !== 'NOT_FOUND')) return results;
    }
    return results;
  } finally {
    const finished = targets.filter((entry) => entry.reading === request);
    for (const entry of finished) entry.reading = undefined;
    releaseEntries(finished);
  }
}

function shownPinnedAt(sessionId: string, deviceId?: string): string | null {
  const entry = entries.get(entryKey(sessionId, deviceId));
  return (entry?.pending ? entry.pending.pinnedAt : entry?.pinnedAt) ?? null;
}

export function isDmTopicPinKnown(sessionId: string, deviceId?: string): boolean {
  return entries.get(entryKey(sessionId, deviceId))?.pinnedAt !== undefined;
}

export function useDmTopicPins(sessionIds: readonly string[], deviceId?: string): ReadonlyMap<string, string> {
  const ids = JSON.stringify([...sessionIds].sort());
  const subscribe = useCallback((listener: () => void) => {
    startDmTopicPinSync();
    const subscribed = (JSON.parse(ids) as string[]).map((sessionId) => entryFor(sessionId, deviceId));
    for (const entry of subscribed) entry.listeners.add(listener);
    return () => {
      for (const entry of subscribed) entry.listeners.delete(listener);
      queueMicrotask(() => releaseEntries(subscribed));
    };
  }, [deviceId, ids]);
  const pins = useSyncExternalStore(subscribe, () => JSON.stringify(
    (JSON.parse(ids) as string[]).flatMap((sessionId) => {
      const pinnedAt = shownPinnedAt(sessionId, deviceId);
      return pinnedAt ? [[sessionId, pinnedAt]] : [];
    }),
  ));
  return useMemo(() => new Map(JSON.parse(pins) as [string, string][]), [pins]);
}

export async function setDmTopicPinned({ sessionId, deviceId, pinned }: {
  sessionId: string;
  deviceId?: string;
  pinned: boolean;
}): Promise<void> {
  startDmTopicPinSync();
  const owner = getDataOwnerGeneration();
  const entry = entryFor(sessionId, deviceId);
  const pending = { pinnedAt: pinned ? entry.pinnedAt ?? new Date().toISOString() : null };
  entry.pending = pending;
  notify(entry);
  const write = async (): Promise<void> => {
    if (entry.pending !== pending || !isDataOwnerGenerationCurrent(owner)) return;
    const revision = entry.revision;
    let saved: Session | null;
    try {
      saved = await patchMeta(sessionId, { pinnedAt: pending.pinnedAt }, deviceId ? { kind: 'device-link', deviceId } : { kind: 'local' });
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner)) void readDmTopicPins([sessionId], deviceId);
      throw error;
    }
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const pinnedAt = readPinnedAt(saved?.pinnedAt);
    if (pinnedAt !== undefined && entry.revision === revision) applyPinnedAt(entry, pinnedAt);
    else if (pinnedAt === undefined || entry.pinnedAt !== pinnedAt) await readDmTopicPins([sessionId], deviceId);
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
