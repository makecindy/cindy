import { z } from 'zod';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import * as iconDisk from './composerPluginIconDiskCache';

export const COMPOSER_ICON_REF_RE = iconDisk.COMPOSER_ICON_REF_RE;
export const MAX_COMPOSER_KNOWN_ICONS = iconDisk.MAX_COMPOSER_KNOWN_ICONS;

export const composerPluginListSchema = z.array(z.object({
  manifest: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    command: z.string().min(1).max(32).regex(/^\S+$/u).optional(),
    tools: z.array(z.object({
      name: z.string(),
      description: z.string(),
      parameters: z.record(z.string(), z.unknown()).optional(),
    })).optional(),
  }),
  enabled: z.boolean(),
  namespace: z.string().min(1).nullable().optional(),
  instanceKey: z.string().min(1).max(167).optional(),
  iconDataUrl: z.string().optional(),
  iconRef: z.string().regex(COMPOSER_ICON_REF_RE).optional(),
}));
export type ComposerPlugin = z.infer<typeof composerPluginListSchema>[number];

export interface ComposerPluginListOptions {
  iconRefs: 1;
  knownIcons?: string[];
  omitIcons?: true;
}

export type ComposerPluginCatalogInvalidationEvent =
  | { kind: 'invalidate'; deviceId?: string }
  | { kind: 'evict'; deviceId: string }
  | { kind: 'clear-all' };

export function isComposerPluginCatalogUnsupportedError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code !== 'IPC_ERROR') {
    return code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
  }
  const message = (error instanceof Error ? error.message : typeof error === 'string' ? error : '')
    .replace(/^Error invoking remote method '[^']+': Error:\s*/, '')
    .trim();
  return /^(?:\[)?(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED(?:\])?(?:\s|$)/.test(message);
}

export function isComposerPluginInvalidParamsError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code !== 'IPC_ERROR') {
    return code === 'INVALID_PARAMS';
  }
  const message = (error instanceof Error ? error.message : typeof error === 'string' ? error : '')
    .replace(/^Error invoking remote method '[^']+': Error:\s*/, '')
    .trim();
  return /^(?:\[)?INVALID_PARAMS(?:\])?(?:\s|:|$)/.test(message);
}

export const MAX_CACHED_COMPOSER_ICONS = 256;
export const MAX_CACHED_COMPOSER_ICON_BYTES = 8 * 1024 * 1024;
export const COMPOSER_COMMAND_CACHE_TTL_MS = 60_000;
const MAX_CACHED_COMMAND_CATALOGS = 16;
const MAX_LEGACY_OPTIONS_DEVICES = 64;

interface CachedComposerIcon {
  deviceId: string;
  ref: string;
  dataUrl: string;
  bytes: number;
}

interface CachedComposerCommandCatalog {
  deviceId: string;
  plugins: ComposerPlugin[];
  cachedAt: number;
}

const cachedIcons = new Map<string, CachedComposerIcon>();
let cachedIconBytes = 0;
const iconRefsByDevice = new Map<string, Set<string>>();
const cachedCommandCatalogs = new Map<string, CachedComposerCommandCatalog>();
const deviceCatalogScopes = new Map<string, { revision: number }>();
const MAX_TRACKED_CATALOG_SCOPES = 256;
const legacyOptionsDevices = new Set<string>();
const hydratedIconDevices = new Set<string>();
const hydratingIconDevices = new Map<string, Promise<void>>();
const evictEpochByDevice = new Map<string, number>();
const catalogInvalidationListeners = new Set<(event: ComposerPluginCatalogInvalidationEvent) => void>();
let cacheOwnerKey = '';
let observedDiskClearAllEpoch = iconDisk.getComposerIconDiskClearAllEpoch();

function ownerScopeKey(owner: MobileAuthOwnerGeneration): string {
  return JSON.stringify([owner.accountKey, owner.generation]);
}

const persistOwnerKey = (owner: MobileAuthOwnerGeneration): string | null =>
  owner.switching === true ? null : owner.accountKey.trim() || null;

function syncDiskClearEpoch(): void {
  const epoch = iconDisk.getComposerIconDiskClearAllEpoch();
  if (observedDiskClearAllEpoch !== epoch) {
    observedDiskClearAllEpoch = epoch;
    hydratedIconDevices.clear();
    hydratingIconDevices.clear();
  }
}

function notifyCatalogInvalidation(event: ComposerPluginCatalogInvalidationEvent): void {
  for (const listener of catalogInvalidationListeners) {
    try { listener(event); } catch {}
  }
}

