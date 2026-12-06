import { REMOTE_DISPLAY_REUSE_MS } from '@/device-link/remoteResourceAvailability';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useRevokedDevices, revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { botGroupViewTopic } from '@cindy/device-link';
import { BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import {
  cacheRemoteResourceItems, peekRemoteResourceSnapshot, readRemoteResourceSnapshot,
  remoteResourceCacheRevision, subscribeRemoteResourceCache,
} from '@/device-link/remoteResourceCache';
import { REMOTE_RESOURCE_STARTUP_TIMEOUT_MS, remoteResourceConnectionState, hasRemoteCollectionCache, isRemoteResourceHostOnline, readRemoteCollectionCache, writeRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { listRemoteCollection, mergeRemoteCollectionHostShards, normalizeRemoteCollectionItems,
  type HostedRemoteCollectionItem, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { formatRemoteError, isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { createRemoteReadRecovery } from '@/device-link/remoteReadRecovery';
import { retryRemoteSyncRead, type RemoteSyncRun, useRemoteSyncCoordinator } from '@/device-link/remoteSyncTask';
import { startBoundedStartupRead } from './mobileHomeStartup';
import { useStableValue } from '@/utils/useStableValue';

/** One roster reader for resource routes, home and the picker. Host shards reconcile independently. */
export function useRemoteResourceList(collectionId: string, rawTargets: readonly RemoteResourceHostTarget[], enabled = true) {
  const targets = useStableValue(
    rawTargets,
    (before, after) => before.length === after.length
      && before.every((item, index) => item.deviceId === after[index]?.deviceId
        && item.deviceName === after[index]?.deviceName),
  );
  const { user, accountGeneration } = useAuth();
  const revoked = useRevokedDevices();
  const { t, i18n } = useTranslation();
  const { connectionEpoch, status, presenceVersion, getPresenceAvailability, invoke, openLink,
    onRemoteResourceChanged, subscribe, unsubscribe, getSubscriptionIdentity } = useDeviceLink();
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const owner = `${user?.id ?? ''}:${accountGeneration}`;
  const binding = JSON.stringify([owner, collectionId]);
  const bindingRef = useRef(binding); bindingRef.current = binding;
  const freshHosts = useRef<{ binding: string; ids: Set<string> }>({ binding, ids: new Set() });
  if (freshHosts.current.binding !== binding) freshHosts.current = { binding, ids: new Set() };
  const localItems = () => hasRemoteCollectionCache(owner, collectionId)
    ? readRemoteCollectionCache(owner, collectionId) : peekRemoteResourceSnapshot(user?.id ?? '')?.items[collectionId] ?? [];
  const [hydrated, setHydrated] = useState('');
  const [state, setState] = useState<{
    binding: string; items: HostedRemoteCollectionItem[]; replies: Record<string, number>;
    settled: boolean; loading: boolean; refreshing: boolean; error: string | null;
    /** null means a relay-wide failure; otherwise errors belong to individual devices. */
    deviceErrors: Record<string, string> | null;
  }>(() => ({ binding, items: localItems(), replies: {}, settled: hasRemoteCollectionCache(owner, collectionId), loading: true, refreshing: false, error: null, deviceErrors: {} }));
  const deviceErrorsRef = useRef<Record<string, string> | null>({});
  const generation = useRef(0);
  const active = useRef(false);
  const focusController = useRef(new AbortController());
  const recovery = useRef<ReturnType<typeof createRemoteReadRecovery> | null>(null);
  const failedHosts = useRef(new Set<string>());
  const changedHosts = useRef(new Set<string>());
  const settledRef = useRef(false);
  settledRef.current = state.binding === binding && state.settled;
  const presenceKey = targets.map((target) => `${target.deviceId}:${getPresenceAvailability(target.deviceId)}`).join('|');
  const readKey = JSON.stringify([binding, connectionEpoch, status, presenceKey, targets, i18n.language]);
  const completedFullRead = useRef<string | null>(null);
  const validatedRead = useRef<string | null>(null);
  const subscriptionReader = useRef(getSubscriptionIdentity); subscriptionReader.current = getSubscriptionIdentity;
  const subscriptionStamp = () => {
    if (!targets.length) return 'empty';
    const stamps = targets.map(host => subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null);
    return stamps.some(stamp => stamp === null) ? null : JSON.stringify(stamps);
  };
  const validatedSubscription = useRef<string | null>(null);
  const validatedAt = useRef(0);
  const validatedHosts = useRef(new Map<string, { hostKey: string; at: number; changes: number; subscription: number | null }>());
  const changes = useRef(0);
  const validatedChanges = useRef(-1);
  const hostReadKey = useCallback(
    (host: RemoteResourceHostTarget) => JSON.stringify([
      binding, connectionEpoch, status, host.deviceId, host.deviceName, getPresenceAvailability(host.deviceId), i18n.language,
    ]),
    [binding, connectionEpoch, getPresenceAvailability, i18n.language, status],
  );
  const isHostValidated = useCallback((host: RemoteResourceHostTarget, now = Date.now()) => {
    const entry = validatedHosts.current.get(host.deviceId);
    if (!entry) return false;
    if (entry.hostKey !== hostReadKey(host)) return false;
    if (entry.changes !== changes.current) return false;
    if (now - entry.at >= REMOTE_DISPLAY_REUSE_MS) return false;
    const currentSub = subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null;
    return entry.subscription !== null && entry.subscription === currentSub;
  }, [hostReadKey]);
  void presenceVersion;
  useEffect(() => {
    generation.current += 1;
    deviceErrorsRef.current = {};
    changedHosts.current.clear();
    validatedHosts.current.clear();
    let cancelled = false;
    const cached = localItems();
    setState({ binding, items: cached, replies: {}, settled: hasRemoteCollectionCache(owner, collectionId), loading: true, refreshing: false, error: null, deviceErrors: {} });
    const cacheRead = startBoundedStartupRead(readRemoteResourceSnapshot(user?.id ?? ''), { home: [], items: {}, read: {} });
    // A slow local cache must not hold up live reads. A late cache never replaces a fresh roster.
    const restore = (snapshot: Awaited<ReturnType<typeof readRemoteResourceSnapshot>>) => {
      if (cancelled || bindingRef.current !== binding) return;
      setState(current => {
        // A fast computer must not suppress the saved rows of a slower one.
        // Conversely, a fresh empty shard is a deletion and must never be restored.
        const present = new Set(current.items.map(row => row.host.deviceId));
        const missing = (snapshot.items[collectionId] ?? []).filter(row => !revokedDevicesStore.has(row.host.deviceId) && !present.has(row.host.deviceId)
          && !freshHosts.current.ids.has(row.host.deviceId));
        return missing.length ? { ...current, items: [...current.items, ...missing] } : current;
      });
    };
    void cacheRead.initial.then(({ value: snapshot, timedOut }) => {
      if (cancelled || bindingRef.current !== binding) return;
      restore(snapshot);
      setHydrated(binding);
      if (timedOut) void cacheRead.completion.then(result => { if (result.ok) restore(result.value); });
    });
    return () => { cancelled = true; generation.current += 1; };
  }, [binding, collectionId, owner, user?.id]);

  useEffect(() => {
    if (!enabled || hydrated !== binding || state.settled || (status !== 'stopped' && status !== 'connecting')) return;
    const timer = setTimeout(() => {
      deviceErrorsRef.current = null;
      setState((old) => old.binding === binding && !old.settled ? {
        ...old, settled: true, loading: false, refreshing: false, error: t('devices.resources.hostOffline'), deviceErrors: null,
      } : old);
    }, REMOTE_RESOURCE_STARTUP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [binding, enabled, hydrated, state.settled, status, t]);

  const read = useCallback(async (run: RemoteSyncRun) => {
    if (!enabled || !active.current || hydrated !== binding || !collectionId) return;
    // The relay starts as stopped/connecting during a cold launch.  Do not
    // turn that transport startup window into a resource failure; the status
    // dependency will schedule the same read once the relay is online.
    if ((status === 'stopped' || status === 'connecting') && !settledRef.current) return;
    const expected = ++generation.current;
    const changeAtStart = changes.current;
    const subscriptionAtStart = subscriptionStamp();
    validatedRead.current = null;
    const signal = focusController.current.signal;
    const current = () => !run.isStale() && !signal.aborted && generation.current === expected
      && bindingRef.current === binding && active.current && AppState.currentState === 'active';
    const retryOnly = run.reasons.every(reason => reason === 'retry');
    const focusOnly = run.reasons.every(reason => reason === 'focus' || reason === 'retry') && settledRef.current;
    const readChangedHosts = run.reasons.includes('changed-host')
      && run.reasons.every(reason => reason === 'changed-host' || reason === 'retry')
      && settledRef.current
      && completedFullRead.current === readKey;
    const nowAtStart = Date.now();
    const pendingChangedIds = readChangedHosts ? new Set(changedHosts.current) : null;
    if (pendingChangedIds) {
      for (const id of pendingChangedIds) changedHosts.current.delete(id);
    } else if (!retryOnly && !focusOnly) {
      changedHosts.current.clear();
    }
    const retryRequested = run.reasons.includes('retry');
    const focusSelected = focusOnly
      ? targets.filter(host => !isHostValidated(host, nowAtStart)
        || (retryRequested && failedHosts.current.has(host.deviceId)))
      : null;
    const partialRead = retryOnly || readChangedHosts || (focusOnly && focusSelected !== null && focusSelected.length < targets.length);
    const selected = retryOnly
      ? targets.filter(host => failedHosts.current.has(host.deviceId))
      : readChangedHosts
        ? targets.filter(host => pendingChangedIds?.has(host.deviceId)
          || (retryRequested && failedHosts.current.has(host.deviceId)))
        : focusSelected ?? targets;
    const selectedIds = new Set(selected.map(host => host.deviceId));
    const targetIds = new Set(targets.map(host => host.deviceId));
    if (run.reasons.includes('visible')) validatedHosts.current.clear();
    const untouchedErrors = (errors: Record<string, string> | null) => partialRead && errors
      ? Object.fromEntries(Object.entries(errors).filter(([id]) => targetIds.has(id) && !selectedIds.has(id))) : {};
    const preservedErrors = untouchedErrors(deviceErrorsRef.current);
    deviceErrorsRef.current = preservedErrors;
    if (!partialRead) failedHosts.current.clear();
    else for (const id of selectedIds) failedHosts.current.delete(id);
    if (focusOnly && selected.length === 0) {
      setState((old) => ({
        ...old,
        binding,
        items: mergeRemoteCollectionHostShards(old.items, [], new Set(), targets),
        replies: Object.fromEntries(Object.entries(old.replies).filter(([id]) => targetIds.has(id))),
        settled: true,
        loading: false,
        refreshing: false,
        error: Object.values(preservedErrors).slice(0, 2).join('\n') || (targets.length ? null : t('devices.resources.noHosts')),
        deviceErrors: targets.length ? preservedErrors : null,
      }));
      return;
    }
    setState((old) => {
      const deviceErrors = preservedErrors;
      return { ...old, loading: true, refreshing: run.reasons.includes('visible'),
        error: Object.values(deviceErrors).slice(0, 2).join('\n') || null, deviceErrors };
    });
    const failures: Array<{ deviceId: string; error: unknown }> = [];
    const completedIds = new Set<string>();
    let offset = 0;
    // Two workers, committing each host as it answers. A slow peer does not
    // hold successful shards or the next free worker behind a batch barrier.
    const worker = async () => {
      while (offset < selected.length && current()) {
        const host = selected[offset++];
        const hostSubAtStart = subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null;
        try {
          if (status !== 'online') throw new Error(t('devices.resources.hostOffline'));
          // An explicitly offline peer is an expected cached shard, not a failed
          // refresh of the whole roster. Presence changes already schedule a read.
          if (getPresenceAvailability(host.deviceId) === false) {
            completedIds.add(host.deviceId);
            validatedHosts.current.set(host.deviceId, {
              hostKey: hostReadKey(host),
              at: Date.now(),
              changes: changeAtStart,
              subscription: hostSubAtStart === (subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null) ? hostSubAtStart : null,
            });
            continue;
          }
          const response = await retryRemoteSyncRead({ signal, isStale: () => !current() }, async () => {
            await openLink(host.deviceId);
            return listRemoteCollection(invoke, host, collectionId, i18n.language);
          });
          if (!current()) return;
          if (!response || !Array.isArray(response.items)) throw new Error(t('devices.resources.loadFailed'));
          const next = normalizeRemoteCollectionItems(response, collectionId).map(item => ({ host, item,
            key: JSON.stringify([host.deviceId, item.ref.collectionId, item.ref.kind, item.ref.id]) }));
          freshHosts.current.ids.add(host.deviceId);
          completedIds.add(host.deviceId);
          const hostSubAfter = subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null;
          validatedHosts.current.set(host.deviceId, {
            hostKey: hostReadKey(host),
            at: Date.now(),
            changes: changeAtStart,
            subscription: hostSubAtStart !== null && hostSubAtStart === hostSubAfter ? hostSubAtStart : null,
          });
          setState(old => ({ ...old,
            items: mergeRemoteCollectionHostShards(old.items, next, new Set([host.deviceId]), targets),
            replies: { ...old.replies, [host.deviceId]: connectionEpoch },
          }));
        } catch (error) {
          if (!current()) return;
          mobileDebugLog('warn', 'recovery', 'companion-roster-refresh', { source: 'computer-list', collectionId });
          validatedHosts.current.delete(host.deviceId);
          failures.push({ deviceId: host.deviceId, error });
          if (isAutoRecoveringRemoteError(error)) failedHosts.current.add(host.deviceId);
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (!current()) {
      if (pendingChangedIds) {
        for (const id of pendingChangedIds) {
          if (!completedIds.has(id)) changedHosts.current.add(id);
        }
      }
      return;
    }
    if (!partialRead || focusOnly) completedFullRead.current = readKey;
    const deviceErrors = { ...preservedErrors,
      ...Object.fromEntries(failures.map(({ deviceId, error }) => [deviceId, formatRemoteError(error)])) };
    deviceErrorsRef.current = targets.length ? deviceErrors : null;
    setState((old) => {
      return { ...old, binding,
        items: mergeRemoteCollectionHostShards(old.items, [], new Set(), targets),
        replies: Object.fromEntries(Object.entries(old.replies).filter(([id]) => targetIds.has(id))),
        settled: true, loading: false, refreshing: false,
        error: Object.values(deviceErrors).slice(0, 2).join('\n') || (targets.length ? null : t('devices.resources.noHosts')),
        deviceErrors: targets.length ? deviceErrors : null,
      };
    });
    if (!failures.length) {
      if (!Object.keys(deviceErrors).length) {
        validatedRead.current = readKey; validatedChanges.current = changeAtStart; validatedAt.current = Date.now(); validatedSubscription.current = subscriptionAtStart === subscriptionStamp() ? subscriptionAtStart : null;
      }
      if (!failedHosts.current.size) recovery.current?.succeeded();
    }
    else failures.forEach(({ error }) => recovery.current?.failed(error));
  }, [binding, collectionId, connectionEpoch, enabled, getPresenceAvailability, hostReadKey, hydrated, i18n.language, invoke, isHostValidated, openLink, presenceKey, readKey, status, t, targets]);

  // Phase pushes can arrive faster than a roster RPC. Keep one active read and
  // one latest follow-up, using the same coordinator as other remote snapshots.
  const requestRefresh = useRemoteSyncCoordinator(
    read, JSON.stringify([binding, connectionEpoch, status, presenceKey, targets, enabled, hydrated]),
  );
  const refresh = useCallback((visible = true) => requestRefresh({ reason: visible ? 'visible' : 'changed' }), [read, requestRefresh]);

  // Keep invalidation listening while hidden, but do no network work until visible.
  useEffect(() => {
    const off = onRemoteResourceChanged((deviceId, payload) => {
      if (payload.collectionId !== collectionId || !targets.some(host => host.deviceId === deviceId)) return;
      validatedHosts.current.delete(deviceId);
      changedHosts.current.add(deviceId);
      if (active.current && AppState.currentState === 'active') {
        void requestRefresh({ reason: 'changed-host' });
      } else {
        changes.current++;
      }
    });
    const app = AppState.addEventListener('change', next => { if (next !== 'active') changes.current++; });
    return () => { off(); app.remove(); };
  }, [collectionId, onRemoteResourceChanged, requestRefresh, targets]);

  // Persist after commit, never from a React state updater (which may be replayed).
  // remoteResourceCache coalesces concurrent shard updates onto a single disk write.
  useEffect(() => {
    if (state.binding !== binding || (!state.settled && Object.keys(state.replies).length === 0) || hydrated !== binding) return;
    writeRemoteCollectionCache(owner, collectionId, state.items);
    void cacheRemoteResourceItems(user?.id ?? '', collectionId, state.items);
  }, [binding, collectionId, hydrated, owner, state.items, state.replies, state.settled, state.binding, user?.id]);
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    const start = () => {
      active.current = AppState.currentState === 'active';
      focusController.current = new AbortController();
      recovery.current = createRemoteReadRecovery(() => { void requestRefresh({ reason: 'retry' }); },
        () => active.current && status === 'online' && AppState.currentState === 'active');
      if (active.current && (
        validatedRead.current !== readKey
        || validatedChanges.current !== changes.current
        || validatedSubscription.current === null
        || validatedSubscription.current !== subscriptionStamp()
        || Date.now() - validatedAt.current >= REMOTE_DISPLAY_REUSE_MS
      )) void requestRefresh({ reason: 'focus' });
    };
    const stop = () => { active.current = false; generation.current += 1;
      focusController.current.abort(); recovery.current?.dispose(); };
    start();
    const foreground = AppState.addEventListener('change', (value) => { stop(); if (value === 'active') start(); });
    return () => { stop(); foreground.remove(); };
  }, [collectionId, enabled, read, readKey, requestRefresh, status]));
  // Keep `sessions` topic interest stable across cache hydration and read-key updates.
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    const cleanups = targets.map((target) => startFocusedTopicSubscription({
      deviceId: target.deviceId, owner: `remote-collection:${collectionId}:${target.deviceId}`,
      subscribe, topic: 'sessions', unsubscribe,
    }));
    return () => { cleanups.forEach((cleanup) => cleanup()); };
  }, [collectionId, enabled, subscribe, targets, unsubscribe]));
  // A roster refresh or disk hydration does not change which page the user is viewing.
  useFocusEffect(useCallback(() => {
    if (!enabled || status !== 'online' || collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) return;
    let releaseViews: Array<() => void> = [];
    const sync = () => {
      if (AppState.currentState === 'active') {
        if (!releaseViews.length) releaseViews = targets.map(target => startFocusedTopicSubscription({
          deviceId: target.deviceId, owner: 'bot-groups-list-view', topic: botGroupViewTopic(),
          subscribe, unsubscribe,
        }));
      } else stop();
    };
    const stop = () => { releaseViews.forEach(release => release()); releaseViews = []; };
    sync();
    const foreground = AppState.addEventListener('change', sync);
    return () => { foreground.remove(); stop(); };
  }, [collectionId, enabled, status, subscribe, targets, unsubscribe]));
  const ownState = state.binding === binding;
  const visibleItems = useMemo(() => revoked.size ? state.items.filter(row => !revoked.has(row.host.deviceId)) : state.items, [state.items, revoked]);
  const isOnline = useCallback((host: RemoteResourceHostTarget) => ownState && isRemoteResourceHostOnline(
    status, getPresenceAvailability(host.deviceId), state.replies[host.deviceId], connectionEpoch,
  ), [connectionEpoch, getPresenceAvailability, ownState, presenceKey, state.replies, status]);
  return {
    items: ownState ? visibleItems : [],
    // A disk snapshot is still unverified on a cold mount. Keep the first
    // screen in its loading state until a live collection read settles; after
    // that, background refreshes continue to leave the current rows visible.
    loading: !ownState || (!state.settled && (state.loading || hydrated !== binding)),
    syncing: !ownState || state.loading || hydrated !== binding,
    refreshing: ownState && state.refreshing,
    error: ownState ? state.error : null,
    errorForDevice: (deviceId: string) => {
      if (!ownState || !state.error) return null;
      return state.deviceErrors === null ? state.error : state.deviceErrors[deviceId] ?? null;
    },
    isOnline, refresh,
    connectionState: (host: RemoteResourceHostTarget) => ownState ? remoteResourceConnectionState(status, getPresenceAvailability(host.deviceId)) : null,
  };
}
