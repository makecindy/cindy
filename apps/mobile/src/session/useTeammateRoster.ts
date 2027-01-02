import { REMOTE_DISPLAY_REUSE_MS, REMOTE_MANIFEST_REUSE_MS } from '@/device-link/remoteResourceAvailability';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { useDeviceLinkAvailabilityState } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { toDeviceListItems } from '@/device-link/devices';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { cacheRemoteResourceHome, readRemoteResourceSnapshot } from '@/device-link/remoteResourceCache';
import { REMOTE_RESOURCE_STARTUP_TIMEOUT_MS, readRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { discoverRemoteHomeCollections, isRemoteResourcesUnsupported, remoteResourceDiscoveryTargets,
  type RemoteHomeCollection, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { formatRemoteError, isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { hasBotGroupCollection } from './botGroupRemote';
import { useRecoveryPendingDeadlines } from './useRecoveryPendingDeadlines';
import { useRemoteResourceList } from './useRemoteResourceList';
import { createRemoteReadRecovery } from '@/device-link/remoteReadRecovery';
import { retryRemoteSyncRead, type RemoteSyncRun, useRemoteSyncCoordinator } from '@/device-link/remoteSyncTask';
import { startBoundedStartupRead } from './mobileHomeStartup';

const NO_TARGETS: RemoteResourceHostTarget[] = [];
type DiscoveryDirectoryPhase = 'loading' | 'ready' | 'provisional' | 'recovering' | 'failed';
type DiscoveryHostPhase = 'loading' | 'settled' | 'recovering' | 'failed';
const EMPTY_HOST_STATUS: Readonly<Record<string, DiscoveryHostPhase>> = {};
const EMPTY_RECOVERY_IDS: readonly string[] = [];
const PROVISIONAL_DIRECTORY_RETRY = { retryable: true } as const;
const DIRECTORY_RECOVERY_KEY = 'directory';
const hostRecoveryKey = (deviceId: string) => `host:${deviceId}`;
export const TEAMMATE_COLLECTION_ID = 'teammates';

export function useTeammateRoster(enabled = true) {
  const { user, accountGeneration } = useAuth();
  const { t, i18n } = useTranslation();
  const { readDeviceList, invoke, openLink, getDevicePresenceEpoch } = useDeviceLinkActions();
  const { connectionEpoch, status, availabilityVersion: discoveryPresenceVersion } = useDeviceLinkAvailabilityState();
  const revoked = useRevokedDevices();
  const binding = `${user?.id ?? ''}:${accountGeneration}`;
  const baseDiscoveryKey = JSON.stringify([binding, connectionEpoch, status, i18n.language, [...revoked]]);
  const discoveryKey = JSON.stringify([baseDiscoveryKey, discoveryPresenceVersion]);
  const validatedDiscovery = useRef<string | null>(null);
  const validatedAt = useRef(0);
  const validatedHosts = useRef<{ key: string; at: Map<string, { at: number; epoch: number }> }>({ key: '', at: new Map() });
  const nonRetryableHosts = useRef<{ key: string; epochs: Map<string, number> }>({ key: '', epochs: new Map() });
  const foregroundWindowRef = useRef({
    backgrounded: getEffectiveAppState() !== 'active', generation: 0,
  });
  const [foregroundWindow, setForegroundWindow] = useState(() => foregroundWindowRef.current);
  useEffect(() => {
    const app = subscribeAppForegroundState((next) => {
      if (next !== 'active') {
        validatedDiscovery.current = null;
        if (next === 'background') {
          validatedHosts.current = { key: '', at: new Map() };
          nonRetryableHosts.current = { key: '', epochs: new Map() };
        }
        if (!foregroundWindowRef.current.backgrounded) {
          const updated = { backgrounded: true, generation: foregroundWindowRef.current.generation + 1 };
          foregroundWindowRef.current = updated;
          setForegroundWindow(updated);
        }
      } else {
        if (foregroundWindowRef.current.backgrounded) {
          const updated = { backgrounded: false, generation: foregroundWindowRef.current.generation };
          foregroundWindowRef.current = updated;
          setForegroundWindow(updated);
        }
      }
    });
    return () => app.remove();
  }, []);
  const ownerRef = useRef(binding); ownerRef.current = binding;
  const generation = useRef(0);
  const active = useRef(false);
  const focusController = useRef(new AbortController());
  const recovery = useRef<ReturnType<typeof createRemoteReadRecovery> | null>(null);
  const lastCollections = useRef<{ binding: string; home: RemoteHomeCollection[] }>({ binding: '', home: [] });
  const failedHosts = useRef(new Set<string>());
  const lastCreateTargets = useRef<{ binding: string; targets: RemoteResourceHostTarget[] }>({ binding: '', targets: NO_TARGETS });
  const lastGroupTargets = useRef<{ binding: string; targets: RemoteResourceHostTarget[] }>({ binding: '', targets: NO_TARGETS });
  const [discovery, setDiscovery] = useState<{
    binding: string; ready: boolean; loading: boolean; settled: boolean;
    windowKey: string | null;
    directoryPhase: DiscoveryDirectoryPhase;
    hostStatus: Readonly<Record<string, DiscoveryHostPhase>>;
    targets: RemoteResourceHostTarget[]; createTargets: RemoteResourceHostTarget[];
    groupTargets: RemoteResourceHostTarget[]; error: string | null;
  }>({
    binding: '', ready: false, loading: true, settled: false,
    windowKey: null, directoryPhase: 'loading', hostStatus: EMPTY_HOST_STATUS,
    targets: NO_TARGETS, createTargets: NO_TARGETS, groupTargets: NO_TARGETS, error: null,
  });
  const discover = useCallback(async (run: RemoteSyncRun) => {
    validatedDiscovery.current = null;
    const expected = ++generation.current;
    const expectedForeground = foregroundWindowRef.current.generation;
    const runWindowKey = JSON.stringify([binding, connectionEpoch, expectedForeground]);
    const signal = focusController.current.signal;
    const current = () => !run.isStale() && !signal.aborted && active.current && getEffectiveAppState() === 'active'
      && ownerRef.current === binding && generation.current === expected;
    const isRetryRun = run.reasons.every(reason => reason === 'retry');
    const retryHosts = new Set(failedHosts.current);
    setDiscovery((old) => (old.loading ? old : { ...old, loading: true }));
    const { value: snapshot } = await startBoundedStartupRead(readRemoteResourceSnapshot(user?.id ?? ''), { home: [], items: {}, read: {} }).initial;
    if (!current()) return;
    let collections: RemoteHomeCollection[] = lastCollections.current.binding === binding ? lastCollections.current.home : snapshot.home;
    if (lastCollections.current.binding !== binding) {
      const cachedItems = snapshot.items[TEAMMATE_COLLECTION_ID]?.length ? snapshot.items[TEAMMATE_COLLECTION_ID]
        : readRemoteCollectionCache(binding, TEAMMATE_COLLECTION_ID);
      const previous = collections.find(collection => collection.id === TEAMMATE_COLLECTION_ID && collection.resourceKind === 'bot');
      const hosts = new Map([...(previous?.targets ?? []), ...cachedItems.map(row => row.host)]
        .map(host => [host.deviceId, host]));
      if (hosts.size) collections = previous
        ? collections.map(collection => collection === previous ? { ...collection, targets: [...hosts.values()] } : collection)
        : [...collections, { id: TEAMMATE_COLLECTION_ID, resourceKind: 'bot', placement: 'home-scope', title: '', targets: [...hosts.values()] }];
    }
    const publish = (home: RemoteHomeCollection[], capabilities?: {
      createTargets: RemoteResourceHostTarget[]; groupTargets: RemoteResourceHostTarget[];
    }, answeredDeviceId?: string) => {
      if (!current()) return;
      const targets = home.find(collection => collection.id === TEAMMATE_COLLECTION_ID && collection.resourceKind === 'bot')?.targets ?? NO_TARGETS;
      lastCollections.current = { binding, home };
      if (capabilities) {
        lastCreateTargets.current = { binding, targets: capabilities.createTargets };
        lastGroupTargets.current = { binding, targets: capabilities.groupTargets };
      }
      const filtered = targets.filter(host => !revoked.has(host.deviceId));
      setDiscovery(old => {
        const sameBinding = old.binding === binding;
        const nextHostStatus = !sameBinding
          ? EMPTY_HOST_STATUS
          : answeredDeviceId && old.windowKey === runWindowKey && old.hostStatus[answeredDeviceId] !== 'settled'
            ? { ...old.hostStatus, [answeredDeviceId]: 'settled' as const }
            : old.hostStatus;
        return {
          ...old, binding, ready: true, loading: true,
          settled: sameBinding && old.settled,
          windowKey: sameBinding ? old.windowKey : null,
          directoryPhase: sameBinding ? old.directoryPhase : 'loading',
          hostStatus: nextHostStatus,
          createTargets: capabilities?.createTargets ?? (sameBinding ? old.createTargets : NO_TARGETS),
          groupTargets: capabilities && (!sameBinding || JSON.stringify(old.groupTargets) !== JSON.stringify(capabilities.groupTargets))
            ? capabilities.groupTargets : sameBinding ? old.groupTargets : NO_TARGETS,
          targets: sameBinding && JSON.stringify(old.targets) === JSON.stringify(filtered) ? old.targets : filtered,
        };
      });
    };
    publish(collections);
    if (status === 'stopped' || status === 'connecting') return;
    const failures: unknown[] = [];
    let error: string | null = null;
    let createTargets = NO_TARGETS;
    const isVisibleRefresh = run.reasons.includes('visible');
    if (isVisibleRefresh || validatedHosts.current.key !== baseDiscoveryKey) {
      validatedHosts.current = { key: baseDiscoveryKey, at: new Map() };
    }
    if (isVisibleRefresh || nonRetryableHosts.current.key !== baseDiscoveryKey) {
      nonRetryableHosts.current = { key: baseDiscoveryKey, epochs: new Map() };
    }
    const hostEpoch = (deviceId: string) => getDevicePresenceEpoch?.(deviceId) ?? discoveryPresenceVersion;
    const nowAtStart = Date.now();
    if (!isRetryRun) failedHosts.current.clear();
    const previousGroupTargets = lastGroupTargets.current.binding === binding ? lastGroupTargets.current.targets : NO_TARGETS;
    let groupTargets = previousGroupTargets;
    let directoryReadSucceeded = false;
    let directoryProvisional = false;
    let directoryRecovering = false;
    try {
      if (status !== 'online') throw new Error(t('devices.resources.hostOffline'));
      const response = await retryRemoteSyncRead({ signal, isStale: () => !current() }, readDeviceList);
      if (!current()) return;
      directoryReadSucceeded = true;
      directoryProvisional = response.stale === true || response.partial === true;
      failedHosts.current.clear();
      const devices = toDeviceListItems(response.devices, Date.now(), revoked).map((row) => ({
        deviceId: row.device.deviceId, name: row.device.name, canOpen: row.canOpen, state: row.state,
      }));
      const targets = remoteResourceDiscoveryTargets(devices, collections);
      const activeTargetIds = new Set(targets.map((target) => target.deviceId));
      for (const deviceId of [...validatedHosts.current.at.keys()]) {
        if (!activeTargetIds.has(deviceId)) validatedHosts.current.at.delete(deviceId);
      }
      if (!directoryProvisional) {
        for (const deviceId of [...nonRetryableHosts.current.epochs.keys()]) {
          if (!activeTargetIds.has(deviceId)) nonRetryableHosts.current.epochs.delete(deviceId);
        }
      }
      collections = collections.map((collection) => ({ ...collection,
        targets: collection.targets.filter((host) => targets.some((target) => target.deviceId === host.deviceId)),
      }));
      publish(collections);
      const reuseValidatedTarget = (deviceId: string) => {
        const entry = validatedHosts.current.at.get(deviceId);
        if (isVisibleRefresh || entry === undefined) return false;
        if (isRetryRun) return !retryHosts.has(deviceId) && entry.epoch === hostEpoch(deviceId);
        return entry.epoch === hostEpoch(deviceId) && nowAtStart - entry.at < REMOTE_MANIFEST_REUSE_MS;
      };
      const skipTargetProbe = (deviceId: string) => {
        if (reuseValidatedTarget(deviceId)) return true;
        if (isVisibleRefresh || !isRetryRun || retryHosts.has(deviceId)) return false;
        return nonRetryableHosts.current.epochs.get(deviceId) === hostEpoch(deviceId);
      };
      const previousCreateIds = new Set((lastCreateTargets.current.binding === binding ? lastCreateTargets.current.targets : NO_TARGETS)
        .map(host => host.deviceId));
      const creating = new Set([...previousCreateIds].filter(reuseValidatedTarget));
      const selected = targets.map(target => skipTargetProbe(target.deviceId)
        ? { ...target, offline: true } : target);
      const nextDirectoryPhase: DiscoveryDirectoryPhase = directoryProvisional ? 'provisional' : 'ready';
      setDiscovery((old) => {
        const prevHostStatus = old.binding === binding && old.windowKey === runWindowKey
          ? old.hostStatus
          : EMPTY_HOST_STATUS;
        const nextHostStatus: Record<string, DiscoveryHostPhase> = {};
        for (const target of selected) {
          if (target.offline) {
            nextHostStatus[target.deviceId] = nonRetryableHosts.current.epochs.get(target.deviceId) === hostEpoch(target.deviceId)
              ? 'failed'
              : 'settled';
          } else if (prevHostStatus[target.deviceId] === 'recovering') {
            nextHostStatus[target.deviceId] = 'recovering';
          } else if (
            prevHostStatus[target.deviceId] === 'failed'
            && !isVisibleRefresh
            && nonRetryableHosts.current.epochs.get(target.deviceId) === hostEpoch(target.deviceId)
          ) {
            nextHostStatus[target.deviceId] = 'failed';
          } else {
            nextHostStatus[target.deviceId] = 'loading';
          }
        }
        return {
          ...old,
          binding,
          ready: true,
          windowKey: runWindowKey,
          directoryPhase: nextDirectoryPhase,
          hostStatus: nextHostStatus,
        };
      });
      const answered = new Set<string>();
      const advertisingGroups = new Set(previousGroupTargets.map(host => host.deviceId));
      collections = await discoverRemoteHomeCollections(async <T,>(deviceId: string, channel: string, args?: unknown[]) => {
        let response: T;
        try {
          response = await retryRemoteSyncRead({ signal, isStale: () => !current() }, async () => {
            await openLink(deviceId);
            return invoke<T>(deviceId, channel, args);
          });
        } catch (cause) {
          if (current() && !isRemoteResourcesUnsupported(cause)) {
            mobileDebugLog('warn', 'recovery', 'companion-roster-refresh', { source: 'computer-manifest' });
            validatedHosts.current.at.delete(deviceId);
            failures.push(cause);
            const recoverable = isAutoRecoveringRemoteError(cause);
            if (recoverable) {
              nonRetryableHosts.current.epochs.delete(deviceId);
              failedHosts.current.add(deviceId);
            } else if (nonRetryableHosts.current.key === baseDiscoveryKey) {
              nonRetryableHosts.current.epochs.set(deviceId, hostEpoch(deviceId));
            }
            const nextPhase: DiscoveryHostPhase = recoverable ? 'recovering' : 'failed';
            setDiscovery((old) => {
              if (old.windowKey !== runWindowKey || old.hostStatus[deviceId] === nextPhase) return old;
              return {
                ...old,
                hostStatus: { ...old.hostStatus, [deviceId]: nextPhase },
              };
            });
          }
          throw cause;
        }
        if (!current()) throw new Error('Remote discovery superseded');
        return response;
      }, selected, i18n.language, collections, (home, reply) => {
        if (!current()) return;
        collections = home;
        if (!reply) { publish(home); return; }
        const { target: { deviceId }, manifest } = reply;
        answered.add(deviceId);
        if (hasBotGroupCollection(manifest)) advertisingGroups.add(deviceId);
        else advertisingGroups.delete(deviceId);
        if (manifest?.collections.some(collection => collection.id === TEAMMATE_COLLECTION_ID
          && collection.resourceKind === 'bot' && collection.actions?.some(action => action.id === 'open-create'))) {
          creating.add(deviceId);
        } else creating.delete(deviceId);
        groupTargets = targets.filter(host => advertisingGroups.has(host.deviceId));
        publish(home, {
          createTargets: targets.filter(host => creating.has(host.deviceId)
            || (!answered.has(host.deviceId) && previousCreateIds.has(host.deviceId))),
          groupTargets,
        }, deviceId);
        if (validatedHosts.current.key === baseDiscoveryKey) {
          validatedHosts.current.at.set(deviceId, { at: Date.now(), epoch: hostEpoch(deviceId) });
        }
        nonRetryableHosts.current.epochs.delete(deviceId);
      });
      if (!current()) return;
      createTargets = targets.filter(host => creating.has(host.deviceId));
      groupTargets = targets.filter(host => advertisingGroups.has(host.deviceId));
      void cacheRemoteResourceHome(user?.id ?? '', collections);
    } catch (cause) {
      mobileDebugLog('warn', 'recovery', 'companion-roster-refresh', { source: 'computer-directory' });
      if (!directoryReadSucceeded && isAutoRecoveringRemoteError(cause)) directoryRecovering = true;
      error = formatRemoteError(cause); failures.push(cause);
    }
    if (!current()) return;
    lastCollections.current = { binding, home: collections };
    if (!failures.length && !directoryProvisional) {
      if (nonRetryableHosts.current.epochs.size === 0) {
        validatedDiscovery.current = discoveryKey;
        validatedAt.current = Date.now();
      }
      recovery.current?.succeeded();
    } else {
      failures.forEach(cause => recovery.current?.failed(cause));
      if (directoryProvisional) recovery.current?.failed(PROVISIONAL_DIRECTORY_RETRY);
    }
    const targets = collections.find((collection) => collection.id === TEAMMATE_COLLECTION_ID && collection.resourceKind === 'bot')?.targets ?? NO_TARGETS;
    groupTargets = groupTargets.filter((host) => !revoked.has(host.deviceId));
    lastGroupTargets.current = { binding, targets: groupTargets };
    if (!error) lastCreateTargets.current = { binding, targets: createTargets };
    const filtered = targets.filter(host => !revoked.has(host.deviceId));
    const finalDirectoryPhase: DiscoveryDirectoryPhase = directoryReadSucceeded
      ? (directoryProvisional ? 'provisional' : 'ready')
      : (directoryRecovering ? 'recovering' : 'failed');
    setDiscovery(old => {
      let nextHostStatus: Readonly<Record<string, DiscoveryHostPhase>> = EMPTY_HOST_STATUS;
      if (directoryReadSucceeded) {
        const base = old.windowKey === runWindowKey ? old.hostStatus : EMPTY_HOST_STATUS;
        const resolved: Record<string, DiscoveryHostPhase> = {};
        for (const [id, phase] of Object.entries(base)) {
          resolved[id] = phase === 'loading' ? (failedHosts.current.has(id) ? 'recovering' : 'settled') : phase;
        }
        nextHostStatus = resolved;
      }
      return {
        binding, ready: true, loading: false, settled: true,
        windowKey: runWindowKey,
        directoryPhase: finalDirectoryPhase,
        hostStatus: nextHostStatus,
        createTargets,
        targets: old.binding === binding && JSON.stringify(old.targets) === JSON.stringify(filtered) ? old.targets : filtered,
        groupTargets: old.binding === binding && JSON.stringify(old.groupTargets) === JSON.stringify(groupTargets) ? old.groupTargets : groupTargets,
        error: error ?? (failures.length ? formatRemoteError(failures[0]) : null),
      };
    });
  }, [baseDiscoveryKey, binding, connectionEpoch, discoveryKey, discoveryPresenceVersion, getDevicePresenceEpoch, i18n.language, invoke, openLink, readDeviceList, revoked, status, t, user?.id]);
  const relayWaiting = status === 'stopped' || status === 'connecting';
  const relayWaitKey = relayWaiting && !foregroundWindow.backgrounded
    ? JSON.stringify([binding, connectionEpoch, foregroundWindow.generation]) : null;
  const [expiredRelayWait, setExpiredRelayWait] = useState<string | null>(null);
  useEffect(() => {
    if (!relayWaitKey) {
      setExpiredRelayWait(null);
      return;
    }
    const timer = setTimeout(() => setExpiredRelayWait(relayWaitKey), REMOTE_RESOURCE_STARTUP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [relayWaitKey]);
  const relayWaitExpired = relayWaitKey !== null && expiredRelayWait === relayWaitKey;
  const requestDiscover = useRemoteSyncCoordinator(discover, JSON.stringify([binding, connectionEpoch, discoveryPresenceVersion, status, enabled]));
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    const start = () => {
      active.current = getEffectiveAppState() === 'active';
      focusController.current = new AbortController();
      recovery.current = createRemoteReadRecovery(() => { void requestDiscover({ reason: 'retry' }); },
        () => active.current && status === 'online' && getEffectiveAppState() === 'active');
      if (active.current && (validatedDiscovery.current !== discoveryKey || Date.now() - validatedAt.current >= REMOTE_DISPLAY_REUSE_MS)) void requestDiscover({ reason: 'focus' });
    };
    const stop = () => { active.current = false; generation.current += 1;
      focusController.current.abort(); recovery.current?.dispose(); };
    start();
    const foreground = subscribeAppForegroundState((value) => { stop(); if (value === 'active') start(); });
    return () => { stop(); foreground.remove(); };
  }, [connectionEpoch, discover, discoveryKey, discoveryPresenceVersion, enabled, requestDiscover, status]));
  const ready = discovery.binding === binding && discovery.ready;
  const currentWindowKey = JSON.stringify([binding, connectionEpoch, foregroundWindow.generation]);
  const inCurrentWindow = ready && discovery.windowKey === currentWindowKey;
  const discoveryRecoveryScopeKey = inCurrentWindow
    && status === 'online'
    && !foregroundWindow.backgrounded
    && discovery.directoryPhase !== 'loading'
    ? currentWindowKey
    : null;
  const discoveryRecoveryIds = useMemo(() => {
    if (!inCurrentWindow) return EMPTY_RECOVERY_IDS;
    const ids: string[] = [];
    if (discovery.directoryPhase === 'recovering' || discovery.directoryPhase === 'provisional') {
      ids.push(DIRECTORY_RECOVERY_KEY);
    }
    for (const [deviceId, phase] of Object.entries(discovery.hostStatus)) {
      if (phase === 'recovering') ids.push(hostRecoveryKey(deviceId));
    }
    return ids;
  }, [discovery.directoryPhase, discovery.hostStatus, inCurrentWindow]);
  const isDiscoveryRecoveryExpired = useRecoveryPendingDeadlines(discoveryRecoveryScopeKey, discoveryRecoveryIds);
  const list = useRemoteResourceList(TEAMMATE_COLLECTION_ID, ready ? discovery.targets : NO_TARGETS, enabled && ready);
  const refresh = useCallback(async () => { await requestDiscover({ reason: 'visible' }); await list.refresh(); }, [requestDiscover, list.refresh]);
  const isHostPending = useCallback((host: RemoteResourceHostTarget) => {
    if (revoked.has(host.deviceId)) return false;
    if (ready && list.isOnline(host)) return false;
    if (list.connectionState(host) === false) return false;
    if (relayWaiting) return !relayWaitExpired;
    if (status !== 'online') return false;
    if (!inCurrentWindow || discovery.directoryPhase === 'loading') return true;
    const hostPhase = discovery.hostStatus[host.deviceId];
    if (hostPhase === 'loading') return true;
    if (hostPhase === 'recovering') {
      return !isDiscoveryRecoveryExpired(hostRecoveryKey(host.deviceId));
    }
    if (hostPhase === 'failed') return false;
    if (hostPhase === 'settled') {
      return discovery.targets.some(target => target.deviceId === host.deviceId)
        ? list.isHostPending(host)
        : false;
    }
    if (discovery.targets.some(target => target.deviceId === host.deviceId)) {
      return list.isHostPending(host);
    }
    if (discovery.directoryPhase === 'recovering' || discovery.directoryPhase === 'provisional') {
      return !isDiscoveryRecoveryExpired(DIRECTORY_RECOVERY_KEY);
    }
    return false;
  }, [
    discovery.directoryPhase, discovery.hostStatus, discovery.targets, inCurrentWindow,
    isDiscoveryRecoveryExpired, list, ready, relayWaitExpired, relayWaiting, revoked, status,
  ]);
  const items = list.items.filter(row => row.item.ref.kind === 'bot' && !revoked.has(row.host.deviceId)
    && (!ready || discovery.targets.some(host => host.deviceId === row.host.deviceId)));
  return { ...list, items,
    isOnline: (host: RemoteResourceHostTarget) => ready && !revoked.has(host.deviceId) && list.isOnline(host),
    isHostPending,
    targets: ready ? discovery.targets : NO_TARGETS,
    groupTargets: ready ? discovery.groupTargets : NO_TARGETS,
    createTargets: ready && status === 'online' ? discovery.createTargets.filter((host) => !revoked.has(host.deviceId) && list.isOnline(host)) : NO_TARGETS,
    authoritative: ready && !discovery.loading && !list.loading && !list.syncing && status === 'online' && !discovery.error
      && (!discovery.targets.length || (!list.error && discovery.targets.every(list.isOnline))),
    loading: !relayWaitExpired && (!ready || !discovery.settled || list.loading),
    refreshing: list.refreshing,
    error: relayWaitExpired ? t('devices.resources.hostOffline')
      : ready ? discovery.error ?? (discovery.targets.length ? list.error : null) : null, refresh };
}
