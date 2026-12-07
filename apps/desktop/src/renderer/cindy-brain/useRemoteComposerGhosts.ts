import { useCallback, useEffect, useRef, useState } from 'react';
import {
  GHOST_COMPOSER_LIST_CHANNEL,
  ghostComposerListSchema,
  MAX_COMPOSER_KNOWN_ICONS,
  type GhostComposerEntry,
  type GhostComposerListOptions,
} from '../../shared/ghostComposer';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import {
  isSharedTaskPeer,
  PLUGIN_COLLECTION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
} from '@cindy/device-link';

const EMPTY: GhostComposerEntry[] = [];

/**
 * The remote catalog used to carry every plugin icon inline (~1 MB) on every read.
 * New hosts tag each icon (`iconRef`) and skip the icons this controller reports
 * holding, so after the first read a catalog is a few KB; old hosts ignore the
 * request option and keep sending icons inline, which are used as before.
 * Icons are content-tagged, so a cached copy never goes stale.
 */
const MAX_CACHED_ICONS = 256;
let iconOwnerId: string | null = null;
const iconsByRef = new Map<string, string>();
/** Icon tags each host's latest catalog referenced; reported back as already held. */
const iconRefsByDevice = new Map<string, string[]>();
/** Devices whose persisted plugin icon cache has been hydrated for the current account. */
const hydratedIconDevices = new Set<string>();
const hydratingIconDevices = new Map<string, Promise<void>>();

function ensureIconOwnerScope(ownerId: string | null): void {
  if (iconOwnerId === ownerId) return;
  iconOwnerId = ownerId;
  iconsByRef.clear();
  iconRefsByDevice.clear();
  hydratedIconDevices.clear();
  hydratingIconDevices.clear();
}

function rememberIcon(ref: string, dataUrl: string): void {
  iconsByRef.delete(ref);
  iconsByRef.set(ref, dataUrl);
  while (iconsByRef.size > MAX_CACHED_ICONS) iconsByRef.delete(iconsByRef.keys().next().value!);
}

async function hydratePersistedIcons(deviceId: string): Promise<void> {
  const owner = getDataOwnerGeneration();
  ensureIconOwnerScope(owner.dataOwnerId);
  if (hydratedIconDevices.has(deviceId)) return;
  const getter = window.electronAPI?.deviceLink?.mirrorCache?.getPluginIcons;
  if (typeof getter !== 'function') {
    hydratedIconDevices.add(deviceId);
    return;
  }
  const existing = hydratingIconDevices.get(deviceId);
  if (existing) return existing;
  const task = Promise.resolve(getter(deviceId))
    .then((saved) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      ensureIconOwnerScope(owner.dataOwnerId);
      if (saved && typeof saved === 'object') {
        const savedIcons = saved.icons && typeof saved.icons === 'object' ? saved.icons : {};
        for (const [ref, dataUrl] of Object.entries(savedIcons)) {
          if (typeof dataUrl === 'string' && dataUrl) rememberIcon(ref, dataUrl);
        }
        if (Array.isArray(saved.refs) && saved.refs.length > 0 && !iconRefsByDevice.has(deviceId)) {
          iconRefsByDevice.set(
            deviceId,
            saved.refs.filter((ref): ref is string => typeof ref === 'string' && iconsByRef.has(ref)),
          );
        }
      }
      hydratedIconDevices.add(deviceId);
    })
    .catch(() => {
      if (isDataOwnerGenerationCurrent(owner)) hydratedIconDevices.add(deviceId);
    })
    .finally(() => {
      if (hydratingIconDevices.get(deviceId) === task) hydratingIconDevices.delete(deviceId);
    });
  hydratingIconDevices.set(deviceId, task);
  return task;
}

function catalogOptions(deviceId: string): GhostComposerListOptions {
  const knownIcons = (iconRefsByDevice.get(deviceId) ?? [])
    .filter((ref) => iconsByRef.has(ref))
    .slice(0, MAX_COMPOSER_KNOWN_ICONS);
  return { iconRefs: 1, ...(knownIcons.length ? { knownIcons } : {}) };
}

