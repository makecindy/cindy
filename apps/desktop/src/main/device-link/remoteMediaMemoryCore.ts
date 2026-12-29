import { remoteMediaTraffic } from './remoteMediaDrainCore.js';
import { createHash } from 'node:crypto';

import { createLogger } from '../logger';
import { activeOwnerScopeKey } from '../appSessionState';

const log = createLogger('device-link:remoteMediaCache');

let localCapBytes = 256 * 1024 * 1024;
export const STREAM_TTL_MS = 30 * 60 * 1000;

export interface LocalEntry {
  kind: 'local';
  bytes: Buffer;
  mimeType: string;
  size: number;
  lastAccess: number;
}
export interface StreamEntry {
  kind: 'stream';
  version?: string;
  ossKey: string;
  mimeType: string;
  size: number;
  lastAccess: number;
  inFlight: number;
}
export type RemoteMediaEntry = LocalEntry | StreamEntry;

export const entries = new Map<string, RemoteMediaEntry>();

export function keyOf(deviceId: string, origUrl: string): string {
  return createHash('sha256').update(`${activeOwnerScopeKey()}\0${deviceId}\0${origUrl}`).digest('hex');
}

export function remoteMediaMemoryCounters() {
  const buffers = new Set<ArrayBufferLike>();
  let remoteMediaPayloadBytes = 0;
  let remoteMediaBackingBytes = 0;
  let remoteMediaLocalEntries = 0;
  for (const entry of entries.values()) {
    if (entry.kind !== 'local') continue;
    remoteMediaLocalEntries++;
    remoteMediaPayloadBytes += entry.bytes.byteLength;
    const backing = entry.bytes.buffer;
    if (buffers.has(backing)) continue;
    buffers.add(backing);
    remoteMediaBackingBytes += backing.byteLength;
  }
  return { remoteMediaLocalEntries, remoteMediaPayloadBytes, remoteMediaBackingBytes };
}

export function clearLocalEntries() {
  for (const [key, entry] of entries) if (entry.kind === 'local') entries.delete(key);
  const owner = activeOwnerScopeKey();
  return () => {
    if (activeOwnerScopeKey() !== owner || remoteMediaMemoryCounters().remoteMediaLocalEntries !== 0)
      throw new Error('REMOTE_MEDIA_CACHE_CHANGED');
  };
}

export function lookup(deviceId: string, origUrl: string): RemoteMediaEntry | undefined {
  const e = entries.get(keyOf(deviceId, origUrl));
  if (e) e.lastAccess = nowMs();
  return e;
}

export function recordLocal(
  deviceId: string,
  origUrl: string,
  bytes: Buffer,
  mimeType: string,
): LocalEntry {
  remoteMediaTraffic.capture()();
  const entry: LocalEntry = {
    kind: 'local',
    bytes,
    mimeType,
    size: bytes.byteLength,
    lastAccess: nowMs(),
  };
  entries.set(keyOf(deviceId, origUrl), entry);
  evictLocalIfNeeded();
  return entry;
}

function evictLocalIfNeeded(): void {
  let total = 0;
  const locals: Array<[string, LocalEntry]> = [];
  for (const [k, e] of entries) {
    if (e.kind === 'local') {
      total += e.size;
      locals.push([k, e]);
    }
  }
  if (total <= localCapBytes) return;
  locals.sort((a, b) => a[1].lastAccess - b[1].lastAccess);
  for (const [k, e] of locals) {
    if (total <= localCapBytes) break;
    entries.delete(k);
    total -= e.size;
    log.debug(`evicted local entry size=${e.size}`);
  }
}

export function sweepIdleLocalEntries(now: number = nowMs()): void {
  for (const [key, entry] of entries) {
    if (entry.kind === 'local' && now - entry.lastAccess > STREAM_TTL_MS) entries.delete(key);
  }
}

function nowMs(): number {
  return Date.now();
}

export function setLocalCap(n: number) { localCapBytes = n; }
