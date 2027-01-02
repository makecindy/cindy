import {
  readSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';

const KEY = 'sidebar.teammatesSection.v1';

export function readTeammatesSectionCollapsed(ownerId: string | null): boolean {
  return readSidebarOwnerStorage(KEY, ownerId) === 'collapsed';
}

export function writeTeammatesSectionCollapsed(ownerId: string | null, collapsed: boolean): void {
  writeSidebarOwnerStorage(KEY, ownerId, collapsed ? 'collapsed' : 'expanded');
}

export type TeammatesViewMode = 'icons' | 'list' | 'compact';
const VIEW_KEY = 'sidebar.teammatesView.v1';
const LAST_LIST_KEY = 'sidebar.teammatesLastList.v1';

export function readLastTeammatesListMode(ownerId: string | null): 'compact' | 'list' {
  return readSidebarOwnerStorage(LAST_LIST_KEY, ownerId) === 'compact' ? 'compact' : 'list';
}

export function readTeammatesViewMode(ownerId: string | null): TeammatesViewMode {
  const mode = readSidebarOwnerStorage(VIEW_KEY, ownerId);
  return mode === 'icons' || mode === 'compact' ? mode : 'list';
}

export function writeTeammatesViewMode(ownerId: string | null, mode: TeammatesViewMode): void {
  if (mode === 'icons') {
    const previous = readTeammatesViewMode(ownerId);
    if (previous !== 'icons') writeSidebarOwnerStorage(LAST_LIST_KEY, ownerId, previous);
  }
  writeSidebarOwnerStorage(VIEW_KEY, ownerId, mode);
}

const COLLAPSED_AVATARS_KEY = 'sidebar.teammatesCollapsedAvatars.v1';

export function readCollapsedTeammateAvatarsPreference(ownerId: string | null): boolean | null {
  const raw = readSidebarOwnerStorage(COLLAPSED_AVATARS_KEY, ownerId);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

export function readCollapsedTeammateAvatars(ownerId: string | null): boolean {
  return readCollapsedTeammateAvatarsPreference(ownerId) === true;
}

export function writeCollapsedTeammateAvatars(ownerId: string | null, enabled: boolean): boolean {
  return writeSidebarOwnerStorage(COLLAPSED_AVATARS_KEY, ownerId, String(enabled));
}

export function isCollapsedTeammateAvatarsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(COLLAPSED_AVATARS_KEY, ownerId!));
}

export function enableCollapsedTeammateAvatarsIfUnset(ownerId: string | null): void {
  if (!ownerId || readCollapsedTeammateAvatarsPreference(ownerId) !== null || !writeCollapsedTeammateAvatars(ownerId, true)) return;
  window.dispatchEvent(new StorageEvent('storage', { key: sidebarOwnerStorageKey(COLLAPSED_AVATARS_KEY, ownerId) }));
}

const HIDDEN_REMOTE_BOTS_KEY = 'sidebar.hiddenRemoteBots.v1';

export function readHiddenRemoteBotKeys(ownerId: string | null): string[] {
  const raw = readSidebarOwnerStorage(HIDDEN_REMOTE_BOTS_KEY, ownerId);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))];
  } catch {
    return [];
  }
}

export function writeHiddenRemoteBotKeys(ownerId: string | null, keys: readonly string[]): void {
  const unique = [...new Set(keys.filter((item) => typeof item === 'string' && item.length > 0))];
  writeSidebarOwnerStorage(HIDDEN_REMOTE_BOTS_KEY, ownerId, JSON.stringify(unique));
}

export function isHiddenRemoteBotsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(HIDDEN_REMOTE_BOTS_KEY, ownerId!));
}

const LOCALLY_HIDDEN_BOT_GROUPS_KEY = 'sidebar.locallyHiddenBotGroups.v1';

export function readLocallyHiddenBotGroupIds(ownerId: string | null): string[] {
  const raw = readSidebarOwnerStorage(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))];
  } catch {
    return [];
  }
}

export function writeLocallyHiddenBotGroupIds(ownerId: string | null, ids: readonly string[]): boolean {
  const unique = [...new Set(ids.filter((item) => typeof item === 'string' && item.length > 0))];
  if (!ownerId || !writeSidebarOwnerStorage(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId, JSON.stringify(unique))) return false;
  window.dispatchEvent(new StorageEvent('storage', { key: sidebarOwnerStorageKey(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId) }));
  return true;
}

export function isLocallyHiddenBotGroupsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId!));
}

const PINNED_BOT_GROUPS_KEY = 'sidebar.pinnedBotGroups.v1';

function normalizePinnedGroups(value: unknown): Record<string, number> {
  const pins: Record<string, number> = Object.create(null);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [id, timestamp] of Object.entries(value)) {
      if (id && typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
        pins[id] = timestamp;
      }
    }
  }
  return pins;
}

export function readPinnedBotGroups(ownerId: string | null): Record<string, number> {
  const raw = readSidebarOwnerStorage(PINNED_BOT_GROUPS_KEY, ownerId);
  try {
    return normalizePinnedGroups(raw && JSON.parse(raw));
  } catch {
    return normalizePinnedGroups(null);
  }
}

export function writePinnedBotGroups(
  ownerId: string | null,
  pinnedById: Readonly<Record<string, number>>,
): boolean {
  if (!ownerId || !writeSidebarOwnerStorage(PINNED_BOT_GROUPS_KEY, ownerId, JSON.stringify(normalizePinnedGroups(pinnedById)))) return false;
  window.dispatchEvent(new StorageEvent('storage', { key: sidebarOwnerStorageKey(PINNED_BOT_GROUPS_KEY, ownerId) }));
  return true;
}

export function pinBotGroup(ownerId: string | null, groupId: string, otherPinnedAt: readonly (number | null | undefined)[]): boolean {
  const pins = readPinnedBotGroups(ownerId);
  const latest = Math.max(0, ...Object.values(pins), ...otherPinnedAt.map((at) => at ?? 0));
  pins[groupId] = Math.max(Date.now(), latest + 1);
  if (!writePinnedBotGroups(ownerId, pins)) return false;
  enableCollapsedTeammateAvatarsIfUnset(ownerId);
  return true;
}

export function unpinBotGroup(ownerId: string | null, groupId: string): boolean {
  const pins = readPinnedBotGroups(ownerId);
  if (!pins[groupId]) return true;
  delete pins[groupId];
  return writePinnedBotGroups(ownerId, pins);
}

export function isPinnedBotGroupsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(PINNED_BOT_GROUPS_KEY, ownerId!));
}