/** Fills omitted icons from the cache; an icon the host could not fit stays generic. */
function resolveCatalogIcons(deviceId: string, ghosts: GhostComposerEntry[]): GhostComposerEntry[] {
  const refs: string[] = [];
  const newlyReceived: Record<string, string> = {};
  const resolved = ghosts.map((entry) => {
    if (!entry.iconRef) return entry;
    refs.push(entry.iconRef);
    if (entry.iconDataUrl) {
      rememberIcon(entry.iconRef, entry.iconDataUrl);
      newlyReceived[entry.iconRef] = entry.iconDataUrl;
      return entry;
    }
    const cached = iconsByRef.get(entry.iconRef);
    return cached ? { ...entry, iconDataUrl: cached } : entry;
  });
  const uniqueRefs = [...new Set(refs)];
  iconRefsByDevice.set(deviceId, uniqueRefs);
  const putter = window.electronAPI?.deviceLink?.mirrorCache?.putPluginIcons;
  if (typeof putter === 'function' && (uniqueRefs.length > 0 || Object.keys(newlyReceived).length > 0)) {
    void Promise.resolve(putter(deviceId, uniqueRefs, newlyReceived)).catch(() => undefined);
  }
  return resolved;
}

export function __resetRemoteComposerGhostsCacheForTests(): void {
  iconOwnerId = null;
  iconsByRef.clear();
  iconRefsByDevice.clear();
  hydratedIconDevices.clear();
  hydratingIconDevices.clear();
  catalogs.clear();
  inflight.clear();
  deviceGenerations.clear();
}

/**
 * Every remote composer mount used to read the catalog again (twice: the mount and
 * its first "connected" epoch).
 * Composers share one copy per device and directory. Mounting reuses a copy younger
 * than CATALOG_REUSE_MS; opening the menu or reconnecting re-reads one older than
 * CATALOG_SOFT_REFRESH_MS; a host plugin change ("plugins" push) or a retry always
 * re-reads.
 */
const CATALOG_REUSE_MS = 5 * 60_000;
const CATALOG_SOFT_REFRESH_MS = 60_000;
const MAX_CACHED_CATALOGS = 8;

const catalogs = new Map<string, { ghosts: GhostComposerEntry[]; at: number }>();
const inflight = new Map<string, { generation: number; request: Promise<GhostComposerEntry[]> }>();
/** Bumped by a host plugin change; reads started before it neither return nor cache. */
const deviceGenerations = new Map<string, number>();
const invalidationListeners = new Set<(deviceId: string) => void>();
let invalidationInstalled = false;
const STALE_CATALOG = new Error('Stale remote plugin catalog');

/**
 * One listener for the cache's lifetime, not per composer: a copy kept after its
 * composer unmounted must still be dropped when that computer's plugins change.
 */
function ensureInvalidationListener(): void {
  if (invalidationInstalled) return;
  const subscribe = window.electronAPI.deviceLink.onRemotePush;
  if (!subscribe) return;
  invalidationInstalled = true;
  subscribe((push, stamp) => {
    if (
      push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL ||
      !isDeviceLinkRemotePushCurrent(push, stamp) ||
      (push.payload as { collectionId?: unknown } | null)?.collectionId !== PLUGIN_COLLECTION
    )
      return;
    deviceGenerations.set(push.deviceId, (deviceGenerations.get(push.deviceId) ?? 0) + 1);
    // Every directory's copy for this device is stale.
    for (const cachedKey of [...catalogs.keys()]) {
      if ((JSON.parse(cachedKey) as unknown[])[2] === push.deviceId) catalogs.delete(cachedKey);
    }
    for (const listener of invalidationListeners) listener(push.deviceId);
  });
}

