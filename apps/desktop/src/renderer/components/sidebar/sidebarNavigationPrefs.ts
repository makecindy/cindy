import { useSyncExternalStore } from 'react';
import { Plug, Search, Timer, type LucideIcon } from 'lucide-react';

import { readSidebarOwnerStorage, sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';

export type SidebarNavigationItemId = 'automations' | 'plugins' | 'search';

export const SIDEBAR_NAVIGATION_ITEMS: readonly SidebarNavigationItemId[] = [
  'automations',
  'plugins',
  'search',
];

export const SIDEBAR_NAVIGATION_ITEM_ICONS: Record<SidebarNavigationItemId, LucideIcon> = {
  automations: Timer,
  plugins: Plug,
  search: Search,
};

export const DEFAULT_SIDEBAR_NAVIGATION_VISIBLE: readonly SidebarNavigationItemId[] = [
  'automations',
  'plugins',
  'search',
];

export type SidebarNavigationAppEntryId = `app:${string}`;
export type SidebarNavigationEntryId = SidebarNavigationItemId | SidebarNavigationAppEntryId;

const APP_ENTRY_PREFIX = 'app:';
const MAX_APP_ENTRY_LENGTH = APP_ENTRY_PREFIX.length + 256;
export const MAX_PINNED_SIDEBAR_APPS = 3;

export function appEntryId(ghostId: string): SidebarNavigationAppEntryId {
  return `${APP_ENTRY_PREFIX}${ghostId}`;
}

export function ghostIdOfEntry(id: SidebarNavigationEntryId): string | null {
  return id.startsWith(APP_ENTRY_PREFIX) ? id.slice(APP_ENTRY_PREFIX.length) : null;
}

export function isBuiltInEntry(id: SidebarNavigationEntryId): id is SidebarNavigationItemId {
  return SIDEBAR_NAVIGATION_ITEMS.includes(id as SidebarNavigationItemId);
}

export function mergeAbsentOrderEntries(
  edited: readonly SidebarNavigationEntryId[],
  previous: readonly SidebarNavigationEntryId[],
): SidebarNavigationEntryId[] {
  const merged = [...edited];
  previous.forEach((id, index) => {
    if (merged.includes(id)) return;
    const anchor = previous
      .slice(0, index)
      .reverse()
      .find((before) => merged.includes(before));
    merged.splice(anchor === undefined ? 0 : merged.indexOf(anchor) + 1, 0, id);
  });
  return merged;
}

export function resolveSidebarNavigationOrder(
  order: readonly SidebarNavigationEntryId[],
  ghostIds: readonly string[],
): SidebarNavigationEntryId[] {
  const installed = new Set(ghostIds);
  const placed = order.filter((id) => {
    const ghostId = ghostIdOfEntry(id);
    return ghostId === null || installed.has(ghostId);
  });
  return [...placed, ...ghostIds.map(appEntryId).filter((id) => !placed.includes(id))];
}

const STORAGE_KEY = 'sidebar-navigation:v2';

export interface SidebarNavigationPrefs {
  order: SidebarNavigationEntryId[];
  visible: SidebarNavigationItemId[];
  appsAtTop: SidebarNavigationAppEntryId[];
  pinnedApps?: SidebarNavigationAppEntryId[];
}

export type SidebarNavigationPrefsInput = Omit<SidebarNavigationPrefs, 'appsAtTop'> & {
  appsAtTop?: SidebarNavigationAppEntryId[];
};

interface SidebarNavigationOverride {
  order?: SidebarNavigationEntryId[];
  visibility?: Partial<Record<SidebarNavigationEntryId, boolean>>;
  pinnedApps?: SidebarNavigationAppEntryId[];
}

const defaultPrefs = (): SidebarNavigationPrefs => ({
  order: [...SIDEBAR_NAVIGATION_ITEMS],
  visible: [...DEFAULT_SIDEBAR_NAVIGATION_VISIBLE],
  appsAtTop: [],
});
const DEFAULT_SERVER_SNAPSHOT = defaultPrefs();

function validIds(value: unknown): SidebarNavigationItemId[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.filter((id): id is SidebarNavigationItemId =>
            SIDEBAR_NAVIGATION_ITEMS.includes(id as SidebarNavigationItemId),
          ),
        ),
      ]
    : [];
}

