import type { FileContent } from '../hooks/useFileContent';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

interface CachedText {
  kind: 'text';
  content: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  notUtf8?: boolean;
  resolvedPath?: string;
  byteSize: number;
}

const MAX_ITEMS = 8;
const MAX_BYTES = 16 * 1024 * 1024;

const cache = new Map<string, CachedText>();
let totalBytes = 0;

subscribeDataOwnerGeneration(() => {
  cache.clear();
  totalBytes = 0;
});

export function fileContentScope(workdir: string, remoteHostId: string | null, deviceId: string | null): string {
  if (deviceId) return `dev:${deviceId}|${workdir}`;
  if (remoteHostId) return `ssh:${remoteHostId}|${workdir}`;
  return workdir;
}

function makeKey(workdir: string, relPath: string): string {
  return `${workdir}|${relPath}`;
}

export function getCachedFileContent(
  workdir: string,
  relPath: string,
): FileContent | null {
  const key = makeKey(workdir, relPath);
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return {
    kind: 'text',
    content: hit.content,
    relPath: hit.relPath,
    size: hit.size,
    mtimeMs: hit.mtimeMs,
    truncated: hit.truncated,
    notUtf8: hit.notUtf8,
    resolvedPath: hit.resolvedPath,
  };
}

export function setCachedFileContent(
  workdir: string,
  data: {
    content: string;
    relPath: string;
    size: number;
    mtimeMs: number;
    truncated: boolean;
    notUtf8?: boolean;
    resolvedPath?: string;
  },
): void {
  const key = makeKey(workdir, data.relPath);
  const prev = cache.get(key);
  if (prev) {
    totalBytes -= prev.byteSize;
    cache.delete(key);
  }
  const byteSize = data.content.length * 2;
  const entry: CachedText = {
    kind: 'text',
    content: data.content,
    relPath: data.relPath,
    size: data.size,
    mtimeMs: data.mtimeMs,
    truncated: data.truncated,
    notUtf8: data.notUtf8,
    resolvedPath: data.resolvedPath,
    byteSize,
  };
  cache.set(key, entry);
  totalBytes += byteSize;
  evictIfNeeded();
}

export function invalidateCachedFile(workdir: string, relPath: string): void {
  const key = makeKey(workdir, relPath);
  for (const [candidate, entry] of cache) {
    if (candidate === key || candidate.startsWith(`${key}/`)) {
      totalBytes -= entry.byteSize;
      cache.delete(candidate);
    }
  }
}

export function invalidateWorkdirCache(workdir: string): void {
  const prefix = `${workdir}|`;
  for (const [key, entry] of cache) {
    if (key.startsWith(prefix)) {
      totalBytes -= entry.byteSize;
      cache.delete(key);
    }
  }
}

function evictIfNeeded(): void {
  while (cache.size > MAX_ITEMS) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const entry = cache.get(oldestKey);
    if (entry) totalBytes -= entry.byteSize;
    cache.delete(oldestKey);
  }
  while (totalBytes > MAX_BYTES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const entry = cache.get(oldestKey);
    if (!entry) break;
    totalBytes -= entry.byteSize;
    cache.delete(oldestKey);
  }
}