export function subscribeComposerPluginCatalogInvalidation(
  listener: (event: ComposerPluginCatalogInvalidationEvent) => void,
): () => void {
  catalogInvalidationListeners.add(listener);
  return () => { catalogInvalidationListeners.delete(listener); };
}

function ensureOwnerScope(owner: MobileAuthOwnerGeneration): boolean {
  if (!isMobileAuthOwnerCurrent(owner)) return false;
  const key = ownerScopeKey(owner);
  if (cacheOwnerKey !== key) {
    clearComposerPluginCache();
    cacheOwnerKey = key;
  }
  return true;
}

function iconCacheKey(deviceId: string, ref: string): string {
  return JSON.stringify([deviceId, ref]);
}

function commandCacheKey(deviceId: string, workingDir: string | undefined): string {
  return JSON.stringify([deviceId, workingDir ?? '']);
}

function deleteCachedIconByKey(key: string): void {
  const existing = cachedIcons.get(key);
  if (!existing) return;
  cachedIcons.delete(key);
  cachedIconBytes = Math.max(0, cachedIconBytes - existing.bytes);
  const refs = iconRefsByDevice.get(existing.deviceId);
  if (refs) {
    refs.delete(existing.ref);
    if (refs.size === 0) iconRefsByDevice.delete(existing.deviceId);
  }
}

function rememberComposerIcon(deviceId: string, ref: string, dataUrl: string): void {
  const bytes = dataUrl.length;
  if (bytes > MAX_CACHED_COMPOSER_ICON_BYTES) return;
  const key = iconCacheKey(deviceId, ref);
  if (cachedIcons.has(key)) deleteCachedIconByKey(key);
  while (
    cachedIcons.size >= MAX_CACHED_COMPOSER_ICONS ||
    (cachedIcons.size > 0 && cachedIconBytes + bytes > MAX_CACHED_COMPOSER_ICON_BYTES)
  ) {
    deleteCachedIconByKey(cachedIcons.keys().next().value!);
  }
  cachedIcons.set(key, { deviceId, ref, dataUrl, bytes });
  cachedIconBytes += bytes;
  let refs = iconRefsByDevice.get(deviceId);
  if (!refs) {
    refs = new Set();
    iconRefsByDevice.set(deviceId, refs);
  }
  refs.add(ref);
}

function readCachedComposerIcon(deviceId: string, ref: string): string | undefined {
  const key = iconCacheKey(deviceId, ref);
  const entry = cachedIcons.get(key);
  if (!entry) return undefined;
  cachedIcons.delete(key);
  cachedIcons.set(key, entry);
  return entry.dataUrl;
}

export function needsComposerPluginIconHydration(deviceId: string, owner: MobileAuthOwnerGeneration): boolean {
  syncDiskClearEpoch();
  return ensureOwnerScope(owner) && Boolean(persistOwnerKey(owner)) && !hydratedIconDevices.has(deviceId);
}

export function hydrateComposerPluginIcons(deviceId: string, owner: MobileAuthOwnerGeneration): Promise<void> {
  syncDiskClearEpoch();
  if (!ensureOwnerScope(owner) || hydratedIconDevices.has(deviceId)) return Promise.resolve();
  const ownerKey = persistOwnerKey(owner);
  if (!ownerKey) { hydratedIconDevices.add(deviceId); return Promise.resolve(); }
  const trimmedDeviceId = deviceId.trim();
  const hydrateKey = JSON.stringify([cacheOwnerKey, deviceId]);
  const existing = hydratingIconDevices.get(hydrateKey);
  if (existing) return existing;
  const startEvictEpoch = evictEpochByDevice.get(trimmedDeviceId) ?? 0;
  const startClearEpoch = iconDisk.getComposerIconDiskClearAllEpoch();
  const task = iconDisk.readOwnerComposerIconsFromDisk(ownerKey)
    .then((data) => {
      if (!ensureOwnerScope(owner) || (evictEpochByDevice.get(trimmedDeviceId) ?? 0) !== startEvictEpoch || iconDisk.getComposerIconDiskClearAllEpoch() !== startClearEpoch) return;
      for (const ref of data.deviceRefs[trimmedDeviceId] ?? []) {
        const entry = data.icons[ref];
        if (entry && !cachedIcons.has(iconCacheKey(deviceId, ref))) rememberComposerIcon(deviceId, ref, entry.dataUrl);
      }
      hydratedIconDevices.add(deviceId);
    })
    .catch(() => { if (ensureOwnerScope(owner)) hydratedIconDevices.add(deviceId); })
    .finally(() => { if (hydratingIconDevices.get(hydrateKey) === task) hydratingIconDevices.delete(hydrateKey); });
  hydratingIconDevices.set(hydrateKey, task);
  return task;
}

