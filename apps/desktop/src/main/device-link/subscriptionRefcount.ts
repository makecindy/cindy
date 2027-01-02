interface Registration {
  generation: number;
  token: symbol;
}

export interface WindowGoneSubscriptionBatch {
  readonly deviceId: string;
  readonly topics: string[];
  readonly generation: number;
  readonly token: symbol;
}

const registry = new Map<string, Map<string, Map<number, Registration>>>();
const windowGenerations = new Map<number, number>();
interface RetiredBatchState {
  batch: WindowGoneSubscriptionBatch;
  cleanupByTopic: Map<string, symbol>;
  handoffs: Map<string, Set<symbol>>;
}

const retiredBatches = new Map<symbol, RetiredBatchState>();

function currentGeneration(windowId: number): number {
  return windowGenerations.get(windowId) ?? 0;
}

export function getWindowGeneration(windowId: number): number {
  return currentGeneration(windowId);
}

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
  const entry = { generation: currentGeneration(windowId), token: registration };
  for (const t of topics) {
    let owners = byTopic.get(t);
    if (!owners) {
      owners = new Map();
      byTopic.set(t, owners);
    }
    owners.set(windowId, entry);
    for (const state of retiredBatches.values()) {
      if (state.batch.deviceId !== deviceId || !state.cleanupByTopic.has(t)) continue;
      let handoffs = state.handoffs.get(t);
      if (!handoffs) {
        handoffs = new Set();
        state.handoffs.set(t, handoffs);
      }
      handoffs.add(registration);
    }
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
    if (expectedRegistration !== undefined && owners?.get(windowId)?.token !== expectedRegistration) continue;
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

export function recordWindowGone(windowId: number): WindowGoneSubscriptionBatch[] {
  const generation = currentGeneration(windowId);
  windowGenerations.set(windowId, generation + 1);
  const out: WindowGoneSubscriptionBatch[] = [];
  for (const [deviceId, byTopic] of registry) {
    const zeroed: string[] = [];
    for (const [t, set] of byTopic) {
      if (set.delete(windowId) && set.size === 0) {
        byTopic.delete(t);
        zeroed.push(t);
      }
    }
    if (zeroed.length > 0) {
      const token = Symbol();
      const batch = { deviceId, topics: zeroed, generation, token };
      retiredBatches.set(token, {
        batch,
        cleanupByTopic: new Map(zeroed.map(topic => [topic, token])),
        handoffs: new Map(),
      });
      out.push(batch);
    }
    if (byTopic.size === 0) registry.delete(deviceId);
  }
  return out;
}

export function isWindowRegistrationCurrent(
  windowId: number,
  deviceId: string,
  topics: readonly string[],
  generation: number,
  registration: symbol,
): boolean {
  if (currentGeneration(windowId) !== generation) return false;
  const byTopic = registry.get(deviceId);
  return topics.every((topic) => {
    const owner = byTopic?.get(topic)?.get(windowId);
    return owner?.generation === generation && owner.token === registration;
  });
}

export function topicsStillUnsubscribable(batch: WindowGoneSubscriptionBatch): string[] {
  const state = retiredBatches.get(batch.token);
  if (!state) return [];
  const byTopic = registry.get(batch.deviceId);
  return [...state.cleanupByTopic.keys()].filter((topic) =>
    (byTopic?.get(topic)?.size ?? 0) === 0 && (state.handoffs.get(topic)?.size ?? 0) === 0,
  );
}

export function claimRetiredCleanup(batch: WindowGoneSubscriptionBatch): () => string[] {
  const state = retiredBatches.get(batch.token);
  if (!state) return () => [];
  const cleanup = Symbol();
  for (const topic of topicsStillUnsubscribable(batch)) state.cleanupByTopic.set(topic, cleanup);
  return () => topicsStillUnsubscribable(batch).filter(topic => state.cleanupByTopic.get(topic) === cleanup);
}

export function settleRetiredBatch(
  batch: WindowGoneSubscriptionBatch,
  topics: readonly string[] = batch.topics,
): void {
  const state = retiredBatches.get(batch.token);
  if (!state) return;
  for (const topic of topics) state.cleanupByTopic.delete(topic);
  if (state.cleanupByTopic.size === 0) retiredBatches.delete(batch.token);
}

export function settleRetiredCleanup(
  windowId: number,
  deviceId: string,
  topics: readonly string[],
  registration: symbol,
  succeeded: boolean,
): WindowGoneSubscriptionBatch[] {
  const touched = new Set<symbol>();
  for (const [token, state] of retiredBatches) {
    if (state.batch.deviceId !== deviceId) continue;
    for (const topic of topics) {
      const handoffs = state.handoffs.get(topic);
      if (!handoffs?.delete(registration)) continue;
      if (handoffs.size === 0) state.handoffs.delete(topic);
      if (succeeded && registry.get(deviceId)?.get(topic)?.get(windowId)?.token === registration) {
        state.cleanupByTopic.delete(topic);
      } else {
        touched.add(token);
      }
    }
    if (state.cleanupByTopic.size === 0) retiredBatches.delete(token);
  }
  return [...touched]
    .map((token) => retiredBatches.get(token)?.batch)
    .filter((batch): batch is WindowGoneSubscriptionBatch => batch !== undefined)
    .filter((batch) => topicsStillUnsubscribable(batch).length > 0);
}

export function resetAll(): void {
  registry.clear();
  windowGenerations.clear();
  retiredBatches.clear();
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
  retiredBatchCount(): number {
    return retiredBatches.size;
  },
};