function validOrder(value: unknown): SidebarNavigationEntryId[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.filter(
            (id): id is SidebarNavigationEntryId =>
              typeof id === 'string' &&
              (isBuiltInEntry(id as SidebarNavigationEntryId) ||
                (id.startsWith(APP_ENTRY_PREFIX) &&
                  id.length > APP_ENTRY_PREFIX.length &&
                  id.length <= MAX_APP_ENTRY_LENGTH)),
          ),
        ),
      ]
    : [];
}

function validAppEntries(value: unknown): SidebarNavigationAppEntryId[] {
  return validOrder(value).filter((id): id is SidebarNavigationAppEntryId => !isBuiltInEntry(id));
}

function normalize(value: unknown): SidebarNavigationPrefs {
  const fallback = defaultPrefs();
  if (!value || typeof value !== 'object') return fallback;
  const candidate = value as Partial<Record<keyof SidebarNavigationPrefs, unknown>>;
  const order = validOrder(candidate.order);
  const pinnedApps = validAppEntries(candidate.pinnedApps).slice(0, MAX_PINNED_SIDEBAR_APPS);
  return {
    order: [...order, ...fallback.order.filter((id) => !order.includes(id))],
    visible: Array.isArray(candidate.visible) ? validIds(candidate.visible) : fallback.visible,
    appsAtTop: validAppEntries(candidate.appsAtTop),
    ...(pinnedApps.length ? { pinnedApps } : {}),
  };
}

function applyOverride(value: unknown, defaultTopAppIds: readonly SidebarNavigationAppEntryId[] = []): SidebarNavigationPrefs {
  const fallback = defaultPrefs();
  fallback.appsAtTop = [...defaultTopAppIds];
  if (!value || typeof value !== 'object') return fallback;
  const override = value as SidebarNavigationOverride;
  const order = validOrder(override.order);
  const visibility = override.visibility ?? {};
  const pinnedApps = validAppEntries(override.pinnedApps).slice(0, MAX_PINNED_SIDEBAR_APPS);
  return {
    order: [...order, ...fallback.order.filter((id) => !order.includes(id))],
    visible: SIDEBAR_NAVIGATION_ITEMS.filter((id) => {
      const selected = visibility[id];
      return typeof selected === 'boolean'
        ? selected
        : DEFAULT_SIDEBAR_NAVIGATION_VISIBLE.includes(id);
    }),
    appsAtTop: [...new Set([...defaultTopAppIds, ...validAppEntries(Object.keys(visibility))])]
      .filter((id) => typeof visibility[id] === 'boolean' ? visibility[id] : defaultTopAppIds.includes(id)),
    ...(pinnedApps.length ? { pinnedApps } : {}),
  };
}

function toOverride(
  prefs: SidebarNavigationPrefs,
  defaultTopAppIds: readonly SidebarNavigationAppEntryId[],
  editedAppIds?: readonly SidebarNavigationAppEntryId[],
): SidebarNavigationOverride {
  const defaults = defaultPrefs();
  const override: SidebarNavigationOverride = {};
  if (
    prefs.order.length !== defaults.order.length ||
    prefs.order.some((id, index) => id !== defaults.order[index])
  ) {
    override.order = prefs.order;
  }
  const visibility: NonNullable<SidebarNavigationOverride['visibility']> = {};
  for (const id of SIDEBAR_NAVIGATION_ITEMS) {
    const selected = prefs.visible.includes(id);
    if (selected !== defaults.visible.includes(id)) visibility[id] = selected;
  }
  const appIds = editedAppIds ? new Set(editedAppIds) : new Set([...prefs.appsAtTop, ...defaultTopAppIds]);
  for (const id of appIds) {
    const selected = prefs.appsAtTop.includes(id);
    if (selected !== defaultTopAppIds.includes(id)) visibility[id] = selected;
  }
  if (Object.keys(visibility).length) override.visibility = visibility;
  if (prefs.pinnedApps?.length) override.pinnedApps = prefs.pinnedApps;
  return override;
}