export function prepareComposerPluginListRequest(
  deviceId: string,
  owner: MobileAuthOwnerGeneration,
  opts?: { omitIcons?: boolean },
): { options: ComposerPluginListOptions; knownIconSnapshot: ReadonlyMap<string, string> } {
  const knownIconSnapshot = new Map<string, string>();
  if (ensureOwnerScope(owner)) {
    for (const ref of iconRefsByDevice.get(deviceId) ?? []) {
      if (knownIconSnapshot.size >= MAX_COMPOSER_KNOWN_ICONS) break;
      const cached = cachedIcons.get(iconCacheKey(deviceId, ref));
      if (cached) knownIconSnapshot.set(ref, cached.dataUrl);
    }
  }
  const options: ComposerPluginListOptions = {
    iconRefs: 1,
    ...(knownIconSnapshot.size ? { knownIcons: [...knownIconSnapshot.keys()] } : {}),
    ...(opts?.omitIcons ? { omitIcons: true as const } : {}),
  };
  return { options, knownIconSnapshot };
}

export function resolveComposerPluginIcons(
  deviceId: string,
  plugins: ComposerPlugin[],
  owner: MobileAuthOwnerGeneration,
  knownIconSnapshot?: ReadonlyMap<string, string>,
  opts?: { persist?: boolean },
): ComposerPlugin[] {
  if (!ensureOwnerScope(owner)) return plugins;
  const refs: string[] = [];
  const newIcons: Record<string, string> = {};
  const resolved = plugins.map((entry) => {
    if (!entry.iconRef) return entry;
    refs.push(entry.iconRef);
    if (entry.iconDataUrl) {
      rememberComposerIcon(deviceId, entry.iconRef, entry.iconDataUrl);
      newIcons[entry.iconRef] = entry.iconDataUrl;
      return entry;
    }
    const cached = readCachedComposerIcon(deviceId, entry.iconRef) ?? knownIconSnapshot?.get(entry.iconRef);
    if (!cached) return entry;
    newIcons[entry.iconRef] = cached;
    return { ...entry, iconDataUrl: cached };
  });
  if (opts?.persist !== false) {
    const ownerKey = persistOwnerKey(owner);
    const trimmedDeviceId = deviceId.trim();
    if (ownerKey && trimmedDeviceId) {
      const startEvictEpoch = evictEpochByDevice.get(trimmedDeviceId) ?? 0;
      iconDisk.enqueuePersistComposerIconsToDisk({
        ownerKey, deviceId: trimmedDeviceId, refs, newIcons,
        isStillValid: () => isMobileAuthOwnerCurrent(owner) && (evictEpochByDevice.get(trimmedDeviceId) ?? 0) === startEvictEpoch,
      });
    }
  }
  return resolved;
}

export function captureComposerPluginCatalogScope(deviceId: string) {
  const scope = deviceCatalogScopes.get(deviceId) ?? { revision: 0 };
  deviceCatalogScopes.delete(deviceId);
  deviceCatalogScopes.set(deviceId, scope);
  if (deviceCatalogScopes.size > MAX_TRACKED_CATALOG_SCOPES) {
    deviceCatalogScopes.delete(deviceCatalogScopes.keys().next().value!);
  }
  const revision = scope.revision;
  const isConnectionCurrent = () => deviceCatalogScopes.get(deviceId) === scope;
  return {
    isConnectionCurrent,
    isCatalogCurrent: () => isConnectionCurrent() && scope.revision === revision,
  };
}

export function readCachedComposerPluginCommands(
  deviceId: string,
  workingDir: string | undefined,
  owner: MobileAuthOwnerGeneration,
): ComposerPlugin[] | null {
  if (!ensureOwnerScope(owner)) return null;
  const key = commandCacheKey(deviceId, workingDir);
  const entry = cachedCommandCatalogs.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt >= COMPOSER_COMMAND_CACHE_TTL_MS) {
    cachedCommandCatalogs.delete(key);
    return null;
  }
  cachedCommandCatalogs.delete(key);
  cachedCommandCatalogs.set(key, entry);
  return entry.plugins;
}

