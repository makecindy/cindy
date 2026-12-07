/**
 * useDevicesProviders — 同时订阅多台电脑的供应商目录(只读快照)。
 *
 * 模型选择器的左侧栏要把「其他电脑上的供应商」与本机供应商并排列出(远程 Agent),台数
 * 不定,不能按台数调用 useDeviceProviders。这里复用 useDeviceProviders 的同一份缓存、
 * 代际驱逐与推送:未命中缓存的设备在这里发起预取,之后靠订阅事件刷新。
 *
 * 没有设备时什么都不读 —— 绝大多数选择器入口都走这条空路径。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import type { ProviderView } from '@cindy/model-providers';

import { isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';
import {
  getCachedDeviceProviders,
  prefetchDeviceProviders,
  subscribeDeviceProviders,
  type DeviceProvidersPayload,
} from './useDeviceProviders';

export interface DeviceProvidersSnapshot {
  /** Rows kept only for their display names during a transient catalog failure. */
  retained?: true;
  providers: ProviderView[];
  /** 那台电脑的「模型显示 / 隐藏」override 快照;undefined = 旧版,不过滤。 */
  modelVisibilityOverrides?: Record<string, boolean>;
  loading: boolean;
  error: string | null;
}

export function useDevicesProviders(
  deviceIds: readonly string[],
  { retainDisplaySnapshot = false }: { retainDisplaySnapshot?: boolean } = {},
): ReadonlyMap<string, DeviceProvidersSnapshot> {
  const idsKey = deviceIds.join('\n');
  const [version, setVersion] = useState(0);
  const errorsRef = useRef(new Map<string, string>());
  const staleIdleRef = useRef(new Set<string>());
  // Display only: the shared cache still invalidates immediately. Catalog
  // refreshes and transient disconnects retain bounded rows; revocation/removal
  // evictions and permanent errors clear them.
  const displayRef = useRef(new Map<string, DeviceProvidersPayload>());

  useEffect(() => {
    if (!retainDisplaySnapshot) displayRef.current.clear();
    const ids = idsKey ? idsKey.split('\n') : [];
    for (const id of displayRef.current.keys()) {
      if (!ids.includes(id)) displayRef.current.delete(id);
    }
    for (const id of staleIdleRef.current) {
      if (!ids.includes(id)) staleIdleRef.current.delete(id);
    }
    if (!idsKey) return;
    let cancelled = false;
    const bump = () => {
      if (!cancelled) setVersion((value) => value + 1);
    };
    const unsubscribes = ids.map((deviceId) =>
      subscribeDeviceProviders(deviceId, (event) => {
        if (event.status === 'stale') {
          errorsRef.current.delete(deviceId);
          if (retainDisplaySnapshot) staleIdleRef.current.add(deviceId);
          else {
            staleIdleRef.current.delete(deviceId);
            displayRef.current.delete(deviceId);
          }
          bump();
          return;
        }
        staleIdleRef.current.delete(deviceId);
        if (retainDisplaySnapshot && event.status === 'ready') displayRef.current.set(deviceId, event);
        // A retaining consumer keeps its rows through a temporary read failure, the same rule as the
        // single-device hook; refusals, expired budgets and real evictions still clear them.
        if ((event.status === 'error' && !(retainDisplaySnapshot && isTemporaryCatalogFailure(event.error)))
          || (event.status === 'loading' && !event.retainDisplaySnapshot)) {
          displayRef.current.delete(deviceId);
        }
        if (event.status === 'error') errorsRef.current.set(deviceId, event.error);
        else errorsRef.current.delete(deviceId);
        bump();
      }),
    );
    for (const deviceId of ids) {
      if (getCachedDeviceProviders(deviceId)) continue;
      staleIdleRef.current.delete(deviceId);
      // 结果(含失败)经上面的订阅事件回来;这里只负责发起。
      void prefetchDeviceProviders(deviceId).finally(bump);
    }
    return () => {
      cancelled = true;
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [idsKey, retainDisplaySnapshot]);

  // 快照随订阅事件(version)与设备集合(idsKey)重建,两者不变时引用稳定。
  return useMemo(() => {
    void version;
    const result = new Map<string, DeviceProvidersSnapshot>();
    if (!idsKey) return result;
    for (const deviceId of idsKey.split('\n')) {
      const cached = getCachedDeviceProviders(deviceId);
      const retained = retainDisplaySnapshot
        ? getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true })
        : null;
      if (cached && retainDisplaySnapshot) displayRef.current.set(deviceId, cached);
      const display = cached ?? (retainDisplaySnapshot ? (retained ?? displayRef.current.get(deviceId)) : undefined);
      const failure = cached ? null : (errorsRef.current.get(deviceId) ?? null);
      // Rows retained through a temporary failure are shown as the bounded snapshot they are, not as
      // a failed source (no red mark, no greyed favorites).
      const retainedThroughFailure = !cached && !!display && isTemporaryCatalogFailure(failure);
      const retainedIdle = !cached && !!display && staleIdleRef.current.has(deviceId);
      const error = retainedThroughFailure ? null : failure;
      result.set(deviceId, {
        providers: display?.providers ?? [],
        ...(!cached && display ? { retained: true as const } : {}),
        ...(display?.modelVisibilityOverrides !== undefined
          ? { modelVisibilityOverrides: display.modelVisibilityOverrides }
          : {}),
        loading: !cached && !retainedThroughFailure && !retainedIdle && error === null,
        error,
      });
    }
    return result;
  }, [idsKey, version, retainDisplaySnapshot]);
}
