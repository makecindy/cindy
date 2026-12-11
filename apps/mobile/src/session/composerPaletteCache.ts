import type { MobileAtResourceItem, MobileSlashCommand } from '@/device-link/mobileMakerTransport';

export interface CachedAtResourceScan {
  items: readonly MobileAtResourceItem[];
  truncated: boolean;
}

export const AT_RESOURCE_SCAN_TTL_MS = 60 * 1000;
export const AT_RESOURCE_QUERY_DEBOUNCE_MS = 300;

interface AtCacheEntry {
  result: CachedAtResourceScan;
  cachedAtMs: number;
}

const atScanCache = new Map<string, AtCacheEntry>();
const slashCache = new Map<string, readonly MobileSlashCommand[]>();

const KEY_SEPARATOR = '\u0000';

export function buildComposerPaletteCacheKey(
  deviceId: string,
  agentKind: string,
  workingDir: string,
  sessionId?: string,
): string {
  return [deviceId, agentKind, workingDir, sessionId ?? ''].join(KEY_SEPARATOR);
}

export function readAtResourceScanCache(
  key: string,
  now = Date.now(),
): { result: CachedAtResourceScan; fresh: boolean } | null {
  const entry = atScanCache.get(key);
  if (!entry) return null;
  return { result: entry.result, fresh: now - entry.cachedAtMs < AT_RESOURCE_SCAN_TTL_MS };
}

export function writeAtResourceScanCache(
  key: string,
  result: CachedAtResourceScan,
  now = Date.now(),
): void {
  atScanCache.set(key, { result, cachedAtMs: now });
}

export function readSlashCommandCache(key: string): readonly MobileSlashCommand[] | null {
  return slashCache.get(key) ?? null;
}

export function writeSlashCommandCache(key: string, commands: readonly MobileSlashCommand[]): void {
  slashCache.set(key, commands);
}

export function evictComposerPaletteCacheForDevice(deviceId: string): void {
  const prefix = `${deviceId}${KEY_SEPARATOR}`;
  for (const key of atScanCache.keys()) {
    if (key.startsWith(prefix)) atScanCache.delete(key);
  }
  for (const key of slashCache.keys()) {
    if (key.startsWith(prefix)) slashCache.delete(key);
  }
}

export function resetComposerPaletteCache(): void {
  atScanCache.clear();
  slashCache.clear();
}
