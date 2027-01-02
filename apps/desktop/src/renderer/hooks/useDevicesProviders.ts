import { useEffect, useMemo, useRef, useState } from 'react';

import { isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';
import {
  getCachedDeviceProviders,
  prefetchDeviceProviders,
  subscribeDeviceProviders,
  type DeviceProvidersPayload,
} from './useDeviceProviders';

export interface DeviceProvidersSnapshot extends Pick<DeviceProvidersPayload, 'providers' | 'providerContinuity' | 'modelVisibilityOverrides'> {
  retained?: true;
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
        if ((event.status === 'error' && (event.clearDisplay || !(retainDisplaySnapshot && isTemporaryCatalogFailure(event.error))))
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
      void prefetchDeviceProviders(deviceId).finally(bump);
    }
    return () => {
      cancelled = true;
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [idsKey, retainDisplaySnapshot]);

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
      const retainedThroughFailure = !cached && !!display && isTemporaryCatalogFailure(failure);
      const retainedIdle = !cached && !!display && staleIdleRef.current.has(deviceId);
      const error = retainedThroughFailure ? null : failure;
      result.set(deviceId, {
        providers: display?.providers ?? [],
        ...(display?.providerContinuity ? { providerContinuity: display.providerContinuity } : {}),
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
