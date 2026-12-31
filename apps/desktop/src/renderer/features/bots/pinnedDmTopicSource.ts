import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { compareDmTopics } from '@cindy/maker-shared';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { BotDmThreadIndexRow } from './BotDmThreadIndexPanel';
import type { BotSessionProjection } from './botStore';
import { followDmTopicPins, isDmTopicPinKnown, readDmTopicPins, useDmTopicPins } from './dmTopicPin';
import { applyReadDmTopicTitles, followDmTopicTitles, onDmTopicDeviceRecovered, useListedDmTopics } from './dmTopicTitle';
import { changesTopicCounts, clearsMainChat, parseRemoteBotDmThreadProfile, useRemoteTopicChanges, type RemoteBotDmThreadProfile } from './remoteBotDmThreads';

export interface BotDmPinnedTopic {
  sessionId: string;
  rootSessionId: string;
  rootClientId: string;
  title: string;
  unread: boolean;
}

export interface BotDmPinnedTopicsValue {
  deviceId?: string;
  topics: readonly BotDmPinnedTopic[];
  openingSessionId?: string | null;
  open: (topic: BotDmPinnedTopic) => void;
}

const RECOVERY_SETTLE_MS = 200;
const TOPICS_SETTLE_MS = 120;

function usePinnedTopics(candidates: readonly BotDmPinnedTopic[], deviceId?: string): readonly BotDmPinnedTopic[] {
  const pins = useDmTopicPins(useMemo(() => candidates.map((topic) => topic.sessionId), [candidates]), deviceId);
  const listed = useListedDmTopics(candidates, deviceId);
  return useMemo(() => listed
    .filter((topic) => pins.has(topic.sessionId))
    .map((topic) => ({ topic, pinnedAt: pins.get(topic.sessionId), unread: topic.unread, at: 0 }))
    .sort(compareDmTopics)
    .map(({ topic }) => topic), [listed, pins]);
}

export function useLocalPinnedDmTopics({ sessions, indexed, rootSessionId, enabled, visible }: {
  sessions: readonly BotSessionProjection[];
  indexed: readonly BotSessionProjection[];
  rootSessionId: string;
  enabled: boolean;
  visible: boolean;
}): readonly BotDmPinnedTopic[] {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const candidates = useMemo(() => (enabled ? sessions : []).flatMap((session) =>
    session.role === 'thread' && session.status === 'active' && !session.threadLinkArchived
      && session.threadRoot?.rootSessionId === rootSessionId
      ? [{ sessionId: session.id, ...session.threadRoot, title: session.title, unread: (session.unreadCount ?? 0) > 0 }]
      : []), [enabled, rootSessionId, sessions]);
  const ids = JSON.stringify([...new Set([...candidates.map((topic) => topic.sessionId), ...indexed.map((session) => session.id)])].sort());
  const scope = JSON.stringify([owner.dataOwnerId, owner.generation, rootSessionId]);
  const readScope = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !visible) {
      readScope.current = null;
      return;
    }
    const listed = JSON.parse(ids) as string[];
    const unread = readScope.current === scope ? listed.filter((sessionId) => !isDmTopicPinKnown(sessionId)) : listed;
    readScope.current = scope;
    if (unread.length === 0) return;
    let current = true;
    void readDmTopicPins(unread, undefined, () => current);
    return () => { current = false; };
  }, [enabled, ids, scope, visible]);
  return usePinnedTopics(candidates);
}

function activeTopics(profile: RemoteBotDmThreadProfile, rootSessionId: string): Omit<BotDmPinnedTopic, 'title'>[] {
  return profile.sessions.flatMap(({ id, role, status, threadRoot, unreadCount = 0 }) =>
    role === 'thread' && status === 'active' && threadRoot?.rootSessionId === rootSessionId
      ? [{ sessionId: id, ...threadRoot, unread: unreadCount > 0 }] : []);
}

const NO_TOPICS: readonly BotDmPinnedTopic[] = [];

