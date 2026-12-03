import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from '@/auth/authOwnerGeneration';
import { subscribeRemoteProjectAliasesChanged } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkTargetsAvailability } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import { isHostProjectOrderChannelMissing } from '@cindy/maker-shared/project-order-sync';
import {
  parseHostProjectAliases,
  PROJECT_ALIASES_LIST_CHANNEL,
  type RemoteProjectAliasIndex,
} from '@cindy/maker-shared/mobile-home';

const EMPTY: RemoteProjectAliasIndex = new Map();

export interface RemoteProjectAliasesState {
  aliases: RemoteProjectAliasIndex;
   * 每个可达设备的别名清单都至少读完过一次（成功，或确认老被控端没有这个
   * channel）。可达设备在首次读落定前仍在排队 / 重试时是 false —— 此时清单可能
   * 还缺别名，搜索「只按别名命中」的查询不能据此断言没有结果。
  settled: boolean;
}

export function useRemoteProjectAliasesState(
  deviceIds: readonly string[],
): RemoteProjectAliasesState {
  const { accountGeneration } = useAuth();
  const { invoke, subscribe, unsubscribe } = useDeviceLinkActions();
  const sortedIds = useMemo(() => [...new Set(deviceIds.filter(Boolean))].sort(), [deviceIds]);
  const idsKey = JSON.stringify(sortedIds);
  const { status, connectionEpoch, availabilityKey } = useDeviceLinkTargetsAvailability(sortedIds, { includeRecovering: true });
  const unresponsive = useUnresponsiveDevices();
  const reachableKey = JSON.stringify(
    sortedIds.filter((id, index) => {
      if (unresponsive.has(id)) return false;
      const entry = availabilityKey.split('|')[index] ?? '';
      const parts = entry.split(':');
      return parts.at(-2) !== 'false' && parts.at(-1) !== '1';
    }),
  );
  const binding = JSON.stringify([
    accountGeneration,
    reachableKey,
    status,
    connectionEpoch,
  ]);
  const current = useRef(binding);
  current.current = binding;
  const [state, setState] = useState<{
    owner: number;
    devices: ReadonlyMap<string, RemoteProjectAliasIndex>;
  }>({ owner: accountGeneration, devices: new Map() });

  useEffect(() => {
    if (status !== 'online') return;
    const ids = JSON.parse(reachableKey) as string[];
    const owner = getMobileAuthOwner();
    let disposed = false;
    const valid = () =>
      !disposed &&
      current.current === binding &&
      isMobileAuthOwnerCurrent(owner);
    const pending = new Set<string>();
    const dirty = new Set<string>();
    const attempts = new Map<string, number>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const refresh = async (id: string): Promise<void> => {
      if (!valid() || !ids.includes(id)) return;
      if (pending.has(id)) {
        dirty.add(id);
        return;
      }
      pending.add(id);
      clearTimeout(timers.get(id));
      try {
        do {
          dirty.delete(id);
          let aliases: RemoteProjectAliasIndex | undefined;
          try {
            aliases = parseHostProjectAliases(
              id,
              await invoke(id, PROJECT_ALIASES_LIST_CHANNEL, [], {
                background: true,
              }),
            );
          } catch (error) {
            if (!valid()) return;
            if (isHostProjectOrderChannelMissing(error)) aliases = EMPTY;
            else {
              const attempt = (attempts.get(id) ?? 0) + 1;
              attempts.set(id, attempt);
              if (attempt < 3) {
                timers.set(
                  id,
                  setTimeout(() => {
                    void refresh(id);
                  }, 2000),
                );
                return;
              }
              // 重试用完仍失败:设备已有快照时保留它(别用空清单盖掉上一次的好
              // 结果),只有从没读成功过的设备才记成空清单 —— 否则 settled 永远
              // 是 false,搜索空态会一直挂着加载态。
              aliases = undefined;
            }
          }
          if (!valid()) return;
          if (dirty.has(id)) continue;
          attempts.delete(id);
          setState((previous) => {
            const base =
              previous.owner === accountGeneration
                ? previous.devices
                : undefined;
            return {
              owner: accountGeneration,
              devices: new Map(base ?? []).set(
                id,
                aliases ?? base?.get(id) ?? EMPTY,
              ),
            };
          });
        } while (dirty.has(id));
      } finally {
        pending.delete(id);
      }
    };
    const off = subscribeRemoteProjectAliasesChanged((id) => {
      attempts.delete(id);
      void refresh(id);
    });
    const initialRefreshStarted = new Set<string>();
    const stops = ids.map((deviceId) => {
      let subscribedOnce = false;
      return startFocusedTopicSubscription({
        deviceId,
        owner: 'project-aliases',
        topic: 'sessions',
        unsubscribe,
        subscribe: async (...args) => {
          await subscribe(...args);
          const isInitialSubscribe = !subscribedOnce;
          subscribedOnce = true;
          if (isInitialSubscribe && initialRefreshStarted.has(deviceId)) return;
          if (valid()) void refresh(deviceId);
        },
      });
    });
    const refreshAll = () => {
      attempts.clear();
      for (const id of ids) {
        initialRefreshStarted.add(id);
        void refresh(id);
      }
    };
    refreshAll();
    const app = AppState.addEventListener('change', (next) => {
      if (next === 'active') refreshAll();
    });
    return () => {
      disposed = true;
      off();
      app.remove();
      stops.forEach((stop) => stop());
      timers.forEach(clearTimeout);
    };
  }, [binding, invoke, subscribe, unsubscribe]);

  return useMemo(() => {
    const ids = JSON.parse(idsKey) as string[];
    const aliases = new Map<string, string>();
    if (state.owner === accountGeneration) {
      for (const id of ids) {
        for (const [key, alias] of state.devices.get(id) ?? [])
          aliases.set(key, alias);
      }
    }
    // 与 effect 实际读取的设备集合一致:不可达 / 正在恢复的设备不参与判定。
    const reachable = JSON.parse(reachableKey) as string[];
    const settled =
      state.owner === accountGeneration &&
      reachable.every((id) => state.devices.has(id));
    return { aliases, settled };
  }, [state, accountGeneration, idsKey, reachableKey]);
}

/** Display-only snapshots; no writes, shared-connection resets or persistent storage. */
export function useRemoteProjectAliases(
  deviceIds: readonly string[],
): RemoteProjectAliasIndex {
  return useRemoteProjectAliasesState(deviceIds).aliases;
}
