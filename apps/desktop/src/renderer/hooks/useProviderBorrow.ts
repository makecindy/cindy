import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { useMemo } from 'react';

import { sameRunLocationProvider, remoteInvocationModels, type ProviderView } from '@cindy/model-providers';

import { useControllableDevices } from '@/hooks/useControllableDevices';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import {
  effectiveRunLocation,
  RUN_LOCATION_LOCAL,
  type RunLocationCandidate,
} from '@/lib/providerRunLocation';

export interface BorrowedProviderCatalog {
  provider: ProviderView;
  modelVisibilityOverrides?: Record<string, boolean>;
  loading: boolean;
}

export function useProviderBorrow(provider: ProviderView | null | undefined) {
  const devices = useControllableDevices();
  const visibility = useRemoteProviderDisable();
  const catalogs = useDevicesProviders(
    provider ? devices.map((device) => device.deviceId) : [],
    { retainDisplaySnapshot: true },
  );
  const candidates: RunLocationCandidate[] = !provider || provider.suspended || provider.agents.length === 0
    ? []
    : devices.flatMap((device) => {
      const offered = catalogs.get(device.deviceId)?.providers.find((entry) => entry.connected && !entry.suspended
        && entry.remoteInvocationEnabled === true && !(entry as { group?: unknown }).group
        && !visibility.isDisabled(device.deviceId, entry.id) && sameRunLocationProvider(provider, entry));
      return offered?.connected && !offered.suspended && offered.remoteInvocationEnabled === true
        ? [{ deviceId: device.deviceId, name: device.name, providerId: offered.id }]
        : [];
    });
  const location = provider
    ? effectiveRunLocation(provider as ProviderView & { runLocation?: string }, candidates)
    : RUN_LOCATION_LOCAL;
  const borrowed = location !== RUN_LOCATION_LOCAL
    ? candidates.find((candidate) => candidate.deviceId === location) ?? null
    : null;
  const borrowedSnapshot = borrowed ? catalogs.get(borrowed.deviceId) : undefined;
  const offered = borrowedSnapshot?.providers.find((entry) => entry.id === borrowed?.providerId);
  const overrides = borrowedSnapshot?.modelVisibilityOverrides;
  const loading = borrowedSnapshot?.loading ?? false;
  const borrowedCatalog = useMemo<BorrowedProviderCatalog | null>(
    () => offered
      ? {
          provider: remoteInvocationModels(offered),
          ...(overrides !== undefined ? { modelVisibilityOverrides: overrides } : {}),
          loading,
        }
      : null,
    [offered, overrides, loading],
  );
  return { candidates, location, borrowed, borrowedCatalog, routeProviderId: candidates.find(candidate => candidate.deviceId === location)?.providerId ?? provider?.id };
}
