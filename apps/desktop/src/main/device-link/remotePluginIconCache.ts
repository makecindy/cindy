import { COMPOSER_ICON_REF_RE, MAX_COMPOSER_KNOWN_ICONS } from '../../shared/ghostComposer.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export const REMOTE_PLUGIN_ICON_MAX_REFS = 256;
export const REMOTE_PLUGIN_ICON_MAX_DATA_URL_CHARS = 160_000;
export const REMOTE_PLUGIN_ICON_MAX_TOTAL_CHARS = 3 * 1024 * 1024;
export const REMOTE_PLUGIN_ICON_MAX_DEVICES = 32;
export const REMOTE_PLUGIN_ICON_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

const ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

export interface StoredPluginIconEntry {
  dataUrl: string;
  lastUsedAt: number;
}

export interface RemotePluginIconCacheData {
  icons: Record<string, StoredPluginIconEntry>;
  deviceRefs: Record<string, string[]>;
}

export interface RemotePluginIconSnapshot {
  refs: string[];
  icons: Record<string, string>;
}

export function isValidRemotePluginIconDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= REMOTE_PLUGIN_ICON_MAX_DATA_URL_CHARS &&
    ICON_DATA_URL_RE.test(value)
  );
}

export function normalizeRemotePluginIconCacheData(raw: unknown): RemotePluginIconCacheData {
  const icons: Record<string, StoredPluginIconEntry> = {};
  const deviceRefs: Record<string, string[]> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { icons, deviceRefs };
  const record = raw as { icons?: unknown; deviceRefs?: unknown };
  if (record.icons && typeof record.icons === 'object' && !Array.isArray(record.icons)) {
    for (const [ref, entry] of Object.entries(record.icons as Record<string, unknown>)) {
      if (!COMPOSER_ICON_REF_RE.test(ref) || !entry || typeof entry !== 'object') continue;
      const e = entry as { dataUrl?: unknown; lastUsedAt?: unknown };
      if (!isValidRemotePluginIconDataUrl(e.dataUrl)) continue;
      const lastUsedAt = typeof e.lastUsedAt === 'number' && Number.isFinite(e.lastUsedAt) ? e.lastUsedAt : 0;
      icons[ref] = { dataUrl: e.dataUrl, lastUsedAt };
    }
  }
  const prunedIcons = prunePluginIcons(icons);
  if (record.deviceRefs && typeof record.deviceRefs === 'object' && !Array.isArray(record.deviceRefs)) {
    for (const [deviceId, refs] of Object.entries(record.deviceRefs as Record<string, unknown>).slice(0, REMOTE_PLUGIN_ICON_MAX_DEVICES)) {
      const trimmed = deviceId.trim();
      if (!trimmed || trimmed.length > 200 || !Array.isArray(refs)) continue;
      const cleanRefs = [...new Set(refs.filter((ref): ref is string => typeof ref === 'string' && COMPOSER_ICON_REF_RE.test(ref) && Object.hasOwn(prunedIcons, ref)))].slice(0, MAX_COMPOSER_KNOWN_ICONS);
      if (cleanRefs.length > 0) deviceRefs[trimmed] = cleanRefs;
    }
  }
  return { icons: prunedIcons, deviceRefs };
}

function prunePluginIcons(icons: Record<string, StoredPluginIconEntry>): Record<string, StoredPluginIconEntry> {
  const sorted = Object.entries(icons).sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt);
  const kept: Record<string, StoredPluginIconEntry> = {};
  let totalChars = 0;
  let count = 0;
  for (const [ref, entry] of sorted) {
    if (count >= REMOTE_PLUGIN_ICON_MAX_REFS) break;
    if (totalChars + entry.dataUrl.length > REMOTE_PLUGIN_ICON_MAX_TOTAL_CHARS) continue;
    kept[ref] = entry;
    totalChars += entry.dataUrl.length;
    count += 1;
  }
  return kept;
}

