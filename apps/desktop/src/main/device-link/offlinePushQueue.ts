export interface OfflinePushQueueItem {
  channel: string;
  payload: unknown;
  topic: string;
  requiresOrcaWorkerActivity?: true;
  ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number };
}

interface QueuedPush extends OfflinePushQueueItem {
  queuedAt: number;
  bytes: number;
}

export interface OfflinePushQueueOptions {
  maxItems?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
  estimateBytes?: (item: OfflinePushQueueItem) => number;
}

export interface OfflinePushQueue {
  enqueue(deviceId: string, item: OfflinePushQueueItem): void;
  drain(deviceId: string, topics?: readonly string[]): OfflinePushQueueItem[];
  snapshot(deviceId: string): OfflinePushQueueItem[];
  clear(deviceId?: string): void;
  size(deviceId: string): number;
}

const DEFAULT_MAX_ITEMS = 128;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const LEGACY_TOPIC = '*';
const STATE_COALESCE_CHANNELS: ReadonlySet<string> = new Set([
  'maker:status-changed',
  'maker:input:projection',
  'maker:goal:status-changed',
]);

function defaultEstimateBytes(item: OfflinePushQueueItem): number {
  try {
    return Buffer.byteLength(JSON.stringify(item), 'utf8');
  } catch {
    return 0;
  }
}

interface DevicePushBucket {
  items: QueuedPush[];
  totalBytes: number;
}

