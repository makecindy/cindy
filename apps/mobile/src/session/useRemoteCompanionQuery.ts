import { useCallback, useEffect, useRef, useState } from 'react';
import { remotePrStatuses, prStatusKey, type PrStatusResult } from '@cindy/maker-shared';
import { useFocusEffect } from 'expo-router';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { subscribeRemoteBotChanges, useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { clearCompanionChatMemory } from './companionChatMemory';
import { readCompanionTask, subscribeCompanionTaskRefresh } from './companionTaskReads';
import { coldStartRelayKey } from './mobileColdStartCache';
import {
  clearHistoryDisk,
  historyDiskAuthority,
  isConversationDiskResident,
  readConversationDiskWithResidency,
  writeConversationDiskWithResidency,
  type ConversationDiskResidency,
} from './remoteHistoryDiskCache';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';

const pending = new Map<string, { promise: Promise<unknown>; invalidated: boolean; consumers: Set<() => boolean> }>();
const MAX_PERSISTED_QUERY_MEMORY = 16;
const MAX_PERSISTED_QUERY_VERSIONS = 256;
const MAX_SWR_QUERY_MEMORY = 128;
const TASK_CHANNEL = 'local-db:sessions:get';
let persistedMemoryOwner: MobileAuthOwnerGeneration = getMobileAuthOwner();
let persistedMemoryRelayKey = coldStartRelayKey(getActiveSelfHostedRelay());
let persistedMemoryRelayGen = getSelfHostedRelayRouteGeneration();
const persistedMemory = new Map<string, unknown>();
const persistedMemoryVersions = new Map<string, number>();
const persistedOnDisk = new WeakMap<object, ConversationDiskResidency>();
const swrQueryMemory = new Map<string, unknown>();

export function clearRemoteCompanionQueryCache(): void {
  persistedMemoryOwner = getMobileAuthOwner();
  persistedMemoryRelayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  persistedMemoryRelayGen = getSelfHostedRelayRouteGeneration();
  persistedMemory.clear();
  persistedMemoryVersions.clear();
  swrQueryMemory.clear();
  clearCompanionChatMemory();
}

function syncPersistedMemoryOwner() {
  const currentRelayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const currentRelayGen = getSelfHostedRelayRouteGeneration();
  if (
    !isMobileAuthOwnerCurrent(persistedMemoryOwner)
    || currentRelayKey !== persistedMemoryRelayKey
    || currentRelayGen !== persistedMemoryRelayGen
  ) {
    clearRemoteCompanionQueryCache();
  }
}

function rememberSwrQuery(
  owner: MobileAuthOwnerGeneration,
  relayKey: string,
  relayGen: number,
  key: string,
  value: unknown,
) {
  if (!owner.accountKey.trim() || owner.switching) return;
  if (
    !isMobileAuthOwnerCurrent(owner)
    || coldStartRelayKey(getActiveSelfHostedRelay()) !== relayKey
    || getSelfHostedRelayRouteGeneration() !== relayGen
  ) {
    return;
  }
  syncPersistedMemoryOwner();
  swrQueryMemory.delete(key);
  swrQueryMemory.set(key, value);
  while (swrQueryMemory.size > MAX_SWR_QUERY_MEMORY) {
    swrQueryMemory.delete(swrQueryMemory.keys().next().value!);
  }
}

function readSwrQuery<T>(key: string): { hit: true; value: T } | { hit: false } {
  syncPersistedMemoryOwner();
  const owner = getMobileAuthOwner();
  if (!owner.accountKey.trim() || owner.switching || !key) return { hit: false };
  if (!swrQueryMemory.has(key)) return { hit: false };
  const value = swrQueryMemory.get(key) as T;
  swrQueryMemory.delete(key);
  swrQueryMemory.set(key, value);
  return { hit: true, value };
}

type TaskTitleListener = (deviceId: string, taskId: string, title: string) => void;
const taskTitleListeners = new Set<TaskTitleListener>();
let taskTitlePushBound = false;

export function applyCompanionTaskTitle(deviceId: string, taskId: string, title: string): void {
  syncPersistedMemoryOwner();
  const argsKey = JSON.stringify([taskId]);
  const readsTask = (key: string) => {
    const [keyDevice, channel, keyArgs] = (JSON.parse(key) as unknown[]).slice(-3);
    return keyDevice === deviceId && channel === TASK_CHANNEL && keyArgs === argsKey;
  };
  for (const [key, value] of swrQueryMemory) {
    if (readsTask(key)) swrQueryMemory.set(key, { ...(value as object), title });
  }
  for (const [key, entry] of pending) {
    if (readsTask(key)) entry.invalidated = true;
  }
  for (const listener of taskTitleListeners) listener(deviceId, taskId, title);
}

function subscribeTaskTitle(listener: TaskTitleListener): () => void {
  if (!taskTitlePushBound) {
    taskTitlePushBound = true;
    subscribeRemoteBotChanges((source, channel, payload) => {
      if (channel !== 'local-db:sessions:patched') return;
      const { sessionId, patch } = (payload ?? {}) as { sessionId?: unknown; patch?: { title?: unknown } };
      if (typeof sessionId === 'string' && typeof patch?.title === 'string') {
        applyCompanionTaskTitle(source, sessionId, patch.title);
      }
    });
  }
  taskTitleListeners.add(listener);
  return () => { taskTitleListeners.delete(listener); };
}

subscribeMobileAuthOwner(() => {
  clearRemoteCompanionQueryCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearRemoteCompanionQueryCache();
});

function bumpPersistedMemoryVersion(key: string): number {
  const next = (persistedMemoryVersions.get(key) ?? 0) + 1;
  persistedMemoryVersions.delete(key);
  persistedMemoryVersions.set(key, next);
  while (persistedMemoryVersions.size > MAX_PERSISTED_QUERY_VERSIONS) {
    persistedMemoryVersions.delete(persistedMemoryVersions.keys().next().value!);
  }
  return next;
}

function rememberPersistedMemory(key: string, value: unknown) {
  syncPersistedMemoryOwner();
  bumpPersistedMemoryVersion(key);
  persistedMemory.delete(key);
  persistedMemory.set(key, value);
  while (persistedMemory.size > MAX_PERSISTED_QUERY_MEMORY) {
    persistedMemory.delete(persistedMemory.keys().next().value!);
  }
}

export function useRemoteCompanionQuery<T>(
  deviceId: string,
  channel: string,
  args: unknown[],
  options: {
    enabled?: boolean;
    active?: boolean;
    refreshIntervalMs?: number;
    refreshKey?: number | string;
    persist?: {
      key: string;
      validate?: (value: unknown) => value is T;
    };
  } = {},
) {
  const link = useDeviceLink();
  const network = useLocalNetworkStatus();
  const { accountGeneration } = useAuth();
  const argsKey = JSON.stringify(args);
  const owner = getMobileAuthOwner();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGen = getSelfHostedRelayRouteGeneration();
  const taskReadScope = JSON.stringify([accountGeneration, relayKey, relayGen, link.connectionEpoch, deviceId]);
  const identity = JSON.stringify([
    owner.accountKey,
    owner.generation,
    relayKey,
    relayGen,
    accountGeneration,
    deviceId,
    channel,
    argsKey,
  ]);
  const binding = JSON.stringify([
    owner.accountKey,
    owner.generation,
    relayKey,
    relayGen,
    accountGeneration,
    link.connectionEpoch,
    deviceId,
    channel,
    argsKey,
  ]);
  const online = link.status === 'online' && link.getPresenceAvailability(deviceId) !== false;
  const hostOffline = network !== 'unavailable'
    && link.status === 'online'
    && link.getPresenceAvailability(deviceId) === false;
  const persistKey = options.persist?.key ?? '';
  const persistDiskId = persistKey ? `companion-query:${persistKey}` : '';
  const persistMemKey = persistKey && deviceId
    ? JSON.stringify([owner.accountKey, owner.generation, relayKey, relayGen, accountGeneration, deviceId, persistKey])
    : '';
  const swrKey = deviceId ? identity : '';
  const persistValidateRef = useRef(options.persist?.validate);
  persistValidateRef.current = options.persist?.validate;
  const [state, setState] = useState<{
    identity: string;
    binding: string;
    value: T | null;
    missing?: boolean;
    error: boolean;
    cause?: unknown;
  }>(() => {
    if (options.enabled !== false) {
      syncPersistedMemoryOwner();
      if (persistMemKey && persistedMemory.has(persistMemKey)) {
        return { identity, binding, value: persistedMemory.get(persistMemKey) as T, error: false };
      }
      const swr = readSwrQuery<T>(swrKey);
      if (swr.hit) {
        return { identity, binding, value: swr.value, error: false };
      }
    }
    return { identity, binding, value: null, error: false };
  });
  const [revision, setRevision] = useState(0);
  const [settledRevision, setSettledRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  const currentBinding = useRef(binding);
  currentBinding.current = binding;
  const lastRefresh = useRef({ binding, key: options.refreshKey });

  useEffect(() => {
    if (options.enabled === false) return;
    syncPersistedMemoryOwner();
    if (!persistMemKey) {
      const swr = readSwrQuery<T>(swrKey);
      if (swr.hit) {
        setState((previous) => {
          if (previous.identity === identity && previous.value !== null) {
            return previous.binding === binding && !previous.error
              ? previous
              : { ...previous, binding, error: false, cause: undefined };
          }
          return { identity, binding, value: swr.value, error: false };
        });
      }
      return;
    }
    if (!deviceId || !persistDiskId) return;
    if (persistedMemory.has(persistMemKey)) {
      const cached = persistedMemory.get(persistMemKey) as T;
      setState((previous) => {
        if (previous.identity === identity && previous.value !== null) {
          return previous.binding === binding && !previous.error
            ? previous
            : { ...previous, binding, error: false, cause: undefined };
        }
        return { identity, binding, value: cached, error: false };
      });
      return;
    }
    let cancelled = false;
    const versionAtRead = persistedMemoryVersions.get(persistMemKey) ?? 0;
    const ownerAtRead = getMobileAuthOwner();
    const relayKeyAtRead = coldStartRelayKey(getActiveSelfHostedRelay());
    const relayGenAtRead = getSelfHostedRelayRouteGeneration();
    const authority = historyDiskAuthority(deviceId, persistDiskId);
    const validate =
      persistValidateRef.current
      ?? ((value: unknown): value is T => value !== null && value !== undefined);
    void readConversationDiskWithResidency(authority, validate).then((stored) => {
      if (
        cancelled
        || stored === null
        || !authority.current()
        || !isMobileAuthOwnerCurrent(ownerAtRead)
        || coldStartRelayKey(getActiveSelfHostedRelay()) !== relayKeyAtRead
        || getSelfHostedRelayRouteGeneration() !== relayGenAtRead
      ) return;
      const cached = stored.value;
      if (cached && typeof cached === 'object') persistedOnDisk.set(cached, stored.residency);
      syncPersistedMemoryOwner();
      if (persistedMemory.has(persistMemKey) || (persistedMemoryVersions.get(persistMemKey) ?? 0) !== versionAtRead) return;
      rememberPersistedMemory(persistMemKey, cached);
      rememberSwrQuery(ownerAtRead, relayKeyAtRead, relayGenAtRead, swrKey, cached);
      setState((previous) => {
        if (previous.identity === identity && previous.value !== null) return previous;
        return { identity, binding, value: cached, error: false };
      });
    });
    return () => { cancelled = true; };
  }, [binding, deviceId, identity, options.enabled, persistDiskId, persistMemKey, swrKey]);

  useEffect(() => {
    if (channel !== TASK_CHANNEL || options.enabled === false) return;
    return subscribeTaskTitle((source, taskId, title) => {
      if (source !== deviceId || taskId !== JSON.parse(argsKey)[0]) return;
      setState((current) => current.identity === identity && current.value !== null
        ? { ...current, value: { ...current.value, title } } : current);
    });
  }, [argsKey, channel, deviceId, identity, options.enabled]);

  useFocusEffect(
    useCallback(() => {
      const previous = lastRefresh.current;
      lastRefresh.current = { binding, key: options.refreshKey };
      if (previous.binding === binding && !Object.is(previous.key, options.refreshKey)) {
        const entry = pending.get(binding);
        if (entry) entry.invalidated = true;
      }
      if (!deviceId || !online || options.enabled === false || options.active === false) return;
      let disposed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let generation = 0;
      const load = () => {
        if (getEffectiveAppState() !== 'active') return;
        const expected = ++generation;
        const ownerAtStart = getMobileAuthOwner();
        const relayKeyAtStart = coldStartRelayKey(getActiveSelfHostedRelay());
        const relayGenAtStart = getSelfHostedRelayRouteGeneration();
        const persistAuthority = persistDiskId ? historyDiskAuthority(deviceId, persistDiskId) : null;
        let entry = pending.get(binding);
        if (entry?.invalidated) {
          void entry.promise
            .finally(() => {
              if (!disposed && generation === expected && currentBinding.current === binding)
                load();
            })
            .catch(() => undefined);
          return;
        }
        if (!entry) {
          const consumers = new Set<() => boolean>();
          entry = {
            promise:
              channel === 'local-db:sessions:get'
                ? readCompanionTask(
                    taskReadScope,
                    deviceId,
                    JSON.parse(argsKey)[0],
                    link.invoke,
                    () => [...consumers].some((current) => current()),
                  )
                : channel === 'git-context:pr-status'
                  ? remotePrStatuses(
                      JSON.parse(argsKey)[0].queries,
                      JSON.parse(argsKey)[0].sessionId,
                      (name, params) => link.invoke(deviceId, name, params),
                    )
                  : link.invoke(deviceId, channel, JSON.parse(argsKey)),
            invalidated: false,
            consumers,
          };
          pending.set(binding, entry);
          const captured = entry;
          void entry.promise
            .finally(() => {
              if (pending.get(binding) === captured) pending.delete(binding);
            })
            .catch(() => undefined);
        }
        entry.consumers.add(() => !disposed && currentBinding.current === binding && getEffectiveAppState() === 'active');
        void entry.promise
          .then((value) => {
            if (!disposed && generation === expected && currentBinding.current === binding) {
              const missing = channel === 'local-db:sessions:get' && value === null;
              const failed = missing ||
                value && typeof value === 'object' && 'ok' in value && value.ok === false;
              if (!failed && value != null) {
                rememberSwrQuery(ownerAtStart, relayKeyAtStart, relayGenAtStart, swrKey, value);
              } else if (failed) {
                syncPersistedMemoryOwner();
                swrQueryMemory.delete(swrKey);
              }
              if (persistMemKey && persistDiskId) {
                if (
                  !failed
                  && value != null
                  && persistAuthority?.current()
                  && isMobileAuthOwnerCurrent(ownerAtStart)
                  && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKeyAtStart
                  && getSelfHostedRelayRouteGeneration() === relayGenAtStart
                ) {
                  const saved = persistedMemory.get(persistMemKey);
                  const next = reuseJsonSnapshot(saved, value);
                  rememberPersistedMemory(persistMemKey, next);
                  if (next !== saved || typeof next !== 'object' || !isConversationDiskResident(persistedOnDisk.get(next))) {
                    void writeConversationDiskWithResidency(persistAuthority, next).then((residency) => {
                      if (residency && typeof next === 'object') persistedOnDisk.set(next, residency);
                    });
                  }
                } else if (failed) {
                  syncPersistedMemoryOwner();
                  bumpPersistedMemoryVersion(persistMemKey);
                  persistedMemory.delete(persistMemKey);
                  void clearHistoryDisk(deviceId, persistDiskId);
                }
              }
              setState((previous) => {
                const prior = previous.identity === identity ? previous.value : null;
                const publish = (next: T | null, error: boolean) => {
                  const shared = reuseJsonSnapshot(prior, next);
                  return previous.identity === identity && previous.binding === binding
                    && previous.value === shared && Boolean(previous.missing) === missing
                    && previous.error === error && previous.cause === undefined
                    ? previous : { identity, binding, value: shared, missing, error };
                };
                if (channel === 'git-context:pr-status' && Array.isArray(value)) {
                  const oldStatuses = new Map(
                    (Array.isArray(prior) ? (prior as PrStatusResult[]) : [])
                      .filter((status) => status.ok)
                      .map((status) => [prStatusKey(status), status]),
                  );
                  const statuses = value as PrStatusResult[];
                  return publish(statuses.map((status) =>
                      status.ok || status.reason === 'not-found'
                        ? status
                        : (oldStatuses.get(prStatusKey(status)) ?? status),
                    ) as T, statuses.some((status) => !status.ok));
                }
                if (missing) return publish(null, false);
                return publish(failed ? prior : (value as T), Boolean(failed));
              });
              setSettledRevision((n) => n + 1);
            }
          })
          .catch((cause: unknown) => {
            if (!disposed && generation === expected && currentBinding.current === binding) {
              setState((previous) => ({
                identity,
                binding,
                value: previous.identity === identity ? previous.value : null,
                error: true,
                cause,
              }));
              setSettledRevision((n) => n + 1);
            }
          });
      };
      load();
      const taskRefresh = channel === 'local-db:sessions:get' && options.refreshIntervalMs
        ? subscribeCompanionTaskRefresh(taskReadScope, options.refreshIntervalMs, load)
        : undefined;
      const interval = !taskRefresh && options.refreshIntervalMs
        ? setInterval(load, options.refreshIntervalMs)
        : undefined;
      const reload = () => {
        const entry = pending.get(binding);
        if (entry) entry.invalidated = true;
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          load();
        }, 300);
      };
      const unsubscribe = subscribeRemoteBotChanges((source, changedChannel, payload) => {
        if (source !== deviceId || !payload || typeof payload !== 'object') return;
        const row = payload as {
          parentSessionId?: string;
          threadId?: string;
          sessionId?: string;
        };
        const relevant =
          channel === 'maker:bot-delegations:list'
            ? changedChannel === 'maker:bot-delegation:changed' &&
              row.parentSessionId === JSON.parse(argsKey)[0]
            : channel === 'local-db:bots:dm-thread:list'
              ? changedChannel === 'local-db:messages:created' &&
                row.sessionId === JSON.parse(argsKey)[0]?.rootSessionId
              : channel === 'maker:bot-direct-message-thread:get' &&
              changedChannel === 'maker:bot-direct-message:changed' &&
              row.threadId === JSON.parse(argsKey)[0];
        if (relevant) reload();
      });
      const unsubscribeTitle = channel === TASK_CHANNEL ? subscribeTaskTitle((source, taskId) => {
        if (source !== deviceId || taskId !== JSON.parse(argsKey)[0]) return;
        generation += 1;
        reload();
      }) : undefined;
      const appState = subscribeAppForegroundState((state) => {
        generation += 1;
        if (state === 'active') load();
      });
      return () => {
        disposed = true;
        unsubscribe();
        unsubscribeTitle?.();
        appState.remove();
        if (timer) clearTimeout(timer);
        if (interval) clearInterval(interval);
        taskRefresh?.();
      };
    }, [
      argsKey,
      taskReadScope,
      binding,
      channel,
      deviceId,
      identity,
      link.invoke,
      online,
      persistDiskId,
      persistMemKey,
      revision,
      swrKey,
      options.enabled,
      options.active,
      options.refreshIntervalMs,
      options.refreshKey,
    ]),
  );
  const swrFallback = options.enabled !== false && state.identity !== identity
    ? readSwrQuery<T>(swrKey)
    : { hit: false as const };
  const resolvedValue = options.enabled === false
    ? null
    : state.identity === identity
      ? state.value
      : swrFallback.hit
        ? swrFallback.value
        : null;
  return {
    value: resolvedValue,
    error: state.identity === identity && (state.error || state.binding !== binding),
    cause: state.identity === identity && state.binding === binding ? state.cause : undefined,
    missing: options.enabled !== false && state.identity === identity && state.binding === binding && state.missing === true,
    online,
    hostOffline,
    refresh,
    settledRevision,
  };
}