function loadCatalog(key: string, deviceId: string, workingDir: string | null | undefined) {
  const generation = deviceGenerations.get(deviceId) ?? 0;
  const pending = inflight.get(key);
  if (pending?.generation === generation) return pending.request;
  const capturedOwner = getDataOwnerGeneration();
  ensureIconOwnerScope(capturedOwner.dataOwnerId);
  const invokeCatalog = () =>
    window.electronAPI.deviceLink.invoke(deviceId, GHOST_COMPOSER_LIST_CHANNEL, [
      workingDir ?? '',
      catalogOptions(deviceId),
    ]);
  const hasPersistedGetter =
    typeof window.electronAPI?.deviceLink?.mirrorCache?.getPluginIcons === 'function' &&
    !hydratedIconDevices.has(deviceId);
  const rawPromise = hasPersistedGetter
    ? hydratePersistedIcons(deviceId).then(() => {
        if (!isDataOwnerGenerationCurrent(capturedOwner)) return [];
        if ((deviceGenerations.get(deviceId) ?? 0) !== generation) throw STALE_CATALOG;
        return invokeCatalog();
      })
    : invokeCatalog();
  const request = rawPromise
    .then((raw) => {
      const result = ghostComposerListSchema.safeParse(raw);
      if (!result.success) throw new Error('Invalid remote plugin catalog');
      // A plugin change after this read started: a newer read replaces it.
      if ((deviceGenerations.get(deviceId) ?? 0) !== generation) throw STALE_CATALOG;
      if (!isDataOwnerGenerationCurrent(capturedOwner)) return result.data;
      ensureIconOwnerScope(capturedOwner.dataOwnerId);
      const ghosts = resolveCatalogIcons(deviceId, result.data);
      catalogs.delete(key);
      catalogs.set(key, { ghosts, at: Date.now() });
      while (catalogs.size > MAX_CACHED_CATALOGS) catalogs.delete(catalogs.keys().next().value!);
      return ghosts;
    })
    .finally(() => {
      if (inflight.get(key)?.request === request) inflight.delete(key);
    });
  inflight.set(key, { generation, request });
  return request;
}

/** Async device/workdir-scoped catalog; opening the menu never awaits this read. */
export function useRemoteComposerGhosts(
  deviceId: string | null | undefined,
  workingDir: string | null | undefined,
  menuOpen: boolean,
  reconnectEpoch: number,
) {
  const owner = getDataOwnerGeneration();
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, workingDir ?? '']);
  const currentKey = useRef(key);
  currentKey.current = key;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    ghosts: GhostComposerEntry[];
    failed: boolean;
  }>();
  // `force` re-reads regardless of age (retry, host plugin change); otherwise a menu
  // open only re-reads a copy older than CATALOG_SOFT_REFRESH_MS.
  const [refresh, setRefresh] = useState({ count: 0, force: false });
  const reload = useCallback(() => setRefresh((value) => ({ count: value.count + 1, force: true })), []);

  const wasMenuOpen = useRef(menuOpen);
  useEffect(() => {
    if (menuOpen && !wasMenuOpen.current) {
      setRefresh((value) => ({ count: value.count + 1, force: false }));
    }
    wasMenuOpen.current = menuOpen;
  }, [menuOpen]);

  useEffect(() => {
    if (!deviceId || isSharedTaskPeer(deviceId)) return undefined;
    ensureInvalidationListener();
    const listener = (changed: string) => {
      if (changed === deviceId) reload();
    };
    invalidationListeners.add(listener);
    return () => {
      invalidationListeners.delete(listener);
    };
  }, [deviceId, reload]);

  const lastKey = useRef<string | null>(null);
  const handledRefresh = useRef(0);
  useEffect(() => {
    if (!deviceId || isSharedTaskPeer(deviceId)) return;
    let cancelled = false;
    const capturedOwner = getDataOwnerGeneration();
    const current = () =>
      !cancelled && currentKey.current === key && isDataOwnerGenerationCurrent(capturedOwner);
    const mounted = lastKey.current !== key;
    lastKey.current = key;
    const force = refresh.force && handledRefresh.current !== refresh.count;
    handledRefresh.current = refresh.count;
    const cached = catalogs.get(key);
    if (cached) setSnapshot({ key, ghosts: cached.ghosts, failed: false });
    const age = cached ? Date.now() - cached.at : Infinity;
    const fresh = !force && age < (mounted ? CATALOG_REUSE_MS : CATALOG_SOFT_REFRESH_MS);
    if (fresh) return;
    void loadCatalog(key, deviceId, workingDir)
      .then((ghosts) => {
        if (current()) setSnapshot({ key, ghosts, failed: false });
      })
      .catch((error: unknown) => {
        // The plugin change that made it stale already started a fresh read.
        if (error === STALE_CATALOG) return;
        // Old hosts may reject the channel. Never substitute the controller's catalog.
        if (current()) setSnapshot({ key, ghosts: EMPTY, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [deviceId, workingDir, key, reconnectEpoch, refresh]);

  return {
    ghosts: snapshot?.key === key ? snapshot.ghosts : (catalogs.get(key)?.ghosts ?? EMPTY),
    failed: snapshot?.key === key && snapshot.failed,
    reload,
  };
}