const OWNER_CACHE_LIMIT = 8;
const DEFAULTS_CACHE_LIMIT = 2;
type OwnerPrefs = {
  override: SidebarNavigationOverride;
  snapshots: Map<string, SidebarNavigationPrefs>;
};
const ownerCache = new Map<string, OwnerPrefs>();
const listeners = new Set<() => void>();

function readOverride(owner: string): SidebarNavigationOverride {
  const raw = readSidebarOwnerStorage(STORAGE_KEY, owner);
  if (raw !== null) {
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as SidebarNavigationOverride;
      }
    } catch { }
  }
  return {};
}

function rememberOwner(owner: string, state: OwnerPrefs): OwnerPrefs {
  ownerCache.delete(owner);
  ownerCache.set(owner, state);
  if (ownerCache.size > OWNER_CACHE_LIMIT) ownerCache.delete(ownerCache.keys().next().value!);
  return state;
}

function cachedOwner(owner: string): OwnerPrefs {
  return rememberOwner(owner, ownerCache.get(owner) ?? { override: readOverride(owner), snapshots: new Map() });
}

if (typeof window !== 'undefined') {
  const ownerKeyPrefix = sidebarOwnerStorageKey(STORAGE_KEY, '');
  window.addEventListener('storage', (event) => {
    if (event.key === null) {
      ownerCache.clear();
    } else {
      if (!event.key.startsWith(ownerKeyPrefix)) return;
      try {
        ownerCache.delete(decodeURIComponent(event.key.slice(ownerKeyPrefix.length)));
      } catch { return; }
    }
    listeners.forEach((listener) => listener());
  });
}

export function getSidebarNavigationPrefs(owner: string | null, defaultTopAppIds: readonly SidebarNavigationAppEntryId[] = []): SidebarNavigationPrefs {
  if (!owner) return DEFAULT_SERVER_SNAPSHOT;
  const { override, snapshots } = cachedOwner(owner);
  const key = JSON.stringify(defaultTopAppIds);
  const cached = snapshots.get(key);
  const prefs = cached ?? applyOverride(override, defaultTopAppIds);
  snapshots.delete(key);
  snapshots.set(key, prefs);
  if (snapshots.size > DEFAULTS_CACHE_LIMIT) snapshots.delete(snapshots.keys().next().value!);
  return prefs;
}

export function subscribeSidebarNavigationPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setSidebarNavigationPrefs(
  owner: string | null,
  prefs: SidebarNavigationPrefsInput,
  defaultTopAppIds: readonly SidebarNavigationAppEntryId[] = [],
  options?: { editedAppIds: readonly SidebarNavigationAppEntryId[]; reset?: boolean },
): boolean {
  if (!owner) return false;
  const next = normalize({
    ...prefs,
    pinnedApps:
      prefs.pinnedApps ?? (options?.reset ? undefined : cachedOwner(owner).override.pinnedApps),
  });
  const override = toOverride(next, defaultTopAppIds, options?.editedAppIds);
  if (options && !options.reset) {
    const previousVisibility = cachedOwner(owner).override.visibility ?? {};
    for (const id of validAppEntries(Object.keys(previousVisibility))) {
      if (!options.editedAppIds.includes(id) && typeof previousVisibility[id] === 'boolean') {
        (override.visibility ??= {})[id] = previousVisibility[id];
      }
    }
  }
  rememberOwner(owner, { override, snapshots: new Map() });
  const persisted = writeSidebarOwnerStorage(STORAGE_KEY, owner, JSON.stringify(override));
  listeners.forEach((listener) => listener());
  return persisted;
}

export function useSidebarNavigationPrefs(owner: string | null, defaultTopAppIds: readonly SidebarNavigationAppEntryId[] = []): SidebarNavigationPrefs {
  return useSyncExternalStore(
    subscribeSidebarNavigationPrefs,
    () => getSidebarNavigationPrefs(owner, defaultTopAppIds),
    () => DEFAULT_SERVER_SNAPSHOT,
  );
}

interface SidebarAppArrivals {
  known: string[];
  unseen: string[];
}

const ARRIVALS_STORAGE_KEY = 'sidebar-navigation:apps:v1';
const EMPTY_UNSEEN: readonly string[] = [];

