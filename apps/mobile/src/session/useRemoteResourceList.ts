import { REMOTE_DISPLAY_REUSE_MS, peekRemoteCollectionReplies } from '@/device-link/remoteResourceAvailability';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useFocusEffect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { useAuth } from '@/auth/AuthContext';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { useDeviceLinkTargetsAvailability } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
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
import { useRecoveryPendingDeadlines } from './useRecoveryPendingDeadlines';
import { useStableValue } from '@/utils/useStableValue';

const FOCUSED_TOPIC_RELEASE_GRACE_MS = 10_000;
type ListHostPhase = 'recovering' | 'failed';
const EMPTY_HOST_STATUS: Readonly<Record<string, ListHostPhase>> = {};
const EMPTY_RECOVERY_IDS: readonly string[] = [];

function summarizeDeviceErrors(errors: Record<string, string> | null): string | null {
  if (!errors) return null;
  return Object.values(errors).slice(0, 2).join('\n') || null;
}

function omitDeviceError(errors: Record<string, string> | null, deviceId: string): Record<string, string> {
  if (!errors || !(deviceId in errors)) return errors ?? {};
  const { [deviceId]: _removed, ...rest } = errors;
  return rest;
}

function omitHostStatus(
  current: Readonly<Record<string, ListHostPhase>>,
  deviceId: string,
): Readonly<Record<string, ListHostPhase>> {
  if (!(deviceId in current)) return current;
  const { [deviceId]: _removed, ...rest } = current;
  return rest;
}

function pruneHostStatus(
  current: Readonly<Record<string, ListHostPhase>>,
  allowed: ReadonlySet<string>,
): Readonly<Record<string, ListHostPhase>> {
  const next: Record<string, ListHostPhase> = {};
  for (const [id, phase] of Object.entries(current)) {
    if (allowed.has(id)) next[id] = phase;
  }
  return next;
}

interface HeldTopicSubscriptions {
  scopeKey: string;
  releases: Array<() => void>;
  graceTimer: ReturnType<typeof setTimeout> | null;
  graceAppListener: { remove(): void } | null;
}

function releaseHeldTopics(held: HeldTopicSubscriptions): void {
  if (held.graceTimer !== null) {
    clearTimeout(held.graceTimer);
    held.graceTimer = null;
  }
  if (held.graceAppListener) {
    held.graceAppListener.remove();
    held.graceAppListener = null;
  }
  const releases = held.releases;
  held.releases = [];
  held.scopeKey = '';
  for (const release of releases) release();
}

