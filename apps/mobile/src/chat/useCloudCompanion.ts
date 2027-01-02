import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import type { ChatActor, ChatSetHomeResult } from './chatServerClient';
import { useChatClient } from './useChatServer';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import { cacheCloudHome, patchCachedCloudHome, peekCachedCloudHome, readCachedCloudHome,
  subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { forgetCloudConversation } from './cloudConversationCache';

let lastVerifiedMove: { owner: string } | undefined;
const NO_ACTORS: ChatActor[] = [];
const NO_CINDY_IDS: string[] = [];
const NO_NAMES: ReadonlyMap<string, string> = new Map();
const NO_RETIRED: ReadonlySet<string> = new Set();

export function useCloudCompanionHome(enabled: boolean, session?: { deviceId: string; botId: string }) {
  const deviceId = session?.deviceId;
  const botId = session?.botId;
  const api = useChatClient();
  const { readDeviceList } = useDeviceLinkActions();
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
    const previousMove = lastVerifiedMove;
    const current = () => run === generation.current && api.current()
      && (previousMove === lastVerifiedMove || lastVerifiedMove?.owner !== api.owner);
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
  }, [api, enabled, readDeviceList]);
  useFocusEffect(useCallback(() => {
    if (!enabled || !api.enabled) return;
    void refresh();
    let pending: ReturnType<typeof setTimeout> | undefined;
    let projection = 0;
    const cancel = () => { projection += 1; clearTimeout(pending); pending = undefined; };
    const recheckHome = async (expected: number, watchedBotId: string) => {
      const run = generation.current;
      const current = () => api.current() && AppState.currentState === 'active'
        && projection === expected && generation.current === run;
      const before = getSnapshot();
      const actor = before?.supported ? before.actors.find(row =>
        row.kind === 'bot' && row.externalId === watchedBotId && !row.retired) : null;
      if (!actor?.homeDeviceId || !current()) return;
      const rows = await api.client.actors().catch(() => NO_ACTORS);
      if (!current()) return;
      const sameActor = (row: ChatActor) => row.kind === 'bot' && row.id === actor.id
        && row.externalId === watchedBotId && !row.retired;
      const moved = rows.find(sameActor);
      const home = getSnapshot();
      if (!moved?.homeDeviceId || moved.homeDeviceId === actor.homeDeviceId || !home?.supported) return;
      const original = home.actors.find(sameActor);
      if (original?.homeDeviceId !== actor.homeDeviceId) return;
      const actors = home.actors.map(row => row === original ? { ...row, homeDeviceId: moved.homeDeviceId } : row);
      lastVerifiedMove = { owner: api.owner };
      await cacheCloudHome(api.userId, api.realm, { ...home, actors }, () => current() && getSnapshot() === home);
    };
    const unsubscribe = api.subscribeActorsChanged(() => { cancel(); void refresh(); });
    const offProjection = deviceId && botId ? remoteSessionStore.registerReseedHandler(deviceId, reason => {
      if (reason !== 'projection' || pending !== undefined || AppState.currentState !== 'active') return;
      const expected = ++projection;
      pending = setTimeout(() => { pending = undefined; void recheckHome(expected, botId); }, 300);
    }) : undefined;
    const foreground = AppState.addEventListener('change', value => {
      cancel();
      if (value === 'active') void refresh();
    });
    return () => { generation.current += 1; cancel(); offProjection?.(); unsubscribe(); foreground.remove(); };
  }, [api, enabled, refresh, deviceId, botId, getSnapshot]));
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
