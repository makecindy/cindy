import { createLogger } from '../logger';
import { removeRemote } from './mediaTransfer.desktop';
import { entries, keyOf, setLocalCap, STREAM_TTL_MS, type StreamEntry } from './remoteMediaMemoryCore.js';
export { recordLocal, clearLocalEntries, remoteMediaMemoryCounters, sweepIdleLocalEntries, lookup,
  type RemoteMediaEntry, type LocalEntry, type StreamEntry } from './remoteMediaMemoryCore.js';

const log = createLogger('device-link:remoteMediaCache');
let maxStreamEntries = 256;

export function recordStream(
  deviceId: string,
  origUrl: string,
  ossKey: string,
  mimeType: string,
  size: number,
): StreamEntry {
  const entry: StreamEntry = { kind: 'stream', ossKey, mimeType, size, lastAccess: nowMs(), inFlight: 0 };
  entries.set(keyOf(deviceId, origUrl), entry);
  evictStreamsIfNeeded();
  return entry;
}

export function evictEntry(deviceId: string, origUrl: string, expectedOssKey?: string): boolean {
  const k = keyOf(deviceId, origUrl);
  const e = entries.get(k);
  if (!e) return true;
  if (e.kind === 'stream' && e.inFlight > 0) return false;
  if (expectedOssKey !== undefined && !(e.kind === 'stream' && e.ossKey === expectedOssKey)) {
    return false;
  }
  entries.delete(k);
  if (e.kind === 'stream') void removeRemote(e.ossKey);
  return true;
}

export function retainStream(entry: StreamEntry): void {
  entry.inFlight += 1;
}

export function releaseStream(entry: StreamEntry): void {
  if (entry.inFlight > 0) entry.inFlight -= 1;
  entry.lastAccess = nowMs();
}

function evictStreamsIfNeeded(): void {
  let total = 0;
  const evictable: Array<[string, StreamEntry]> = [];
  for (const [k, e] of entries) {
    if (e.kind !== 'stream') continue;
    total += 1;
    if (e.inFlight === 0) evictable.push([k, e]);
  }
  if (total <= maxStreamEntries) return;
  evictable.sort((a, b) => a[1].lastAccess - b[1].lastAccess);
  const overflow = total - maxStreamEntries;
  for (let i = 0; i < overflow && i < evictable.length; i++) {
    const [k, e] = evictable[i];
    entries.delete(k);
    void removeRemote(e.ossKey);
    log.debug(`evicted stream entry (count cap) ossKey=${e.ossKey}`);
  }
}

export async function sweepIdleStreams(now: number = nowMs()): Promise<void> {
  for (const [k, e] of [...entries]) {
    if (e.kind === 'stream' && e.inFlight === 0 && now - e.lastAccess > STREAM_TTL_MS) {
      entries.delete(k);
      await removeRemote(e.ossKey);
      log.debug(`swept idle stream ossKey=${e.ossKey}`);
    }
  }
}

function nowMs(): number {
  return Date.now();
}

export function __resetForTests(): void {
  entries.clear();
  setLocalCap(256 * 1024 * 1024);
  maxStreamEntries = 256;
}

export const __testing = {
  keyOf,
  STREAM_TTL_MS,
  entries,
  setLocalCap,
  setMaxStreamEntries: (n: number) => {
    maxStreamEntries = n;
  },
};
