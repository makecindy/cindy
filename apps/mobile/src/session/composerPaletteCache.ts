import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { MobileAtResourceItem, MobileSlashCommand } from '@/device-link/mobileMakerTransport';
import { subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';

export interface CachedAtResourceScan {
  items: readonly MobileAtResourceItem[];
  truncated: boolean;
}

export const AT_RESOURCE_SCAN_TTL_MS = 60 * 1000;
export const SLASH_COMMAND_CACHE_TTL_MS = 30 * 1000;
export const AT_RESOURCE_QUERY_DEBOUNCE_MS = 300;

interface AtCacheEntry {
  result: CachedAtResourceScan;
  cachedAtMs: number;
}

interface SlashCacheEntry {
  commands: readonly MobileSlashCommand[];
  cachedAtMs: number;
}

const atScanCache = new Map<string, AtCacheEntry>();
const slashCache = new Map<string, SlashCacheEntry>();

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

const MAX_PALETTE_CACHE_ENTRIES = 32;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_PALETTE_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function writeAtResourceScanCache(
  key: string,
  result: CachedAtResourceScan,
  now = Date.now(),
): void {
  setBounded(atScanCache, key, { result, cachedAtMs: now });
}

export function readSlashCommandCache(key: string): readonly MobileSlashCommand[] | null {
  return slashCache.get(key)?.commands ?? null;
}

export function readSlashCommandCacheEntry(
  key: string,
  now = Date.now(),
): { commands: readonly MobileSlashCommand[]; fresh: boolean } | null {
  const entry = slashCache.get(key);
  if (!entry) return null;
  return { commands: entry.commands, fresh: now - entry.cachedAtMs < SLASH_COMMAND_CACHE_TTL_MS };
}

export function writeSlashCommandCache(
  key: string,
  commands: readonly MobileSlashCommand[],
  now = Date.now(),
): void {
  setBounded(slashCache, key, { commands, cachedAtMs: now });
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

subscribeMobileAuthOwner(() => {
  resetComposerPaletteCache();
});

subscribeSelfHostedRelayRoute(() => {
  resetComposerPaletteCache();
});
