import { effectiveRunLocation, RUN_LOCATION_LOCAL, sameRunLocationProvider, type ProviderView } from '@cindy/model-providers';

export { effectiveRunLocation, RUN_LOCATION_LOCAL };

export interface RunLocationCandidate {
  deviceId: string;
  name: string;
  providerId: string;
}

export function runLocationCandidates(
  provider: ProviderView | null | undefined,
  devices: readonly { deviceId: string; name: string }[],
  providersOf: (deviceId: string) => readonly ProviderView[] | undefined,
  isDisabled: (deviceId: string, providerId: string) => boolean,
): RunLocationCandidate[] {
  if (!provider || provider.suspended || provider.agents.length === 0) return [];
  return devices.flatMap((device) => {
    const offered = providersOf(device.deviceId)?.find((entry) => entry.connected && !entry.suspended
      && entry.remoteInvocationEnabled === true && !(entry as { group?: unknown }).group
      && !isDisabled(device.deviceId, entry.id) && sameRunLocationProvider(provider, entry));
    return offered ? [{ deviceId: device.deviceId, name: device.name, providerId: offered.id }] : [];
  });
}

export interface RunLocationProvider {
  connected?: boolean;
  suspended?: boolean;
  runLocation?: string;
}
