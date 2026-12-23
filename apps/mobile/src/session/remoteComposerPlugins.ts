import { z } from 'zod';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from './mobileColdStartCache';
import { utf8ByteLength } from './utf8ByteLength';
import type { File } from 'expo-file-system';

export const COMPOSER_ICON_REF_RE = /^[0-9a-f]{32}$/;
export const MAX_COMPOSER_KNOWN_ICONS = 512;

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
let cacheOwnerKey = '';

const MAX_DISK_ICON_BYTES = 1024 * 1024;
const diskIconSchema = z.object({
  deviceId: z.string().min(1).max(512),
  ref: z.string().regex(COMPOSER_ICON_REF_RE),
  dataUrl: z.string().max(MAX_DISK_ICON_BYTES)
    .regex(/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/),
});
const diskCacheSchema = z.object({
  accountKey: z.string(),
  relayKey: z.string(),
  icons: z.array(diskIconSchema).max(MAX_CACHED_COMPOSER_ICONS),
});

let diskQueue = Promise.resolve();
let hydration: Promise<void> | undefined;
let hydrated = false;
let diskFile: File | undefined;
let cacheEpoch = 0;

function queueDiskOperation(operation: (file: File) => Promise<void>): Promise<void> {
  diskQueue = diskQueue.then(async () => {
    const { File, Paths } = await import('expo-file-system');
    await operation(new File(Paths.cache, 'composer-plugin-icons.v1.json'));
  }).catch(() => {
    // Disk cache failures leave the in-memory cache available.
  });
  return diskQueue;
}

async function readDiskCache(file: File) {
  if (!file.exists) return null;
  try {
    if (file.size <= MAX_CACHED_COMPOSER_ICON_BYTES) {
      const parsed = diskCacheSchema.safeParse(JSON.parse(await file.text()));
      if (parsed.success) return parsed.data;
    }
  } catch {
    // A partial write can leave invalid JSON.
  }
  file.delete();
  return null;
}

export function hydrateComposerPluginIcons(owner: MobileAuthOwnerGeneration): Promise<void> | undefined {
  if (!ensureOwnerScope(owner) || !owner.accountKey || hydrated) return;
  if (hydration) return hydration;
  const epoch = cacheEpoch;
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  hydration = queueDiskOperation(async (file) => {
    if (epoch !== cacheEpoch) return;
    const cached = await readDiskCache(file);
    if (epoch !== cacheEpoch) return;
    if (cached?.accountKey === owner.accountKey && cached.relayKey === relayKey) {
      for (const { deviceId, ref, dataUrl } of cached.icons) {
        rememberComposerIcon(deviceId, ref, dataUrl);
      }
    } else if (cached) {
      file.delete();
    }
    diskFile = file;
  }).then(() => {
    if (epoch === cacheEpoch) hydrated = true;
  });
  return hydration;
}

function persistComposerIcons(owner: MobileAuthOwnerGeneration): void {
  if (!diskFile || !owner.accountKey) return;
  const scope = JSON.stringify({
    accountKey: owner.accountKey,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
  });
  const prefix = scope.slice(0, -1) + ',"icons":[';
  let remaining = MAX_CACHED_COMPOSER_ICON_BYTES - utf8ByteLength(prefix) - 2;
  const icons: string[] = [];
  for (const { deviceId, ref, dataUrl } of [...cachedIcons.values()].reverse()) {
    const icon = { deviceId, ref, dataUrl };
    if (!diskIconSchema.safeParse(icon).success) continue;
    const text = JSON.stringify(icon);
    remaining -= utf8ByteLength(text) + (icons.length ? 1 : 0);
    if (remaining < 0) break;
    icons.push(text);
  }
  try {
    if (icons.length) {
      diskFile.write(prefix + icons.reverse().join(',') + ']}');
    } else if (diskFile.exists) {
      diskFile.delete();
    }
  } catch {
    // An unavailable cache directory only affects the next cold start.
  }
}

function ownerScopeKey(owner: MobileAuthOwnerGeneration): string {
  return JSON.stringify([
    owner.accountKey,
    owner.generation,
    coldStartRelayKey(getActiveSelfHostedRelay()),
    getSelfHostedRelayRouteGeneration(),
  ]);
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
): ComposerPlugin[] {
  if (!ensureOwnerScope(owner)) return plugins;
  let iconsChanged = false;
  const resolved = plugins.map((entry) => {
    if (!entry.iconRef) return entry;
    if (entry.iconDataUrl) {
      iconsChanged ||= cachedIcons.get(iconCacheKey(deviceId, entry.iconRef))?.dataUrl !== entry.iconDataUrl;
      rememberComposerIcon(deviceId, entry.iconRef, entry.iconDataUrl);
      return entry;
    }
    const cached = readCachedComposerIcon(deviceId, entry.iconRef) ?? knownIconSnapshot?.get(entry.iconRef);
    return cached ? { ...entry, iconDataUrl: cached } : entry;
  });
  if (iconsChanged) persistComposerIcons(owner);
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

export function invalidateComposerPluginCatalogCache(deviceId?: string): void {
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

export function resetComposerPluginConnection(deviceId: string): void {
  invalidateComposerPluginCatalogCache(deviceId);
  deviceCatalogScopes.delete(deviceId);
  legacyOptionsDevices.delete(deviceId);
}

export function evictComposerPluginCacheForDevice(deviceId: string): void {
  resetComposerPluginConnection(deviceId);
  const owner = getMobileAuthOwner();
  const removeIcons = () => {
    const refs = iconRefsByDevice.get(deviceId);
    if (!refs) return;
    for (const ref of refs) {
      deleteCachedIconByKey(iconCacheKey(deviceId, ref));
    }
    persistComposerIcons(owner);
  };
  if (hydrated) {
    removeIcons();
    return;
  }
  const pending = hydrateComposerPluginIcons(owner);
  if (pending) {
    const epoch = cacheEpoch;
    hydration = pending.then(() => {
      if (epoch === cacheEpoch) removeIcons();
    });
  } else {
    removeIcons();
  }
}

export function clearComposerPluginCache(): void {
  cacheEpoch += 1;
  hydrated = false;
  hydration = undefined;
  diskFile = undefined;
  cachedIcons.clear();
  cachedIconBytes = 0;
  iconRefsByDevice.clear();
  cachedCommandCatalogs.clear();
  deviceCatalogScopes.clear();
  legacyOptionsDevices.clear();
}

let activeAccountKey = getMobileAuthOwner().accountKey;
let activeRelayKey = coldStartRelayKey(getActiveSelfHostedRelay());

subscribeMobileAuthOwner?.(() => {
  if (activeAccountKey) {
    void queueDiskOperation(async (file) => {
      if (file.exists) file.delete();
    });
  }
  const owner = getMobileAuthOwner();
  activeAccountKey = owner.accountKey;
  clearComposerPluginCache();
  cacheOwnerKey = ownerScopeKey(owner);
});

subscribeSelfHostedRelayRoute?.(() => {
  const previousRelayKey = activeRelayKey;
  activeRelayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  if (previousRelayKey !== activeRelayKey) {
    void queueDiskOperation(async (file) => {
      // Initial relay restoration can arrive after the account is restored.
      if ((await readDiskCache(file))?.relayKey === previousRelayKey) file.delete();
    });
  }
  clearComposerPluginCache();
  cacheOwnerKey = ownerScopeKey(getMobileAuthOwner());
});
