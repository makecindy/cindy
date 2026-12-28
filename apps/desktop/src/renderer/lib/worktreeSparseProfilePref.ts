import type { WorktreeSparseProfileOption } from '../../shared/worktreeSparseProfile';

const STORAGE_KEY = 'cindy.worktree.sparseProfilePrefs.v1';
const FULL_SENTINEL = '';
const MAX_STORED_ENTRIES = 128;

function prefKey(deviceId: string | null | undefined, baseRepo: string): string {
  const raw = baseRepo.startsWith('/') ? baseRepo : baseRepo.trim();
  const normalizedRepo = raw.replace(/[\\/]+$/, '');
  return `${deviceId?.trim() || 'local'}\u0000${normalizedRepo}`;
}

function readPrefMap(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function readWorktreeSparseProfilePref(
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
): string | null | undefined {
  if (!baseRepo?.trim()) return undefined;
  const map = readPrefMap();
  const key = prefKey(deviceId, baseRepo);
  if (!Object.prototype.hasOwnProperty.call(map, key)) return undefined;
  return map[key] === FULL_SENTINEL ? null : map[key];
}

export function writeWorktreeSparseProfilePref(
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
  profileId: string | null,
): void {
  if (!baseRepo?.trim()) return;
  try {
    const map = readPrefMap();
    const key = prefKey(deviceId, baseRepo);
    delete map[key];
    map[key] = profileId ?? FULL_SENTINEL;
    const keys = Object.keys(map);
    if (keys.length > MAX_STORED_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_STORED_ENTRIES)) {
        delete map[stale];
      }
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
  }
}

export function resolveEffectiveSparseProfile(
  profiles: readonly WorktreeSparseProfileOption[],
  defaultProfile: string | undefined,
  savedPref: string | null | undefined,
): string | null {
  if (profiles.length === 0) return null;
  if (savedPref === null) return null;
  if (typeof savedPref === 'string' && profiles.some((p) => p.id === savedPref)) {
    return savedPref;
  }
  if (defaultProfile && profiles.some((p) => p.id === defaultProfile)) {
    return defaultProfile;
  }
  return null;
}