function scheduleHeldTopicsRelease(held: HeldTopicSubscriptions): void {
  if (held.releases.length === 0) return;
  if (getEffectiveAppState() !== 'active') {
    releaseHeldTopics(held);
    return;
  }
  if (held.graceTimer !== null) return;
  held.graceAppListener = subscribeAppForegroundState((nextState) => {
    if (nextState !== 'active') releaseHeldTopics(held);
  });
  held.graceTimer = setTimeout(() => {
    releaseHeldTopics(held);
  }, FOCUSED_TOPIC_RELEASE_GRACE_MS);
}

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
  const { getPresenceAvailability, invoke, openLink,
    onRemoteResourceChanged, subscribe, unsubscribe, getSubscriptionIdentity } = useDeviceLinkActions();
  const targetDeviceIds = useMemo(() => targets.map((target) => target.deviceId), [targets]);
  const { connectionEpoch, status, availabilityKey: presenceKey } = useDeviceLinkTargetsAvailability(targetDeviceIds);
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const owner = `${user?.id ?? ''}:${accountGeneration}`;
  const binding = JSON.stringify([owner, collectionId]);
  const replyEpochs = useMemo(() => new WeakMap<HostedRemoteCollectionItem, number>(), [binding]);
  const bindingRef = useRef(binding); bindingRef.current = binding;
  const freshHosts = useRef<{ binding: string; ids: Set<string> }>({ binding, ids: new Set() });
  if (freshHosts.current.binding !== binding) freshHosts.current = { binding, ids: new Set() };
  const localItems = () => hasRemoteCollectionCache(owner, collectionId)
    ? readRemoteCollectionCache(owner, collectionId) : peekRemoteResourceSnapshot(user?.id ?? '')?.items[collectionId] ?? [];
  const [hydrated, setHydrated] = useState('');
  const [foregroundWindow, setForegroundWindow] = useState(() => ({
    backgrounded: getEffectiveAppState() !== 'active', generation: 0,
  }));
  const [state, setState] = useState<{
    binding: string; items: HostedRemoteCollectionItem[]; replies: Record<string, number>;
    settled: boolean; settledEpoch: number | null;
    hostEpoch: number | null;
    hostStatus: Readonly<Record<string, ListHostPhase>>;
    loading: boolean; refreshing: boolean; error: string | null;
    deviceErrors: Record<string, string> | null;
  }>(() => ({ binding, items: localItems(), replies: {}, settled: hasRemoteCollectionCache(owner, collectionId), settledEpoch: null, hostEpoch: null, hostStatus: EMPTY_HOST_STATUS, loading: true, refreshing: false, error: null, deviceErrors: {} }));
  const deviceErrorsRef = useRef<Record<string, string> | null>({});
  const generation = useRef(0);
  const active = useRef(false);
  const focusController = useRef(new AbortController());
  const recovery = useRef<ReturnType<typeof createRemoteReadRecovery> | null>(null);
  const failedHosts = useRef(new Set<string>());
  const changedHosts = useRef(new Map<string, symbol>());
  const settledRef = useRef(false);
  settledRef.current = state.binding === binding && state.settled;
  const readKey = JSON.stringify([binding, connectionEpoch, status, presenceKey, targets, i18n.language]);
  const completedFullRead = useRef<string | null>(null);
  const validatedRead = useRef<string | null>(null);
  const subscriptionReader = useRef(getSubscriptionIdentity); subscriptionReader.current = getSubscriptionIdentity;
  const subscriptionStamp = () => {
    if (!targets.length) return 'empty';
    const stamps = targets.map(host => {
      if (getPresenceAvailability(host.deviceId) === false) return 'offline';
      return subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null;
    });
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
    if (getPresenceAvailability(host.deviceId) === false) return true;
    const currentSub = subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null;
    return entry.subscription !== null && entry.subscription === currentSub;
  }, [getPresenceAvailability, hostReadKey]);
  useEffect(() => {
    generation.current += 1;
    deviceErrorsRef.current = {};
    changedHosts.current.clear();
    validatedHosts.current.clear();
    let cancelled = false;
    const cached = localItems();
    setState({ binding, items: cached, replies: {}, settled: hasRemoteCollectionCache(owner, collectionId), settledEpoch: null, hostEpoch: null, hostStatus: EMPTY_HOST_STATUS, loading: true, refreshing: false, error: null, deviceErrors: {} });
    const cacheRead = startBoundedStartupRead(readRemoteResourceSnapshot(user?.id ?? ''), { home: [], items: {}, read: {} });
    const restore = (snapshot: Awaited<ReturnType<typeof readRemoteResourceSnapshot>>) => {
      if (cancelled || bindingRef.current !== binding) return;
      setState(current => {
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
    if (!enabled || hydrated !== binding || (state.settled && !state.loading) || (status !== 'stopped' && status !== 'connecting')) return;
    const timer = setTimeout(() => {
      deviceErrorsRef.current = null;
      setState((old) => old.binding === binding && (!old.settled || old.loading) ? {
        ...old, settled: true, settledEpoch: connectionEpoch, hostEpoch: null, hostStatus: EMPTY_HOST_STATUS, loading: false, refreshing: false, error: t('devices.resources.hostOffline'), deviceErrors: null,
      } : old);
    }, REMOTE_RESOURCE_STARTUP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [binding, connectionEpoch, enabled, hydrated, state.loading, state.settled, status, t]);

  const read = useCallback(async (run: RemoteSyncRun) => {
    if (!enabled || !active.current || hydrated !== binding || !collectionId) return;
    if (status === 'stopped' || status === 'connecting') return;
    const expected = ++generation.current;
    const changeAtStart = changes.current;
    const subscriptionAtStart = subscriptionStamp();
    const signal = focusController.current.signal;
    const current = () => !run.isStale() && !signal.aborted && generation.current === expected
      && bindingRef.current === binding && active.current && getEffectiveAppState() === 'active';
    const retryOnly = run.reasons.every(reason => reason === 'retry');
    const focusOnly = run.reasons.every(reason => reason === 'focus' || reason === 'retry') && settledRef.current;
    const readChangedHosts = run.reasons.includes('changed-host')
      && run.reasons.every(reason => reason === 'changed-host' || reason === 'retry')
      && settledRef.current
      && completedFullRead.current === readKey;
    const nowAtStart = Date.now();
    const retryRequested = run.reasons.includes('retry');
    const focusSelected = focusOnly
      ? targets.filter(host => !isHostValidated(host, nowAtStart)
        || (retryRequested && failedHosts.current.has(host.deviceId)))
      : null;
    const partialRead = retryOnly || readChangedHosts || (focusOnly && focusSelected !== null && focusSelected.length < targets.length);
    const selected = retryOnly
      ? targets.filter(host => failedHosts.current.has(host.deviceId))
      : readChangedHosts
        ? targets.filter(host => changedHosts.current.has(host.deviceId)
          || (retryRequested && failedHosts.current.has(host.deviceId)))
        : focusSelected ?? targets;
    if (readChangedHosts && selected.length === 0) return;
    validatedRead.current = null;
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
      setState((old) => {
        const baseHostStatus = old.hostEpoch === connectionEpoch ? old.hostStatus : EMPTY_HOST_STATUS;
        const nextHostStatus: Record<string, ListHostPhase> = {};
        for (const id of targetIds) {
          const existing = baseHostStatus[id];
          if (existing) nextHostStatus[id] = existing;
          else if (failedHosts.current.has(id) && Boolean(preservedErrors[id])) nextHostStatus[id] = 'recovering';
          else if (preservedErrors[id]) nextHostStatus[id] = 'failed';
        }
        return {
          ...old,
          binding,
          items: mergeRemoteCollectionHostShards(old.items, [], new Set(), targets),
          replies: Object.fromEntries(Object.entries(old.replies).filter(([id]) => targetIds.has(id))),
          settled: true,
          settledEpoch: connectionEpoch,
          hostEpoch: connectionEpoch,
          hostStatus: nextHostStatus,
          loading: false,
          refreshing: false,
          error: summarizeDeviceErrors(preservedErrors) || (targets.length ? null : t('devices.resources.noHosts')),
          deviceErrors: targets.length ? preservedErrors : null,
        };
      });
      return;
    }
    setState((old) => {
      const deviceErrors = preservedErrors;
      return {
        ...old,
        hostStatus: old.hostEpoch === connectionEpoch ? pruneHostStatus(old.hostStatus, targetIds) : old.hostStatus,
        loading: true,
        refreshing: run.reasons.includes('visible'),
        error: summarizeDeviceErrors(deviceErrors),
        deviceErrors,
      };
    });
    const failures: Array<{ deviceId: string; error: unknown }> = [];
    let offset = 0;
    const worker = async () => {
      while (offset < selected.length && current()) {
        const host = selected[offset++];
        const hostSubAtStart = subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null;
        const change = changedHosts.current.get(host.deviceId);
        const validateHost = () => {
          if (changedHosts.current.get(host.deviceId) !== change) return;
          changedHosts.current.delete(host.deviceId);
          const hostSubAfter = subscriptionReader.current?.(host.deviceId, ['sessions']) ?? null;
          validatedHosts.current.set(host.deviceId, {
            hostKey: hostReadKey(host),
            at: Date.now(),
            changes: changeAtStart,
            subscription: hostSubAtStart === hostSubAfter ? hostSubAtStart : null,
          });
        };
        try {
          if (status !== 'online') throw new Error(t('devices.resources.hostOffline'));
          if (getPresenceAvailability(host.deviceId) === false) {
            validateHost();
            failedHosts.current.delete(host.deviceId);
            deviceErrorsRef.current = omitDeviceError(deviceErrorsRef.current, host.deviceId);
            setState(old => {
              const baseHostStatus = old.hostEpoch === connectionEpoch ? old.hostStatus : EMPTY_HOST_STATUS;
              const nextErrors = omitDeviceError(old.deviceErrors, host.deviceId);
              return {
                ...old,
                hostEpoch: connectionEpoch,
                hostStatus: omitHostStatus(baseHostStatus, host.deviceId),
                deviceErrors: nextErrors,
                error: summarizeDeviceErrors(nextErrors),
              };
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
          for (const row of next) replyEpochs.set(row, connectionEpoch);
          freshHosts.current.ids.add(host.deviceId);
          failedHosts.current.delete(host.deviceId);
          deviceErrorsRef.current = omitDeviceError(deviceErrorsRef.current, host.deviceId);
          validateHost();
          setState(old => {
            const baseHostStatus = old.hostEpoch === connectionEpoch ? old.hostStatus : EMPTY_HOST_STATUS;
            const nextErrors = omitDeviceError(old.deviceErrors, host.deviceId);
            return {
              ...old,
              items: mergeRemoteCollectionHostShards(old.items, next, new Set([host.deviceId]), targets),
              replies: { ...old.replies, [host.deviceId]: connectionEpoch },
              hostEpoch: connectionEpoch,
              hostStatus: omitHostStatus(baseHostStatus, host.deviceId),
              deviceErrors: nextErrors,
              error: summarizeDeviceErrors(nextErrors),
            };
          });
        } catch (error) {
          if (!current()) return;
          mobileDebugLog('warn', 'recovery', 'companion-roster-refresh', { source: 'computer-list', collectionId });
          validatedHosts.current.delete(host.deviceId);
          failures.push({ deviceId: host.deviceId, error });
          const recoverable = isAutoRecoveringRemoteError(error);
          if (recoverable) failedHosts.current.add(host.deviceId);
          else failedHosts.current.delete(host.deviceId);
          const formattedError = formatRemoteError(error);
          deviceErrorsRef.current = { ...(deviceErrorsRef.current ?? {}), [host.deviceId]: formattedError };
          const nextPhase: ListHostPhase = recoverable ? 'recovering' : 'failed';
          setState(old => {
            const baseHostStatus = old.hostEpoch === connectionEpoch ? old.hostStatus : EMPTY_HOST_STATUS;
            const nextErrors = { ...(old.deviceErrors ?? {}), [host.deviceId]: formattedError };
            return {
              ...old,
              hostEpoch: connectionEpoch,
              hostStatus: { ...baseHostStatus, [host.deviceId]: nextPhase },
              deviceErrors: nextErrors,
              error: summarizeDeviceErrors(nextErrors),
            };
          });
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (!current()) return;
    if (!partialRead || focusOnly) completedFullRead.current = readKey;
    const deviceErrors = { ...preservedErrors,
      ...Object.fromEntries(failures.map(({ deviceId, error }) => [deviceId, formatRemoteError(error)])) };
    deviceErrorsRef.current = targets.length ? deviceErrors : null;
    setState((old) => {
      const baseHostStatus = old.hostEpoch === connectionEpoch ? old.hostStatus : EMPTY_HOST_STATUS;
      const nextHostStatus: Record<string, ListHostPhase> = {};
      for (const id of targetIds) {
        const existing = baseHostStatus[id];
        if (existing) nextHostStatus[id] = existing;
        else if (failedHosts.current.has(id) && Boolean(deviceErrors[id])) nextHostStatus[id] = 'recovering';
        else if (deviceErrors[id]) nextHostStatus[id] = 'failed';
      }
      return {
        ...old, binding,
        items: mergeRemoteCollectionHostShards(old.items, [], new Set(), targets),
        replies: Object.fromEntries(Object.entries(old.replies).filter(([id]) => targetIds.has(id))),
        settled: true, settledEpoch: connectionEpoch,
        hostEpoch: connectionEpoch,
        hostStatus: nextHostStatus,
        loading: false, refreshing: false,
        error: summarizeDeviceErrors(deviceErrors) || (targets.length ? null : t('devices.resources.noHosts')),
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
  }, [binding, collectionId, connectionEpoch, enabled, getPresenceAvailability, hostReadKey, hydrated, i18n.language, invoke, isHostValidated, openLink, presenceKey, readKey, replyEpochs, status, t, targets]);

  const requestRefresh = useRemoteSyncCoordinator(
    read, JSON.stringify([binding, connectionEpoch, status, presenceKey, targets, enabled, hydrated]),
  );
  const refresh = useCallback((visible = true) => requestRefresh({ reason: visible ? 'visible' : 'changed' }), [read, requestRefresh]);

  useEffect(() => {
    const off = onRemoteResourceChanged((deviceId, payload) => {
      if (payload.collectionId !== collectionId || !targets.some(host => host.deviceId === deviceId)) return;
      validatedHosts.current.delete(deviceId);
      changedHosts.current.set(deviceId, Symbol());
      if (active.current && getEffectiveAppState() === 'active') {
        void requestRefresh({ reason: 'changed-host' });
      } else {
        changes.current++;
      }
    });
    const app = subscribeAppForegroundState(next => {
      if (next !== 'active') {
        changes.current++;
        setForegroundWindow(current => current.backgrounded
          ? current : { backgrounded: true, generation: current.generation + 1 });
      } else {
        setForegroundWindow(current => current.backgrounded ? { ...current, backgrounded: false } : current);
      }
    });
    return () => { off(); app.remove(); };
  }, [collectionId, onRemoteResourceChanged, requestRefresh, targets]);

  useEffect(() => {
    if (!enabled || state.binding !== binding || hydrated !== binding) return;
    const hasReplies = Object.keys(state.replies).length > 0;
    if (!hasReplies && state.settledEpoch === null) return;
    writeRemoteCollectionCache(owner, collectionId, state.items, hasReplies ? replyEpochs : peekRemoteCollectionReplies(owner, collectionId));
    void cacheRemoteResourceItems(user?.id ?? '', collectionId, state.items);
  }, [binding, collectionId, enabled, hydrated, owner, replyEpochs, state.items, state.replies, state.settledEpoch, state.binding, user?.id]);
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    const start = () => {
      active.current = getEffectiveAppState() === 'active';
      focusController.current = new AbortController();
      recovery.current = createRemoteReadRecovery(() => { void requestRefresh({ reason: 'retry' }); },
        () => active.current && status === 'online' && getEffectiveAppState() === 'active');
      if (active.current && (
        validatedRead.current !== readKey
        || targets.some(host => changedHosts.current.has(host.deviceId))
        || validatedChanges.current !== changes.current
        || validatedSubscription.current === null
        || validatedSubscription.current !== subscriptionStamp()
        || Date.now() - validatedAt.current >= REMOTE_DISPLAY_REUSE_MS
      )) void requestRefresh({ reason: 'focus' });
    };
    const stop = () => { active.current = false; generation.current += 1;
      focusController.current.abort(); recovery.current?.dispose(); };
    start();
    const foreground = subscribeAppForegroundState((value) => { stop(); if (value === 'active') start(); });
    return () => { stop(); foreground.remove(); };
  }, [collectionId, enabled, read, readKey, requestRefresh, status, targets]));
  const sessionsTopicsRef = useRef<HeldTopicSubscriptions>({
    scopeKey: '',
    releases: [],
    graceTimer: null,
    graceAppListener: null,
  });
  const groupViewTopicsRef = useRef<HeldTopicSubscriptions>({
    scopeKey: '',
    releases: [],
    graceTimer: null,
    graceAppListener: null,
  });
  useEffect(() => () => {
    releaseHeldTopics(sessionsTopicsRef.current);
    releaseHeldTopics(groupViewTopicsRef.current);
  }, []);
  const targetsScopeKey = useMemo(
    () => JSON.stringify([binding, collectionId, targets.map((target) => target.deviceId)]),
    [binding, collectionId, targets],
  );
  useEffect(() => {
    if (sessionsTopicsRef.current.scopeKey && sessionsTopicsRef.current.scopeKey !== targetsScopeKey) {
      releaseHeldTopics(sessionsTopicsRef.current);
    }
    if (groupViewTopicsRef.current.scopeKey && (
      groupViewTopicsRef.current.scopeKey !== targetsScopeKey
      || status !== 'online'
      || collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID
    )) {
      releaseHeldTopics(groupViewTopicsRef.current);
    }
  }, [collectionId, status, targetsScopeKey]);
  useFocusEffect(useCallback(() => {
    const held = sessionsTopicsRef.current;
    if (!enabled) {
      scheduleHeldTopicsRelease(held);
      return;
    }
    if (held.graceTimer !== null) {
      clearTimeout(held.graceTimer);
      held.graceTimer = null;
    }
    if (held.graceAppListener) {
      held.graceAppListener.remove();
      held.graceAppListener = null;
    }
    if (held.scopeKey !== targetsScopeKey) releaseHeldTopics(held);
    let cancelled = false;
    if (held.releases.length === 0) {
      queueMicrotask(() => {
        if (cancelled || held.releases.length > 0) return;
        held.scopeKey = targetsScopeKey;
        held.releases = targets.map((target) => startFocusedTopicSubscription({
          deviceId: target.deviceId, owner: `remote-collection:${collectionId}:${target.deviceId}`,
          subscribe, topic: 'sessions', unsubscribe,
        }));
      });
    }
    return () => {
      cancelled = true;
      scheduleHeldTopicsRelease(held);
    };
  }, [collectionId, enabled, subscribe, targets, targetsScopeKey, unsubscribe]));
  useFocusEffect(useCallback(() => {
    const held = groupViewTopicsRef.current;
    if (!enabled || status !== 'online' || collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) {
      if (status !== 'online' || collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) releaseHeldTopics(held);
      else scheduleHeldTopicsRelease(held);
      return;
    }
    if (held.graceTimer !== null) {
      clearTimeout(held.graceTimer);
      held.graceTimer = null;
    }
    if (held.graceAppListener) {
      held.graceAppListener.remove();
      held.graceAppListener = null;
    }
    if (held.scopeKey !== targetsScopeKey) releaseHeldTopics(held);
    const sync = () => {
      if (getEffectiveAppState() === 'active') {
        if (!held.releases.length) {
          held.scopeKey = targetsScopeKey;
          held.releases = targets.map(target => startFocusedTopicSubscription({
            deviceId: target.deviceId, owner: 'bot-groups-list-view', topic: botGroupViewTopic(),
            subscribe, unsubscribe,
          }));
        }
      } else releaseHeldTopics(held);
    };
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) sync(); });
    const foreground = subscribeAppForegroundState(sync);
    return () => {
      cancelled = true;
      foreground.remove();
      scheduleHeldTopicsRelease(held);
    };
  }, [collectionId, enabled, status, subscribe, targets, targetsScopeKey, unsubscribe]));
  const ownState = state.binding === binding;
  const inCurrentEpoch = ownState && state.hostEpoch === connectionEpoch;
  const recoveryScopeKey = inCurrentEpoch && status === 'online' && !foregroundWindow.backgrounded
    ? JSON.stringify([binding, connectionEpoch, foregroundWindow.generation])
    : null;
  const recoveringHostIds = useMemo(() => {
    if (!inCurrentEpoch) return EMPTY_RECOVERY_IDS;
    return Object.entries(state.hostStatus)
      .filter(([, phase]) => phase === 'recovering')
      .map(([deviceId]) => deviceId);
  }, [inCurrentEpoch, state.hostStatus]);
  const isRecoveryPendingExpired = useRecoveryPendingDeadlines(recoveryScopeKey, recoveringHostIds);
  const visibleItems = useMemo(() => revoked.size ? state.items.filter(row => !revoked.has(row.host.deviceId)) : state.items, [state.items, revoked]);
  const isOnline = useCallback((host: RemoteResourceHostTarget) => ownState && isRemoteResourceHostOnline(
    status, getPresenceAvailability(host.deviceId), state.replies[host.deviceId], connectionEpoch,
  ), [connectionEpoch, getPresenceAvailability, ownState, presenceKey, state.replies, status]);
  const isHostPending = useCallback((host: RemoteResourceHostTarget) => {
    if (!ownState || hydrated !== binding) return true;
    if (status !== 'online' && status !== 'connecting' && status !== 'stopped') return false;
    if (status === 'online' && getPresenceAvailability(host.deviceId) === false) return false;
    if (isRemoteResourceHostOnline(status, getPresenceAvailability(host.deviceId), state.replies[host.deviceId], connectionEpoch)) return false;
    if (status === 'connecting' || status === 'stopped') {
      return !(state.settledEpoch === connectionEpoch && state.deviceErrors === null && Boolean(state.error));
    }
    if (inCurrentEpoch) {
      const hostPhase = state.hostStatus[host.deviceId];
      if (hostPhase === 'recovering') {
        return !isRecoveryPendingExpired(host.deviceId);
      }
      if (hostPhase === 'failed') {
        return false;
      }
    }
    if (targets.some(target => target.deviceId === host.deviceId)) return true;
    if (state.settledEpoch === connectionEpoch && state.deviceErrors === null && Boolean(state.error)) return false;
    return state.loading || !state.settled || state.settledEpoch !== connectionEpoch;
  }, [binding, connectionEpoch, getPresenceAvailability, hydrated, inCurrentEpoch, isRecoveryPendingExpired, ownState, presenceKey, state.deviceErrors, state.error, state.hostStatus, state.loading, state.replies, state.settled, state.settledEpoch, status, targets]);
  return {
    items: ownState ? visibleItems : [],
    replyEpochs,
    loading: !ownState || (!state.settled && (state.loading || hydrated !== binding)),
    syncing: !ownState || state.loading || hydrated !== binding,
    refreshing: ownState && state.refreshing,
    error: ownState ? state.error : null,
    errorForDevice: (deviceId: string) => {
      if (!ownState || !state.error) return null;
      return state.deviceErrors === null ? state.error : state.deviceErrors[deviceId] ?? null;
    },
    isOnline, isHostPending, refresh,
    connectionState: (host: RemoteResourceHostTarget) => ownState ? remoteResourceConnectionState(status, getPresenceAvailability(host.deviceId)) : null,
  };
}
