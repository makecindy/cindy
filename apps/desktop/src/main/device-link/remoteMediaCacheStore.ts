import { remoteMediaTraffic } from './remoteMediaDrainCore.js';
import { createHash } from 'node:crypto';

import { createLogger } from '../logger';
import { removeRemote } from './mediaTransfer.desktop';
import { activeOwnerScopeKey } from '../appSessionState';

const log = createLogger('device-link:remoteMediaCache');

let localCapBytes = 256 * 1024 * 1024;
const STREAM_TTL_MS = 30 * 60 * 1000;
let maxStreamEntries = 256;

export interface LocalEntry {
  kind: 'local';
  bytes: Buffer;
  mimeType: string;
  size: number;
  lastAccess: number;
}
export interface StreamEntry {
  kind: 'stream';
  ossKey: string;
  mimeType: string;
  size: number;
  lastAccess: number;
  inFlight: number;
}
export type RemoteMediaEntry = LocalEntry | StreamEntry;

const entries = new Map<string, RemoteMediaEntry>();

function keyOf(deviceId: string, origUrl: string): string {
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
  localCapBytes = 256 * 1024 * 1024;
  maxStreamEntries = 256;
}

export const __testing = {
  keyOf,
  STREAM_TTL_MS,
  entries,
  setLocalCap: (n: number) => {
    localCapBytes = n;
  },
  setMaxStreamEntries: (n: number) => {
    maxStreamEntries = n;
  },
};
