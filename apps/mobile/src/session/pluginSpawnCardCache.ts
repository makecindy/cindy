const MAX_SPAWN_CARD_CACHE_ENTRIES = 256;

const entries = new Map<string, { connectionEpoch: number; ids: string[] }>();

export function peekSpawnCallIds(binding: string, connectionEpoch: number): string[] | undefined {
  const entry = entries.get(binding);
  if (!entry || entry.connectionEpoch !== connectionEpoch) return undefined;
  return entry.ids;
}

export function rememberSpawnCallIds(binding: string, connectionEpoch: number, ids: readonly string[]): void {
  entries.delete(binding);
  entries.set(binding, { connectionEpoch, ids: [...ids] });
  for (const oldest of [...entries.keys()]) {
    if (entries.size <= MAX_SPAWN_CARD_CACHE_ENTRIES) break;
    entries.delete(oldest);
  }
}

function isDeviceBinding(binding: string, deviceId: string): boolean {
  try {
    const parsed: unknown = JSON.parse(binding);
    return !Array.isArray(parsed) || parsed[1] === deviceId;
  } catch {
    return true;
  }
}

export function forgetSpawnCallIds(deviceId?: string): void {
  for (const binding of [...entries.keys()]) {
    if (deviceId === undefined || isDeviceBinding(binding, deviceId)) entries.delete(binding);
  }
}

export function clearSpawnCallIds(): void {
  entries.clear();
}
