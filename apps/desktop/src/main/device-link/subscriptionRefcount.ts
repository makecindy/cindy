const registry = new Map<string, Map<string, Map<number, symbol>>>();

export function recordSubscribe(
  windowId: number,
  deviceId: string,
  topics: readonly string[],
  registration: symbol = Symbol(),
): string[] {
  let byTopic = registry.get(deviceId);
  if (!byTopic) {
    byTopic = new Map();
    registry.set(deviceId, byTopic);
  }
  const forwarded = new Set<string>();
  for (const t of topics) {
    let owners = byTopic.get(t);
    if (!owners) {
      owners = new Map();
      byTopic.set(t, owners);
    }
    owners.set(windowId, registration);
    forwarded.add(t);
  }
  return [...forwarded];
}

export function recordUnsubscribe(
  windowId: number,
  deviceId: string,
  topics: readonly string[],
  expectedRegistration?: symbol,
): string[] {
  const byTopic = registry.get(deviceId);
  const zeroed: string[] = [];
  for (const t of topics) {
    const owners = byTopic?.get(t);
    if (expectedRegistration !== undefined && owners?.get(windowId) !== expectedRegistration) continue;
    if (owners) {
      owners.delete(windowId);
      if (owners.size === 0) {
        byTopic!.delete(t);
        zeroed.push(t);
      }
    } else {
      zeroed.push(t);
    }
  }
  if (byTopic && byTopic.size === 0) registry.delete(deviceId);
  return zeroed;
}

export function recordWindowGone(windowId: number): Array<{ deviceId: string; topics: string[] }> {
  const out: Array<{ deviceId: string; topics: string[] }> = [];
  for (const [deviceId, byTopic] of registry) {
    const zeroed: string[] = [];
    for (const [t, set] of byTopic) {
      if (set.delete(windowId) && set.size === 0) {
        byTopic.delete(t);
        zeroed.push(t);
      }
    }
    if (zeroed.length > 0) out.push({ deviceId, topics: zeroed });
    if (byTopic.size === 0) registry.delete(deviceId);
  }
  return out;
}

export function resetAll(): void {
  registry.clear();
}

export function resetDevice(deviceId: string): void {
  registry.delete(deviceId);
}

export function snapshotSubscriptions(deviceId?: string): Array<{ deviceId: string; topics: string[] }> {
  const out: Array<{ deviceId: string; topics: string[] }> = [];
  for (const [id, byTopic] of registry) {
    if (deviceId && id !== deviceId) continue;
    const topics = [...byTopic.keys()];
    if (topics.length > 0) out.push({ deviceId: id, topics });
  }
  return out;
}

export const __testing = {
  reset: resetAll,
  refCount(deviceId: string, topic: string): number {
    return registry.get(deviceId)?.get(topic)?.size ?? 0;
  },
  snapshotSubscriptions,
};
