interface HeightRecord {
  height: number;
  version: string;
}

export const GHOST_SETTINGS_HEIGHT_MIN = 48;
export const GHOST_SETTINGS_HEIGHT_MAX = 800;

const STORAGE_PREFIX = 'ghostSettings.height.v1.';
const LEGACY_PREFIX = 'ghostSettings.snapshot.v2.';
const memoryCache = new Map<string, HeightRecord>();

function scopedKey(dataOwnerId: string, ghostId: string): string {
  return `${encodeURIComponent(dataOwnerId)}:${ghostId}`;
}

function parseHeight(raw: string | null): HeightRecord | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const { height, version } = value as Record<string, unknown>;
    if (
      typeof height !== 'number' ||
      !Number.isFinite(height) ||
      height <= 0 ||
      typeof version !== 'string'
    )
      return null;
    return {
      height: Math.max(
        GHOST_SETTINGS_HEIGHT_MIN,
        Math.min(GHOST_SETTINGS_HEIGHT_MAX, Math.ceil(height)),
      ),
      version,
    };
  } catch {
    return null;
  }
}

function removePersisted(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
  }
}

function readHeight(key: string): HeightRecord | null {
  const cached = memoryCache.get(key);
  if (cached) return cached;
  let record: HeightRecord | null = null;
  try {
    record = parseHeight(localStorage.getItem(STORAGE_PREFIX + key));
    if (!record) {
      record = parseHeight(localStorage.getItem(LEGACY_PREFIX + key));
      if (record) localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(record));
    }
  } catch {
  } finally {
    removePersisted(LEGACY_PREFIX + key);
  }
  if (record) memoryCache.set(key, record);
  return record;
}

export function loadGhostSettingsHeight(
  dataOwnerId: string | null,
  ghostId: string,
  version: string,
): number | null {
  if (!dataOwnerId) return null;
  const record = readHeight(scopedKey(dataOwnerId, ghostId));
  return record?.version === version ? record.height : null;
}

export function saveGhostSettingsHeight(
  dataOwnerId: string | null,
  ghostId: string,
  version: string,
  height: number,
): void {
  if (!dataOwnerId || !Number.isFinite(height) || height <= 0) return;
  const key = scopedKey(dataOwnerId, ghostId);
  const record = {
    height: Math.max(
      GHOST_SETTINGS_HEIGHT_MIN,
      Math.min(GHOST_SETTINGS_HEIGHT_MAX, Math.ceil(height)),
    ),
    version,
  };
  const previous = memoryCache.get(key);
  if (previous?.height === record.height && previous.version === version) return;
  memoryCache.set(key, record);
  removePersisted(LEGACY_PREFIX + key);
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(record));
  } catch {
  }
}

export function pruneGhostSettingsHeights(
  dataOwnerId: string | null,
  installedGhostIds: Iterable<string>,
): void {
  if (!dataOwnerId) return;
  const ownerPrefix = `${encodeURIComponent(dataOwnerId)}:`;
  const keep = new Set(installedGhostIds);
  const keys = new Set([...memoryCache.keys()].filter((key) => key.startsWith(ownerPrefix)));
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      for (const prefix of [STORAGE_PREFIX, LEGACY_PREFIX]) {
        if (key?.startsWith(prefix + ownerPrefix)) keys.add(key.slice(prefix.length));
      }
    }
  } catch {
  }
  for (const key of keys) {
    if (keep.has(key.slice(ownerPrefix.length))) {
      readHeight(key);
    } else {
      memoryCache.delete(key);
      removePersisted(STORAGE_PREFIX + key);
    }
    removePersisted(LEGACY_PREFIX + key);
  }
}

export function __resetGhostSettingsHeightCacheForTest(): void {
  memoryCache.clear();
}
