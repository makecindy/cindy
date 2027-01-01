import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import type { ChatActor, ChatSetHomeResult } from './chatServerClient';
import { useChatClient } from './useChatServer';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import { cacheCloudHome, patchCachedCloudHome, peekCachedCloudHome, readCachedCloudHome,
  subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { forgetCloudConversation } from './cloudConversationCache';

const NO_ACTORS: ChatActor[] = [];
const NO_CINDY_IDS: string[] = [];
const NO_NAMES: ReadonlyMap<string, string> = new Map();
const NO_RETIRED: ReadonlySet<string> = new Set();

type CloudHomeReply = { owner: ReturnType<typeof getMobileAuthOwner>; connectionEpoch: number; actors: readonly ChatActor[] };
let latestReply: CloudHomeReply | null = null;
let latestRefresh = 0;
const replyListeners = new Set<() => void>();

function publishCloudHomeReply(reply: CloudHomeReply | null): void {
  if (latestReply === reply) return;
  latestReply = reply;
  replyListeners.forEach(listener => listener());
}

function subscribeCloudHomeReply(listener: () => void): () => void {
  replyListeners.add(listener);
  return () => { replyListeners.delete(listener); };
}

function readCloudHomeReply(): CloudHomeReply | null {
  return latestReply;
}

function confirmedActorsFor(reply: CloudHomeReply | null, connectionEpoch: number): readonly ChatActor[] {
  return reply?.connectionEpoch === connectionEpoch && isMobileAuthOwnerCurrent(reply.owner) ? reply.actors : NO_ACTORS;
}

export function getConfirmedCloudCompanionActors(connectionEpoch: number): readonly ChatActor[] {
  return confirmedActorsFor(latestReply, connectionEpoch);
}

export function useConfirmedCloudCompanionActors(connectionEpoch: number): readonly ChatActor[] {
  return confirmedActorsFor(useSyncExternalStore(subscribeCloudHomeReply, readCloudHomeReply), connectionEpoch);
}

export function useCloudCompanionHome(enabled: boolean) {
  const api = useChatClient();
  const { readDeviceList } = useDeviceLinkActions();
  const { connectionEpoch, status } = useDeviceLinkPeerConnection();
  const getSnapshot = useCallback(() => peekCachedCloudHome(api.userId, api.realm), [api.userId, api.realm]);
  const cached = useSyncExternalStore(subscribeRemoteResourceCache, getSnapshot, getSnapshot);
  const deviceNames = useMemo(() => cached ? new Map(cached.deviceNames) : NO_NAMES, [cached]);
  const cachedActors = cached?.actors;
  const actors = useMemo(() => cachedActors?.filter(actor => actor.retired !== true) ?? NO_ACTORS, [cachedActors]);
  const retiredBotIds = useMemo(() => {
    if (!cachedActors) return NO_RETIRED;
    const activeBotIds = new Set(actors.filter(actor => actor.kind === 'bot').map(actor => actor.externalId));
    return new Set(cachedActors.filter(actor => actor.retired === true && !activeBotIds.has(actor.externalId))
      .map(actor => actor.externalId));
  }, [actors, cachedActors]);
  const [failure, setFailure] = useState<{ owner: string; error: string } | null>(null);
  const generation = useRef(0);
  useEffect(() => { if (api.enabled) void readCachedCloudHome(api.userId, api.realm); }, [api]);
  const refresh = useCallback(async () => {
    if (!enabled || !api.enabled) return;
    const run = ++generation.current;
    const owner = getMobileAuthOwner();
    const confirmation = ++latestRefresh;
    publishCloudHomeReply(null);
    const current = () => run === generation.current && api.current();
    try {
      const { companionHome } = await api.client.capabilities();
      const actorRows = companionHome ? await api.client.actors({ includeRetiredCompanions: true }) : NO_ACTORS;
      const actors = actorRows.filter(actor => actor.retired !== true);
      if (!current()) return;
      const previous = peekCachedCloudHome(api.userId, api.realm);
      const previousNames = previous?.deviceNames ?? [];
      const returnedIds = new Set(actorRows.map(actor => actor.id));
      const missingRetired = companionHome
        ? (previous?.actors ?? []).filter(actor => actor.retired === true && !returnedIds.has(actor.id)).slice(-200)
        : [];
      if (companionHome) {
        const ids = new Set(actors.map(actor => actor.id));
        await Promise.all((previous?.actors ?? []).filter(actor => actor.retired !== true && !ids.has(actor.id)).map(actor => forgetCloudConversation(actor.id)));
        if (!current()) return;
      }
      const cindyIds = (previous?.cindyIds ?? []).filter(id => actors.some(actor => actor.externalId === id));
      await cacheCloudHome(api.userId, api.realm, {
        supported: companionHome, actors: [...actorRows, ...missingRetired], cindyIds, deviceNames: previousNames,
      }, current);
      if (!current()) return;
      if (confirmation === latestRefresh && status === 'online' && owner.accountId === api.userId
        && isMobileAuthOwnerCurrent(owner)) publishCloudHomeReply({ owner, connectionEpoch, actors });
      setFailure(null);
      if (companionHome && actors.length) {
        const enrich = (patch: { deviceNames?: Array<[string, string]>; cindyIds?: string[] }) =>
          patchCachedCloudHome(api.userId, api.realm, patch, current);
        await Promise.all([
          readDeviceList().then(({ devices }) => {
            const merged = new Map<string, string>();
            for (const [id, name] of previousNames) {
              const known = knownMobileDeviceName(id, name);
              if (known) merged.set(id, known);
            }
            for (const device of devices) {
              const known = knownMobileDeviceName(device.deviceId, device.name);
              if (known) merged.set(device.deviceId, known);
            }
            return enrich({ deviceNames: [...merged.entries()] });
          }, () => undefined),
          api.client.cindyCompanionIds(actors, cindyIds, current).then(ids => enrich({ cindyIds: ids })),
        ]);
      }
    } catch (error) {
      if (!current()) return;
      const candidate = (error as { code?: unknown })?.code;
      const code = typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate) ? candidate : 'CLOUD_ROSTER_FAILED';
      mobileDebugLog('warn', 'recovery', 'companion-roster-refresh', { source: 'cloud', code, status: (error as { status?: number })?.status });
      setFailure({ owner: api.owner, error: code });
    }
  }, [api, enabled, readDeviceList, connectionEpoch, status]);
  useFocusEffect(useCallback(() => {
    if (!enabled || !api.enabled) return;
    void refresh();
    const unsubscribe = api.subscribeActorsChanged(() => { void refresh(); });
    const foreground = AppState.addEventListener('change', value => { if (value === 'active') void refresh(); });
    return () => { generation.current += 1; unsubscribe(); foreground.remove(); };
  }, [api.enabled, enabled, refresh]));
  const setHome = useCallback(async (actorId: string, homeDeviceId: string, expected: string | null): Promise<ChatSetHomeResult> => {
    if (!(await api.client.hasProfileSnapshot(actorId))) throw new Error('PROFILE_SNAPSHOT_MISSING');
    return api.client.setHome(actorId, homeDeviceId, expected);
  }, [api]);
  const readHome = useCallback(async (botId: string): Promise<string | null> => {
    const actor = (await api.client.actors()).find(candidate => candidate.kind === 'bot' && candidate.externalId === botId);
    if (!actor) throw new Error('COMPANION_NOT_FOUND');
    return actor.homeDeviceId;
  }, [api]);
  const deleteCompanion = useCallback(async (actorId: string, options?: { keepLocalProject?: boolean }): Promise<void> => {
    await api.client.deleteCompanion(actorId, options?.keepLocalProject ? 'keep_project' : 'purge');
    generation.current += 1;
    await forgetCloudConversation(actorId).catch(() => undefined);
    const previous = peekCachedCloudHome(api.userId, api.realm);
    if (previous) {
      const nextActors = previous.actors.map(actor => actor.id === actorId ? { ...actor, homeDeviceId: null, retired: true as const } : actor);
      const nextCindyIds = (previous.cindyIds ?? []).filter(id => nextActors.some(actor => actor.retired !== true && actor.externalId === id));
      await cacheCloudHome(api.userId, api.realm, {
        ...previous,
        actors: nextActors,
        cindyIds: nextCindyIds,
      }, api.current);
    }
    void refresh();
  }, [api, refresh]);
  return { supported: cached?.supported === true, actors, retiredBotIds,
    cindyIds: cached?.cindyIds ?? NO_CINDY_IDS, deviceNames, error: failure?.owner === api.owner ? failure.error : null, refresh, setHome, readHome, deleteCompanion };
}
