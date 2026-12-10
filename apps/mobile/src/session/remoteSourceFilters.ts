export function remoteFilterId(deviceId: string, providerId: string): string {
  return `remote:${JSON.stringify([deviceId, providerId])}`;
}

export function groupSourceFilters<T extends { id: string; routeBlock?: true; remote?: { deviceId: string; deviceName: string } }>(
  filters: readonly T[],
): { pinned: T[]; routes: T[]; local: T[]; devices: { deviceId: string; name: string; filters: T[] }[] } {
  const pinned: T[] = [];
  const routes: T[] = [];
  const local: T[] = [];
  const devices: { deviceId: string; name: string; filters: T[] }[] = [];
  for (const filter of filters) {
    const remote = filter.remote;
    if (!remote) {
      (filter.routeBlock ? routes : filter.id === 'all' || filter.id === 'favorites' ? pinned : local).push(filter);
      continue;
    }
    const device = devices.find((item) => item.deviceId === remote.deviceId);
    if (device) device.filters.push(filter);
    else devices.push({ deviceId: remote.deviceId, name: remote.deviceName, filters: [filter] });
  }
  return { pinned, routes, local, devices };
}
