import { useCallback, useEffect, useRef, useState } from 'react';
import { remotePrStatuses, prStatusKey, type PrStatusResult } from '@cindy/maker-shared';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { subscribeRemoteBotChanges, useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { readCompanionTask, subscribeCompanionTaskRefresh } from './companionTaskReads';
import { clearHistoryDisk, historyDiskAuthority, readConversationDisk, writeConversationDisk } from './remoteHistoryDiskCache';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';

const pending = new Map<string, { promise: Promise<unknown>; invalidated: boolean; consumers: Set<() => boolean> }>();
const MAX_PERSISTED_QUERY_MEMORY = 16;
const MAX_PERSISTED_QUERY_VERSIONS = 256;
let persistedMemoryOwner = getMobileAuthOwner();
const persistedMemory = new Map<string, unknown>();
const persistedMemoryVersions = new Map<string, number>();

function syncPersistedMemoryOwner() {
  if (!isMobileAuthOwnerCurrent(persistedMemoryOwner)) {
    persistedMemoryOwner = getMobileAuthOwner();
    persistedMemory.clear();
    persistedMemoryVersions.clear();
  }
}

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

/** Share concurrent list reads between cards; responses never outlive their account/link. */
export function useRemoteCompanionQuery<T>(
  deviceId: string,
  channel: string,
  args: unknown[],
  options: {
    enabled?: boolean;
    /** Pause requests/subscriptions while retaining the known presentation value. */
    active?: boolean;
    refreshIntervalMs?: number;
    refreshKey?: number;
    /** Optional account- and device-scoped disk persistence for viewed companion conversations. */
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
  const taskReadScope = JSON.stringify([accountGeneration, link.connectionEpoch, deviceId]);
  const identity = JSON.stringify([accountGeneration, deviceId, channel, argsKey]);
  const binding = JSON.stringify([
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
  const persistMemKey = persistKey && deviceId ? JSON.stringify([accountGeneration, deviceId, persistKey]) : '';
  const persistValidateRef = useRef(options.persist?.validate);
  persistValidateRef.current = options.persist?.validate;
  const [state, setState] = useState<{
    identity: string;
    binding: string;
    value: T | null;
    error: boolean;
    cause?: unknown;
  }>(() => {
    if (persistMemKey && options.enabled !== false) {
      syncPersistedMemoryOwner();
      if (persistedMemory.has(persistMemKey)) {
        return { identity, binding, value: persistedMemory.get(persistMemKey) as T, error: false };
      }
    }
    return { identity, binding, value: null, error: false };
  });
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  const currentBinding = useRef(binding);
  currentBinding.current = binding;
  const lastRefresh = useRef({ binding, key: options.refreshKey });

  useEffect(() => {
    if (!persistMemKey || !deviceId || !persistDiskId || options.enabled === false) return;
    syncPersistedMemoryOwner();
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
    const authority = historyDiskAuthority(deviceId, persistDiskId);
    const validate =
      persistValidateRef.current
      ?? ((value: unknown): value is T => value !== null && value !== undefined);
    void readConversationDisk(authority, validate).then((cached) => {
      if (cancelled || cached === null || !authority.current()) return;
      syncPersistedMemoryOwner();
      // Live memory or invalidation moved past this disk read; never clobber newer data.
      if (persistedMemory.has(persistMemKey) || (persistedMemoryVersions.get(persistMemKey) ?? 0) !== versionAtRead) return;
      rememberPersistedMemory(persistMemKey, cached);
      setState((previous) => {
        if (previous.identity === identity && previous.value !== null) return previous;
        return { identity, binding, value: cached, error: false };
      });
    });
    return () => { cancelled = true; };
  }, [binding, deviceId, identity, options.enabled, persistDiskId, persistMemKey]);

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
        if (AppState.currentState !== 'active') return;
        const expected = ++generation;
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
        entry.consumers.add(() => !disposed && currentBinding.current === binding && AppState.currentState === 'active');
        void entry.promise
          .then((value) => {
            if (!disposed && generation === expected && currentBinding.current === binding) {
              // A transport or logical failure is not an empty successful snapshot.
              const failed =
                value && typeof value === 'object' && 'ok' in value && value.ok === false;
              if (persistMemKey && persistDiskId) {
                if (!failed && value != null && persistAuthority?.current()) {
                  rememberPersistedMemory(persistMemKey, value);
                  void writeConversationDisk(persistAuthority, value);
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
                    && previous.value === shared && previous.error === error && previous.cause === undefined
                    ? previous : { identity, binding, value: shared, error };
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
                return publish(failed ? prior : (value as T), Boolean(failed));
              });
            }
          })
          .catch((cause: unknown) => {
            if (!disposed && generation === expected && currentBinding.current === binding)
              setState((previous) => ({
                identity,
                binding,
                value: previous.identity === identity ? previous.value : null,
                error: true,
                cause,
              }));
          });
      };
      load();
      const taskRefresh = channel === 'local-db:sessions:get' && options.refreshIntervalMs
        ? subscribeCompanionTaskRefresh(taskReadScope, options.refreshIntervalMs, load)
        : undefined;
      const interval = !taskRefresh && options.refreshIntervalMs
        ? setInterval(load, options.refreshIntervalMs)
        : undefined;
      const unsubscribe = subscribeRemoteBotChanges((source, changedChannel, payload) => {
        if (source !== deviceId || !payload || typeof payload !== 'object') return;
        const row = payload as {
          parentSessionId?: string;
          threadId?: string;
        };
        const relevant =
          channel === 'maker:bot-delegations:list'
            ? changedChannel === 'maker:bot-delegation:changed' &&
              row.parentSessionId === JSON.parse(argsKey)[0]
            : channel === 'maker:bot-direct-message-thread:get' &&
              changedChannel === 'maker:bot-direct-message:changed' &&
              row.threadId === JSON.parse(argsKey)[0];
        if (!relevant) return;
        const entry = pending.get(binding);
        if (entry) entry.invalidated = true;
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          load();
        }, 300);
      });
      const appState = AppState.addEventListener('change', (state) => {
        generation += 1;
        if (state === 'active') load();
      });
      return () => {
        disposed = true;
        unsubscribe();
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
      options.enabled,
      options.active,
      options.refreshIntervalMs,
      options.refreshKey,
    ]),
  );
  return {
    value: options.enabled !== false && state.identity === identity ? state.value : null,
    error: state.identity === identity && (state.error || state.binding !== binding),
    cause: state.identity === identity && state.binding === binding ? state.cause : undefined,
    online,
    hostOffline,
    refresh,
  };
}