export interface RemotePluginIconCacheStore {
  read: () => RemotePluginIconCacheData;
  update: (mutator: (current: RemotePluginIconCacheData) => RemotePluginIconCacheData) => Promise<void>;
  scopeKey?: () => string;
}

export function createRemotePluginIconCache(store: RemotePluginIconCacheStore, now: () => number = Date.now) {
  let inFlightUpdates = 0;
  let updateTail: Promise<void> = Promise.resolve();
  const runUpdate = (mutator: (current: RemotePluginIconCacheData) => RemotePluginIconCacheData): Promise<void> => {
    const enqueuedScope = store.scopeKey?.();
    inFlightUpdates += 1;
    const run = updateTail.then(() => {
      if (store.scopeKey && store.scopeKey() !== enqueuedScope) {
        throw new Error('remote-plugin-icons-cache settings scope changed while waiting for the write lock');
      }
      return store.update(mutator);
    });
    updateTail = run.then(
      () => {
        inFlightUpdates -= 1;
      },
      () => {
        inFlightUpdates -= 1;
      },
    );
    return run;
  };
  return {
    getForDevice(deviceId: string): RemotePluginIconSnapshot {
      const trimmed = deviceId.trim();
      if (!trimmed) return { refs: [], icons: {} };
      const data = store.read();
      const refs = (data.deviceRefs[trimmed] ?? []).filter((ref) => Object.hasOwn(data.icons, ref));
      const icons: Record<string, string> = {};
      for (const ref of refs) {
        const entry = data.icons[ref];
        if (entry) icons[ref] = entry.dataUrl;
      }
      return { refs, icons };
    },
    async putForDevice(
      deviceId: string,
      refs: readonly string[],
      newIcons: Readonly<Record<string, string>>,
    ): Promise<void> {
      const trimmed = deviceId.trim();
      if (!trimmed || trimmed.length > 200) return;
      const ts = now();
      const validRefs = [...new Set(refs.filter((ref) => COMPOSER_ICON_REF_RE.test(ref)))].slice(0, MAX_COMPOSER_KNOWN_ICONS);
      const validNewEntries = Object.entries(newIcons).filter(
        ([ref, dataUrl]) => COMPOSER_ICON_REF_RE.test(ref) && isValidRemotePluginIconDataUrl(dataUrl),
      );

      const computeNext = (current: RemotePluginIconCacheData): RemotePluginIconCacheData => {
        let iconsChanged = false;
        const nextIcons: Record<string, StoredPluginIconEntry> = { ...current.icons };
        for (const [ref, dataUrl] of validNewEntries) {
          const existing = nextIcons[ref];
          if (!existing || existing.dataUrl !== dataUrl || ts - existing.lastUsedAt >= REMOTE_PLUGIN_ICON_TOUCH_INTERVAL_MS) {
            nextIcons[ref] = { dataUrl, lastUsedAt: ts };
            iconsChanged = true;
          }
        }
        for (const ref of validRefs) {
          const existing = nextIcons[ref];
          if (existing && ts - existing.lastUsedAt >= REMOTE_PLUGIN_ICON_TOUCH_INTERVAL_MS) {
            nextIcons[ref] = { ...existing, lastUsedAt: ts };
            iconsChanged = true;
          }
        }
        const prevRefs = current.deviceRefs[trimmed] ?? [];
        const prevRefSet = new Set(prevRefs);
        const existingValidRefs = validRefs.filter((ref) => Object.hasOwn(nextIcons, ref));
        const allValidAlreadyHeld =
          existingValidRefs.every((ref) => prevRefSet.has(ref)) &&
          prevRefs.every((ref) => Object.hasOwn(nextIcons, ref));
        if (
          !iconsChanged &&
          allValidAlreadyHeld &&
          Object.keys(current.deviceRefs).length <= REMOTE_PLUGIN_ICON_MAX_DEVICES &&
          Object.keys(current.icons).length <= REMOTE_PLUGIN_ICON_MAX_REFS
        ) {
          return current;
        }
        const pruned = prunePluginIcons(nextIcons);
        const nextDeviceRefs: Record<string, string[]> = { ...current.deviceRefs };
        const heldRefs = [...new Set([...validRefs, ...prevRefs])]
          .filter((ref) => Object.hasOwn(pruned, ref))
          .slice(0, MAX_COMPOSER_KNOWN_ICONS);
        if (heldRefs.length > 0) nextDeviceRefs[trimmed] = heldRefs;
        else delete nextDeviceRefs[trimmed];
        const deviceKeys = Object.keys(nextDeviceRefs);
        if (deviceKeys.length > REMOTE_PLUGIN_ICON_MAX_DEVICES) {
          for (const oldKey of deviceKeys.slice(0, deviceKeys.length - REMOTE_PLUGIN_ICON_MAX_DEVICES)) {
            if (oldKey !== trimmed) delete nextDeviceRefs[oldKey];
          }
        }
        const sameDeviceRefs =
          !iconsChanged &&
          Object.keys(pruned).length === Object.keys(current.icons).length &&
          Object.keys(nextDeviceRefs).length === Object.keys(current.deviceRefs).length &&
          heldRefs.length === prevRefs.length &&
          heldRefs.every((ref, idx) => ref === prevRefs[idx]);
        if (sameDeviceRefs) return current;
        return { icons: pruned, deviceRefs: nextDeviceRefs };
      };

      const snapshot = store.read();
      if (inFlightUpdates === 0 && computeNext(snapshot) === snapshot) return;
      await runUpdate(computeNext);
    },
    async clearDevice(deviceId: string): Promise<void> {
      const trimmed = deviceId.trim();
      if (!trimmed) return;
      if (inFlightUpdates === 0 && !Object.hasOwn(store.read().deviceRefs, trimmed)) return;
      await runUpdate((current) => {
        if (!Object.hasOwn(current.deviceRefs, trimmed)) return current;
        const nextDeviceRefs = { ...current.deviceRefs };
        delete nextDeviceRefs[trimmed];
        const referenced = new Set<string>();
        for (const list of Object.values(nextDeviceRefs)) {
          for (const ref of list) referenced.add(ref);
        }
        const nextIcons: Record<string, StoredPluginIconEntry> = {};
        for (const [ref, entry] of Object.entries(current.icons)) {
          if (referenced.has(ref)) nextIcons[ref] = entry;
        }
        return { icons: nextIcons, deviceRefs: nextDeviceRefs };
      });
    },
    async clearAll(): Promise<void> {
      const snapshot = store.read();
      if (inFlightUpdates === 0 && Object.keys(snapshot.icons).length === 0 && Object.keys(snapshot.deviceRefs).length === 0) return;
      await runUpdate((current) => {
        if (Object.keys(current.icons).length === 0 && Object.keys(current.deviceRefs).length === 0) return current;
        return { icons: {}, deviceRefs: {} };
      });
    },
  };
}

const fileStore = createOverrideSettingsFile<RemotePluginIconCacheData>({
  filePath: () => ownerScopedUserDataPath('remote-plugin-icons-cache.json'),
  defaults: { icons: {}, deviceRefs: {} },
  normalize: normalizeRemotePluginIconCacheData,
  scopeKey: activeOwnerScopeKey,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  maxBytes: 4 * 1024 * 1024,
  log: createLogger('remote-plugin-icons-cache'),
  label: 'remote-plugin-icons-cache',
});

export const remotePluginIconCache = createRemotePluginIconCache({
  scopeKey: activeOwnerScopeKey,
  read: () => {
    fileStore.invalidateIfChanged();
    return fileStore.read();
  },
  update: async (mutator) => {
    await fileStore.updateAtomic((current) => {
      const next = mutator(current.value);
      return next === current.value ? null : next;
    });
  },
});