export function useRemotePinnedDmTopics({ deviceId, botId, rootSessionId, profile, enabled, visible, indexOpen, indexRows }: {
  deviceId: string;
  botId: string;
  rootSessionId: string;
  profile: RemoteBotDmThreadProfile | null | undefined;
  enabled: boolean;
  visible: boolean;
  indexOpen: boolean;
  indexRows: readonly BotDmThreadIndexRow[] | null;
}): { topics: readonly BotDmPinnedTopic[]; refresh: () => void } {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const scope = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, botId, rootSessionId]);
  const [listed, setListed] = useState<{ scope: string; topics: readonly BotDmPinnedTopic[] } | null>(null);
  const topics = enabled && listed?.scope === scope ? listed.topics : NO_TOPICS;
  const topicsRef = useRef(topics);
  topicsRef.current = topics;
  const pinned = usePinnedTopics(topics, deviceId);
  const anyPinned = useRef(false);
  anyPinned.current = pinned.length > 0;
  const stale = useRef<'counts' | 'topics' | null>(null);
  const readScope = useRef<string | null>(null);
  const seededBy = useRef<RemoteBotDmThreadProfile | null>(null);
  const clearedRoot = useRef<string | null>(null);
  const appliedRows = useRef<readonly BotDmThreadIndexRow[] | null>(null);
  const readChanges = useRemoteTopicChanges(deviceId, botId);
  const readAgain = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled || !visible) readScope.current = null;
  }, [enabled, visible]);

  useEffect(() => window.electronAPI.deviceLink?.onRemotePush?.((push, stamp) => {
    if (push.deviceId === deviceId && isDeviceLinkRemotePushCurrent(push, stamp) && clearsMainChat(push, rootSessionId)) {
      clearedRoot.current = scope;
    }
  }), [deviceId, rootSessionId, scope]);

  useEffect(() => {
    if (!enabled || !visible || !indexRows || appliedRows.current === indexRows) return;
    appliedRows.current = indexRows;
    readScope.current = scope;
    setListed({ scope, topics: indexRows.map(({ sessionId, rootSessionId: origin, rootClientId, title, unreadCount = 0 }) =>
      ({ sessionId, rootSessionId: origin, rootClientId, title, unread: unreadCount > 0 })) });
  }, [enabled, indexRows, scope, visible]);

  useEffect(() => {
    if (!enabled || !visible || !profile) return;
    const isListed = (sessionId?: string) => topicsRef.current.some((topic) => topic.sessionId === sessionId);
    const changesCounts = (push: { channel: string; payload: unknown }) =>
      push.channel === REMOTE_RESOURCE_CHANGED_CHANNEL && changesTopicCounts(push.payload, botId);
    if (indexOpen) {
      const offPins = followDmTopicPins((sessionId, pinnedAt, sourceDeviceId) => {
        if (sourceDeviceId === deviceId && pinnedAt && !isListed(sessionId)) stale.current = 'topics';
      });
      const offPush = window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
        if (push.deviceId !== deviceId || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
        if (clearsMainChat(push, rootSessionId)) stale.current = 'topics';
        else if (changesCounts(push)) stale.current ??= 'counts';
      });
      return () => { offPins(); offPush(); };
    }
    let cancelled = false;
    let reading = false;
    let outdated = false;
    let pending: 'topics' | 'all' | null = null;
    let goneWhileReading: Array<(topic: BotDmPinnedTopic) => boolean> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    const isReadCurrent = () => isCurrent() && !outdated;
    const read = async (need: 'topics' | 'all', seed?: RemoteBotDmThreadProfile) => {
      const next = seed ?? parseRemoteBotDmThreadProfile(
        await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:get', [botId]),
      );
      if (!isReadCurrent() || next?.id !== botId || !next.dmThreadsSupported || next.canonicalSessionId !== rootSessionId) return;
      const candidates = activeTopics(next, rootSessionId);
      const unread = candidates.map((topic) => topic.sessionId)
        .filter((sessionId) => need === 'all' || !isListed(sessionId) || !isDmTopicPinKnown(sessionId, deviceId));
      const renamedWhileReading = new Map<string, string>();
      const unfollow = followDmTopicTitles((sessionId, title, sourceDeviceId) => {
        if (sourceDeviceId === deviceId) renamedWhileReading.set(sessionId, title);
      });
      const results = await readDmTopicPins(unread, deviceId, isReadCurrent).finally(unfollow);
      if (!isReadCurrent()) return;
      const readTitles = new Map(results.flatMap(({ sessionId, value }) =>
        value ? [[sessionId, renamedWhileReading.get(sessionId) ?? value.title] as const] : []));
      applyReadDmTopicTitles([...readTitles].map(([sessionId, title]) => ({ sessionId, title })), deviceId);
      const sessions = new Map(results.map((result) => [result.sessionId, result]));
      const known = new Map(topicsRef.current.map((topic) => [topic.sessionId, topic.title]));
      const complete = unread.every((sessionId) => {
        const result = sessions.get(sessionId);
        return result?.value || result?.errorCode === 'NOT_FOUND';
      });
      if (need === 'all') readScope.current = complete ? scope : null;
      else if (!complete) stale.current = 'topics';
      const listedNow = candidates.flatMap((topic) => {
        const result = sessions.get(topic.sessionId);
        if (result?.value && result.value.status !== 'active') return [];
        const title = readTitles.get(topic.sessionId)
          ?? (result?.errorCode === 'NOT_FOUND' ? undefined : known.get(topic.sessionId));
        return title === undefined ? [] : [{ ...topic, title }];
      }).filter((topic) => !goneWhileReading.some((gone) => gone(topic)));
      setListed((previous) => previous?.scope === scope && JSON.stringify(previous.topics) === JSON.stringify(listedNow)
        ? previous : { scope, topics: listedNow });
    };
    const start = (seed?: RemoteBotDmThreadProfile) => {
      clearTimeout(timer);
      timer = undefined;
      if (reading || !pending || !isCurrent()) return;
      const need = pending;
      pending = null;
      reading = true;
      outdated = false;
      goneWhileReading = [];
      stale.current = null;
      void read(need, seed).catch(() => { stale.current = 'topics'; }).then(() => {
        reading = false;
        if (outdated) pending = pending === 'all' ? 'all' : need;
        start();
      });
    };
    const run = (seed?: RemoteBotDmThreadProfile) => {
      pending = 'all';
      start(seed);
    };
    const request = () => {
      pending ??= 'topics';
      if (!reading) timer ??= setTimeout(() => start(), TOPICS_SETTLE_MS);
    };
    const refreshCounts = () => {
      if (anyPinned.current || reading) request();
      else stale.current ??= 'counts';
    };
    readChanges.current = refreshCounts;
    readAgain.current = () => run();
    if (readScope.current !== scope) {
      const seed = seededBy.current === profile || clearedRoot.current === scope ? undefined : profile;
      seededBy.current = profile;
      run(seed);
    } else if (stale.current === 'topics') request();
    else if (stale.current) refreshCounts();
    const drop = (gone: (topic: BotDmPinnedTopic) => boolean) => {
      if (reading) goneWhileReading.push(gone);
      setListed((previous) =>
        previous?.topics.some(gone) ? { ...previous, topics: previous.topics.filter((topic) => !gone(topic)) } : previous);
    };
    const offPins = followDmTopicPins((sessionId, pinnedAt, sourceDeviceId) => {
      if (sourceDeviceId === deviceId && pinnedAt && (!isListed(sessionId) || stale.current)) request();
    });
    const offPush = window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
      if (push.deviceId !== deviceId || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
      if (changesCounts(push)) {
        refreshCounts();
        return;
      }
      if (clearsMainChat(push, rootSessionId)) {
        outdated = reading;
        request();
        return;
      }
      const payload = push.payload as { sessionId?: string; patch?: Partial<Session>; clientIds?: unknown } | null;
      if (push.channel === 'local-db:sessions:patched' && payload?.patch?.status) {
        const { sessionId, patch: { status } } = payload;
        if (status !== 'active') drop((topic) => topic.sessionId === sessionId);
        else if (!isListed(sessionId)) request();
      } else if (push.channel === 'local-db:messages:deleted' && payload?.sessionId === rootSessionId && Array.isArray(payload.clientIds)) {
        const withdrawn = new Set(payload.clientIds);
        drop((topic) => withdrawn.has(topic.rootClientId));
      }
    });
    return () => {
      cancelled = true;
      if (pending || reading) stale.current = 'topics';
      clearTimeout(timer);
      readChanges.current = null;
      readAgain.current = null;
      offPins();
      offPush();
    };
  }, [botId, deviceId, enabled, indexOpen, owner, profile, rootSessionId, scope, visible]);

  useEffect(() => {
    if (!enabled || !visible) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onDmTopicDeviceRecovered((recoveredDeviceId) => {
      if (recoveredDeviceId && recoveredDeviceId !== deviceId) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (readAgain.current) readAgain.current();
        else void readDmTopicPins(topicsRef.current.map((topic) => topic.sessionId), deviceId);
      }, RECOVERY_SETTLE_MS);
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [deviceId, enabled, visible]);

  const refresh = useCallback(() => { readAgain.current?.(); }, []);
  return { topics: pinned, refresh };
}