export function rememberComposerPluginCommands(
  deviceId: string,
  workingDir: string | undefined,
  plugins: ComposerPlugin[],
  owner: MobileAuthOwnerGeneration,
): void {
  if (!ensureOwnerScope(owner)) return;
  const key = commandCacheKey(deviceId, workingDir);
  const metadataOnly: ComposerPlugin[] = plugins.map(({ iconDataUrl: _icon, ...rest }) => rest);
  cachedCommandCatalogs.delete(key);
  cachedCommandCatalogs.set(key, {
    deviceId,
    plugins: metadataOnly,
    cachedAt: Date.now(),
  });
  while (cachedCommandCatalogs.size > MAX_CACHED_COMMAND_CATALOGS) {
    cachedCommandCatalogs.delete(cachedCommandCatalogs.keys().next().value!);
  }
}

export function isLegacyComposerPluginDevice(
  deviceId: string,
  owner: MobileAuthOwnerGeneration,
): boolean {
  return ensureOwnerScope(owner) && legacyOptionsDevices.has(deviceId);
}

export function markLegacyComposerPluginDevice(
  deviceId: string,
  owner: MobileAuthOwnerGeneration,
): void {
  if (!ensureOwnerScope(owner)) return;
  legacyOptionsDevices.delete(deviceId);
  legacyOptionsDevices.add(deviceId);
  while (legacyOptionsDevices.size > MAX_LEGACY_OPTIONS_DEVICES) {
    legacyOptionsDevices.delete(legacyOptionsDevices.values().next().value!);
  }
}

function clearCommandCatalogsForDevice(deviceId?: string): void {
  if (deviceId === undefined) {
    cachedCommandCatalogs.clear();
    for (const scope of deviceCatalogScopes.values()) scope.revision += 1;
    return;
  }
  const scope = deviceCatalogScopes.get(deviceId);
  if (scope) scope.revision += 1;
  for (const [key, entry] of [...cachedCommandCatalogs.entries()]) {
    if (entry.deviceId === deviceId) cachedCommandCatalogs.delete(key);
  }
}

export function invalidateComposerPluginCatalogCache(deviceId?: string): void {
  clearCommandCatalogsForDevice(deviceId);
  notifyCatalogInvalidation({ kind: 'invalidate', deviceId });
}

export function resetComposerPluginConnection(deviceId: string): void {
  clearCommandCatalogsForDevice(deviceId);
  deviceCatalogScopes.delete(deviceId);
  legacyOptionsDevices.delete(deviceId);
}

export function evictComposerPluginCacheForDevice(deviceId: string): void {
  const trimmed = deviceId.trim();
  const nextEvict = (evictEpochByDevice.get(trimmed) ?? 0) + 1;
  evictEpochByDevice.delete(trimmed);
  evictEpochByDevice.set(trimmed, nextEvict);
  while (evictEpochByDevice.size > MAX_TRACKED_CATALOG_SCOPES) evictEpochByDevice.delete(evictEpochByDevice.keys().next().value!);
  resetComposerPluginConnection(deviceId);
  hydratedIconDevices.delete(deviceId);
  const refs = iconRefsByDevice.get(deviceId);
  if (refs) {
    for (const ref of [...refs]) {
      deleteCachedIconByKey(iconCacheKey(deviceId, ref));
    }
  }
  notifyCatalogInvalidation({ kind: 'evict', deviceId });
  const ownerKey = persistOwnerKey(getMobileAuthOwner());
  if (ownerKey) iconDisk.enqueueEvictComposerIconDeviceFromDisk(ownerKey, deviceId);
}

export function clearComposerPluginCache(): void {
  cachedIcons.clear();
  cachedIconBytes = 0;
  iconRefsByDevice.clear();
  cachedCommandCatalogs.clear();
  deviceCatalogScopes.clear();
  legacyOptionsDevices.clear();
  hydratedIconDevices.clear();
  hydratingIconDevices.clear();
  iconDisk.resetLoadedComposerIconDiskCache();
  notifyCatalogInvalidation({ kind: 'clear-all' });
}

let lastActiveAccountKey = persistOwnerKey(getMobileAuthOwner());
subscribeMobileAuthOwner?.(() => {
  const prevAccountKey = lastActiveAccountKey;
  const nextOwner = getMobileAuthOwner();
  const nextAccountKey = persistOwnerKey(nextOwner);
  clearComposerPluginCache();
  cacheOwnerKey = ownerScopeKey(nextOwner);
  lastActiveAccountKey = nextAccountKey;
  if (prevAccountKey && prevAccountKey !== nextAccountKey) iconDisk.enqueueDeleteComposerIconOwnerFromDisk(prevAccountKey);
});