function readArrivals(): Record<string, SidebarAppArrivals> {
  try {
    const raw = JSON.parse(localStorage.getItem(ARRIVALS_STORAGE_KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const strings = (value: unknown) =>
      Array.isArray(value)
        ? [...new Set(value.filter((id): id is string => typeof id === 'string'))]
        : [];
    return Object.fromEntries(
      Object.entries(raw as Record<string, Partial<SidebarAppArrivals>>).map(([owner, record]) => [
        owner,
        { known: strings(record?.known), unseen: strings(record?.unseen) },
      ]),
    );
  } catch {
    return {};
  }
}

let arrivals = readArrivals();
const arrivalListeners = new Set<() => void>();

function writeArrivals(next: Record<string, SidebarAppArrivals>): void {
  arrivals = next;
  try {
    localStorage.setItem(ARRIVALS_STORAGE_KEY, JSON.stringify(next));
  } catch {
  }
  arrivalListeners.forEach((listener) => listener());
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== ARRIVALS_STORAGE_KEY) return;
    arrivals = readArrivals();
    arrivalListeners.forEach((listener) => listener());
  });
}

export function reconcileSidebarAppArrivals(
  owner: string,
  ghostIds: readonly string[],
  rosterReady: boolean,
  defaultTopAppIds: readonly SidebarNavigationAppEntryId[] = [],
): void {
  if (!rosterReady) return;
  const record = arrivals[owner];
  if (!record) {
    if (ghostIds.length > 0) {
      const prefs = getSidebarNavigationPrefs(owner, defaultTopAppIds);
      const kept = setSidebarNavigationPrefs(owner, {
        ...prefs,
        appsAtTop: [...new Set([...prefs.appsAtTop, ...ghostIds.map(appEntryId).filter(id => !defaultTopAppIds.includes(id))])],
      }, defaultTopAppIds, { editedAppIds: ghostIds.map(appEntryId) });
      if (!kept) return;
    }
    writeArrivals({ ...arrivals, [owner]: { known: [...ghostIds], unseen: [] } });
    return;
  }
  const atTop = new Set(getSidebarNavigationPrefs(owner, defaultTopAppIds).appsAtTop);
  const arrived = ghostIds.filter((id) => !record.known.includes(id));
  const unseen = record.unseen.filter((id) => ghostIds.includes(id) && !atTop.has(appEntryId(id)));
  if (arrived.length === 0 && unseen.length === record.unseen.length) return;
  writeArrivals({
    ...arrivals,
    [owner]: { known: [...record.known, ...arrived], unseen: [...unseen, ...arrived.filter(id => !atTop.has(appEntryId(id)))] },
  });
}

export function getSidebarKnownApps(owner: string | null): readonly string[] {
  return owner ? (arrivals[owner]?.known ?? EMPTY_UNSEEN) : EMPTY_UNSEEN;
}

export function markSidebarAppArrivalsSeen(owner: string): void {
  const record = arrivals[owner];
  if (!record || record.unseen.length === 0) return;
  writeArrivals({ ...arrivals, [owner]: { ...record, unseen: [] } });
}

export function clearTopLevelSidebarAppUnseen(
  owner: string,
  appsAtTop: readonly SidebarNavigationAppEntryId[],
): void {
  const record = arrivals[owner];
  if (!record || record.unseen.length === 0) return;
  const atTop = new Set(appsAtTop);
  const unseen = record.unseen.filter((id) => !atTop.has(appEntryId(id)));
  if (unseen.length === record.unseen.length) return;
  writeArrivals({ ...arrivals, [owner]: { ...record, unseen } });
}

export function useSidebarUnseenApps(owner: string | null): readonly string[] {
  return useSyncExternalStore(
    (listener) => {
      arrivalListeners.add(listener);
      return () => arrivalListeners.delete(listener);
    },
    () => (owner ? (arrivals[owner]?.unseen ?? EMPTY_UNSEEN) : EMPTY_UNSEEN),
    () => EMPTY_UNSEEN,
  );
}

export const __testing = {
  resetArrivals(): void {
    arrivals = readArrivals();
    arrivalListeners.clear();
  },
  resetPrefsCache(): void {
    ownerCache.clear();
  },
};