export function createOfflinePushQueue(options: OfflinePushQueueOptions = {}): OfflinePushQueue {
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const autoSweep = options.now === undefined || options.now === Date.now;
  const estimateBytes = options.estimateBytes ?? defaultEstimateBytes;
  const byDevice = new Map<string, DevicePushBucket>();
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSweepTimer = (): void => {
    if (sweepTimer !== null) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
  };

  const pruneBucket = (deviceId: string, cutoff: number): DevicePushBucket | undefined => {
    const bucket = byDevice.get(deviceId);
    if (!bucket) return undefined;
    const { items } = bucket;
    let dropCount = 0;
    let droppedBytes = 0;
    while (dropCount < items.length && items[dropCount]!.queuedAt < cutoff) {
      droppedBytes += items[dropCount]!.bytes;
      dropCount += 1;
    }
    if (dropCount > 0) {
      items.splice(0, dropCount);
      bucket.totalBytes = Math.max(0, bucket.totalBytes - droppedBytes);
    }
    if (items.length === 0) {
      byDevice.delete(deviceId);
      return undefined;
    }
    return bucket;
  };

  const scheduleSweep = (): void => {
    clearSweepTimer();
    if (!autoSweep || byDevice.size === 0 || ttlMs <= 0 || !Number.isFinite(ttlMs)) return;
    let earliestQueuedAt = Infinity;
    for (const bucket of byDevice.values()) {
      const head = bucket.items[0];
      if (head && head.queuedAt < earliestQueuedAt) earliestQueuedAt = head.queuedAt;
    }
    if (!Number.isFinite(earliestQueuedAt)) return;
    const delayMs = Math.max(1, earliestQueuedAt + ttlMs - now() + 1);
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      const cutoff = now() - ttlMs;
      for (const deviceId of [...byDevice.keys()]) pruneBucket(deviceId, cutoff);
      scheduleSweep();
    }, delayMs);
    (sweepTimer as { unref?: () => void }).unref?.();
  };

  const prune = (deviceId: string): DevicePushBucket | undefined => {
    const bucket = pruneBucket(deviceId, now() - ttlMs);
    if (!bucket && byDevice.size === 0) clearSweepTimer();
    return bucket;
  };

  return {
    enqueue(deviceId, item): void {
      const bytes = Math.max(0, estimateBytes(item));
      if (!deviceId || !item.topic || bytes === 0 || bytes > maxBytes) return;
      const currentNow = now();
      const cutoff = currentNow - ttlMs;
      let bucket = pruneBucket(deviceId, cutoff);
      if (!bucket) {
        bucket = { items: [], totalBytes: 0 };
        byDevice.set(deviceId, bucket);
      }
      const queue = bucket.items;
      if (STATE_COALESCE_CHANNELS.has(item.channel)) {
        const sessionId = typeof item.payload === 'object' && item.payload !== null
          ? (item.payload as { sessionId?: unknown }).sessionId
          : undefined;
        if (typeof sessionId === 'string' && sessionId) {
          const duplicateIndex = queue.findIndex((queued) => {
            if (
              queued.channel !== item.channel
              || queued.topic !== item.topic
              || typeof queued.payload !== 'object'
              || queued.payload === null
            ) return false;
            return (queued.payload as { sessionId?: unknown }).sessionId === sessionId;
          });
          if (duplicateIndex >= 0) {
            bucket.totalBytes -= queue[duplicateIndex]!.bytes;
            queue.splice(duplicateIndex, 1);
          }
        }
      }
      queue.push({ ...item, queuedAt: currentNow, bytes });
      bucket.totalBytes += bytes;
      while (queue.length > maxItems || bucket.totalBytes > maxBytes) {
        bucket.totalBytes -= queue.shift()?.bytes ?? 0;
      }
      if (queue.length === 0) byDevice.delete(deviceId);
      if (byDevice.size === 0) clearSweepTimer();
      else if (sweepTimer === null) scheduleSweep();
    },
    drain(deviceId, topics): OfflinePushQueueItem[] {
      const bucket = prune(deviceId);
      if (!bucket) return [];
      const queue = bucket.items;
      if (!topics || topics.includes(LEGACY_TOPIC)) {
        byDevice.delete(deviceId);
        if (byDevice.size === 0) clearSweepTimer();
        else scheduleSweep();
        return queue.map(({ channel, payload, topic, ownerStamp, requiresOrcaWorkerActivity }) => ({
          channel,
          payload,
          topic,
          ...(requiresOrcaWorkerActivity ? { requiresOrcaWorkerActivity } : {}),
          ...(ownerStamp ? { ownerStamp } : {}),
        }));
      }
      const allowed = new Set(topics);
      const selected: QueuedPush[] = [];
      const remaining: QueuedPush[] = [];
      let remainingBytes = 0;
      for (const entry of queue) {
        if (allowed.has(entry.topic)) selected.push(entry);
        else {
          remaining.push(entry);
          remainingBytes += entry.bytes;
        }
      }
      if (remaining.length > 0) {
        bucket.items = remaining;
        bucket.totalBytes = remainingBytes;
      } else {
        byDevice.delete(deviceId);
      }
      if (byDevice.size === 0) clearSweepTimer();
      else scheduleSweep();
      return selected.map(({ channel, payload, topic, ownerStamp, requiresOrcaWorkerActivity }) => ({
        channel,
        payload,
        topic,
        ...(requiresOrcaWorkerActivity ? { requiresOrcaWorkerActivity } : {}),
        ...(ownerStamp ? { ownerStamp } : {}),
      }));
    },
    snapshot(deviceId): OfflinePushQueueItem[] {
      const bucket = prune(deviceId);
      if (!bucket) return [];
      return bucket.items.map(({ channel, payload, topic, ownerStamp, requiresOrcaWorkerActivity }) => ({
        channel,
        payload,
        topic,
        ...(requiresOrcaWorkerActivity ? { requiresOrcaWorkerActivity } : {}),
        ...(ownerStamp ? { ownerStamp } : {}),
      }));
    },
    clear(deviceId): void {
      if (deviceId) byDevice.delete(deviceId);
      else byDevice.clear();
      if (byDevice.size === 0) clearSweepTimer();
      else scheduleSweep();
    },
    size(deviceId): number {
      return prune(deviceId)?.items.length ?? 0;
    },
  };
}
