import { parsePluginSessionFilter, type PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { waitForSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { getHomeDeviceDirectoryScopeKey } from './homeDeviceDirectoryScope';
import type { HomeListSortBy, HomeStatusFilter } from './homeListPriority';
import type { HomeProjectOrder } from './homeProjectOrder';
import {
  DEFAULT_HOME_TASK_INFO_FIELDS,
  LEGACY_V2_DEFAULT_HOME_TASK_INFO_SET,
  type HomePinnedView,
  type HomePinnedSort,
  DEFAULT_HOME_FILTERS,
  normalizeLastActivityFilter,
  normalizeProjectFilter,
  normalizeTaskInfoFields,
  normalizeVendorFilter,
  normalizeViewMode,
  serializeVendorFilter,
  type HomeFilterSelection,
  type HomeModeDisplayPreferences,
  type HomeLastActivityFilter,
  type HomeListViewMode,
  type HomeProjectFilter,
  type HomeTeammateFilter,
  type HomeTaskInfoField,
  type HomeVendorFilter,
} from './homeDisplaySettings';

const STORAGE_KEY = 'xdt-maker.mobile.home.view-preferences.v1';

export interface HomeViewPreferences {
  groupByProject: boolean;
  groupDialogue: boolean;
  groupDevice: boolean;
  pinnedView: HomePinnedView;
  pinnedSort: HomePinnedSort;
  pinnedOrder: string[];
  groupAutomation: boolean;
  groupIm: boolean;
  sortBy: HomeListSortBy;
  statusFilter: HomeStatusFilter;
  projectOrder: HomeProjectOrder;
  manualProjectOrder: string[];
  projectFilter: HomeProjectFilter;
  teammateFilter: HomeTeammateFilter;
  teammateFilterOwner: string;
  pluginFilter?: PluginSessionFilter;
  projectFilterOwner: string;
  vendorFilter: HomeVendorFilter;
  lastActivityFilter: HomeLastActivityFilter;
  hideAutomations?: boolean;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
  inboxFilters?: HomeModeDisplayPreferences;
  taskListMode?: 'tasks' | 'inbox';
  viewMode: HomeListViewMode;
  taskInfoFields: HomeTaskInfoField[];
  selectedDevice: { deviceId: string; name: string } | null;
}

export interface HomeViewPreferencePatch {
  groupByProject?: boolean;
  groupDialogue?: boolean;
  groupDevice?: boolean;
  pinnedView?: HomePinnedView;
  pinnedSort?: HomePinnedSort;
  pinnedOrder?: { owner: string; keys: string[] };
  groupAutomation?: boolean;
  groupIm?: boolean;
  sortBy?: HomeListSortBy;
  statusFilter?: HomeStatusFilter;
  projectOrder?: HomeProjectOrder;
  manualProjectOrder?: string[];
  projectFilter?: { owner: string; value: HomeProjectFilter };
  teammateFilter?: { owner: string; value: HomeTeammateFilter };
  pluginFilter?: { owner: string; value: PluginSessionFilter };
  vendorFilter?: HomeVendorFilter;
  lastActivityFilter?: HomeLastActivityFilter;
  hideAutomations?: boolean;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
  taskListMode?: 'tasks' | 'inbox';
  viewMode?: HomeListViewMode;
  taskInfoFields?: HomeTaskInfoField[];
  selectedDevice?: { deviceId: string; name: string } | null;
  selectedDeviceOwner?: string;
  selectedDeviceDirectory?: string;
}

export async function readHomeViewPreferences(owner: string, deviceOwnerKey = ''): Promise<HomeViewPreferences> {
  if (deviceOwnerKey) {
    await waitForSelfHostedRelayRoute();
    await writeChain;
  }
  const raw = await AsyncStorage.getItem(STORAGE_KEY);
  if (!raw) return emptyPreferences();
  try {
    return normalizeStoredPreferences(JSON.parse(raw), owner, deviceOwnerKey);
  } catch {
    return emptyPreferences();
  }
}

let writeChain: Promise<void> = Promise.resolve();
const viewPreferenceListeners = new Set<(record: unknown) => void>();

function notifyHomeViewPreferencesChanged(record: unknown): void {
  for (const listener of viewPreferenceListeners) listener(record);
}

export function subscribeHomeViewPreferences(
  owner: string,
  listener: (preferences: HomeViewPreferences) => void,
  deviceOwnerKey = '',
): () => void {
  const onRecord = (record: unknown) => listener(normalizeStoredPreferences(record, owner, deviceOwnerKey));
  viewPreferenceListeners.add(onRecord);
  return () => {
    viewPreferenceListeners.delete(onRecord);
  };
}

function enqueuePreferenceWrite(write: () => Promise<void>): Promise<void> {
  const next = writeChain.then(write);
  writeChain = next.catch(() => undefined);
  return next;
}

export function saveHomeViewPreferences(patch: HomeViewPreferencePatch, filterMode: 'tasks' | 'inbox' = 'tasks'): Promise<void> {
  return enqueuePreferenceWrite(() => writeHomeViewPreferences(patch, filterMode));
}

export function clearHomeDeviceSelection(
  ownerKey: string,
  deviceId: string,
  isCurrent: () => boolean,
  directoryKey?: string,
): Promise<void> {
  if (!ownerKey || !deviceId) return Promise.resolve();
  const clear = async () => {
    if (!isCurrent()) return;
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw || !isCurrent()) return;
    const record = parseStoredRecord(raw);
    const selectedOwner = readDeviceSelectionOwner(record, deviceId);
    if (readString(record.deviceId) !== deviceId
      || (selectedOwner && selectedOwner.accountKey !== ownerKey)
      || (selectedOwner?.directory && directoryKey && selectedOwner.directory !== directoryKey)) return;
    delete record.deviceId;
    delete record.deviceName;
    delete record.deviceSelectionOwner;
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(record));
    if (isCurrent()) notifyHomeViewPreferencesChanged(record);
  };
  return enqueuePreferenceWrite(() => clear().catch(clear)).catch(() => undefined);
}

async function writeHomeViewPreferences(patch: HomeViewPreferencePatch, filterMode: 'tasks' | 'inbox'): Promise<void> {
  const raw = await AsyncStorage.getItem(STORAGE_KEY);
  const record: Record<string, unknown> = { ...(raw === null ? {} : parseStoredRecord(raw)) };
  const assign = (field: string, value: unknown) => {
    if (value !== undefined) record[field] = value;
  };
  assign('groupDevice', patch.groupDevice);
  assign('pinnedView', patch.pinnedView);
  assign('pinnedSort', patch.pinnedSort);
  if (patch.pinnedOrder) {
    record.pinnedOrders = { ...readRecord(record.pinnedOrders), [patch.pinnedOrder.owner]: patch.pinnedOrder.keys };
  }
  assign('groupByProject', patch.groupByProject);
  assign('groupDialogue', patch.groupDialogue);
  assign('groupAutomation', patch.groupAutomation);
  assign('groupIm', patch.groupIm);
  assign('sortBy', patch.sortBy);
  assign('statusFilter', patch.statusFilter);
  assign('projectOrder', patch.projectOrder);
  assign('manualProjectOrder', patch.manualProjectOrder ? [...patch.manualProjectOrder] : undefined);
  assign('taskListMode', patch.taskListMode);
  const filters = filterMode === 'inbox' ? { ...readRecord(record.inboxFilters) } : record;
  if (patch.viewMode !== undefined) filters.viewMode = patch.viewMode;
  if (patch.taskInfoFields !== undefined) {
    filters.taskInfoFields = [...patch.taskInfoFields];
    filters.taskInfoVersion = 3;
  }
  if (patch.projectFilter) {
    if (patch.projectFilter.value === 'all') {
      delete filters.projectFilter;
      delete filters.projectFilterOwner;
    } else {
      filters.projectFilter = [...patch.projectFilter.value];
      filters.projectFilterOwner = patch.projectFilter.owner;
    }
  }
  if (patch.teammateFilter) {
    if (patch.teammateFilter.value === 'all') {
      delete filters.teammateFilter;
      delete filters.teammateFilterOwner;
      delete filters.teammateFilterVersion;
    } else {
      filters.teammateFilter = patch.teammateFilter.value === 'none' ? 'none' : [...patch.teammateFilter.value];
      filters.teammateFilterOwner = patch.teammateFilter.owner;
      filters.teammateFilterVersion = 3;
    }
  }
  if (patch.pluginFilter) {
    if (patch.pluginFilter.value === 'all') {
      delete filters.pluginFilter;
      delete filters.pluginFilterOwner;
    } else {
      filters.pluginFilter = patch.pluginFilter.value;
      filters.pluginFilterOwner = patch.pluginFilter.owner;
    }
  }
  if (patch.vendorFilter !== undefined) {
    const serialized = serializeVendorFilter(patch.vendorFilter);
    if (serialized === undefined) delete filters.vendorFilter;
    else filters.vendorFilter = serialized;
  }
  if (patch.lastActivityFilter !== undefined) {
    if (patch.lastActivityFilter === 'all') delete filters.lastActivityFilter;
    else filters.lastActivityFilter = patch.lastActivityFilter;
  }
  for (const field of ['hideAutomations', 'hideIm', 'hideTaskCreated', 'hideGroupChat'] as const) {
    if (patch[field] === true) filters[field] = true;
    if (patch[field] === false) delete filters[field];
  }
  if (filterMode === 'inbox') {
    if (Object.keys(filters).length) record.inboxFilters = filters;
    else delete record.inboxFilters;
  }
  if (patch.selectedDevice !== undefined) {
    const device = normalizeDevice(patch.selectedDevice);
    delete record.deviceSelectionOwner;
    if (device) {
      record.deviceId = device.deviceId;
      record.deviceName = device.name;
      const owner = readString(patch.selectedDeviceOwner);
      const directory = readString(patch.selectedDeviceDirectory);
      if (owner) record.deviceSelectionOwner = {
        accountKey: owner, deviceId: device.deviceId, ...(directory ? { directory } : {}),
      };
    } else {
      delete record.deviceId;
      delete record.deviceName;
    }
  }
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  notifyHomeViewPreferencesChanged(record);
}

function parseStoredRecord(raw: string): Record<string, unknown> {
  try {
    return readRecord(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

export async function clearHomeViewPreferences(): Promise<void> {
  await AsyncStorage.removeItem(STORAGE_KEY).then(
    () => notifyHomeViewPreferencesChanged(null),
    () => undefined,
  );
}

export function defaultHomeViewPreferences(): HomeViewPreferences {
  return emptyPreferences();
}

function emptyPreferences(): HomeViewPreferences {
  return {
    groupByProject: true,
    groupDevice: true,
    pinnedView: 'list',
    pinnedSort: 'manual',
    pinnedOrder: [],
    groupDialogue: true,
    groupAutomation: true,
    groupIm: true,
    selectedDevice: null,
    sortBy: 'recency',
    statusFilter: 'active',
    projectOrder: 'activity',
    manualProjectOrder: [],
    ...DEFAULT_HOME_FILTERS,
    teammateFilterOwner: '',
    projectFilterOwner: '',
    taskListMode: 'tasks',
    viewMode: 'list',
    taskInfoFields: [...DEFAULT_HOME_TASK_INFO_FIELDS],
  };
}

function normalizeStoredTeammateFilter(value: unknown, version: unknown): HomeTeammateFilter {
  if (value === 'none') return version === 3 ? 'none' : 'all';
  if (value === 'all') return 'all';
  if (!Array.isArray(value)) return 'all';
  return normalizeProjectFilter(value);
}

function readFilters(record: Record<string, unknown>, owner: string): HomeFilterSelection {
  const sameProjectOwner = !!owner && readString(record.projectFilterOwner) === owner;
  const sameTeammateOwner = !!owner && readString(record.teammateFilterOwner) === owner;
  const teammate = sameTeammateOwner ? record.teammateFilter : undefined;
  return {
    projectFilter: sameProjectOwner ? normalizeProjectFilter(record.projectFilter) : 'all',
    teammateFilter: sameTeammateOwner ? normalizeStoredTeammateFilter(teammate, record.teammateFilterVersion) : 'all',
    ...(owner && readString(record.pluginFilterOwner) === owner
      ? { pluginFilter: parsePluginSessionFilter(record.pluginFilter) } : {}),
    vendorFilter: normalizeVendorFilter(record.vendorFilter),
    lastActivityFilter: normalizeLastActivityFilter(record.lastActivityFilter),
    ...(record.hideAutomations === true ? { hideAutomations: true } : {}),
    ...(record.hideIm === true ? { hideIm: true } : {}),
    ...(record.hideTaskCreated === true ? { hideTaskCreated: true } : {}),
    ...(record.hideGroupChat === true ? { hideGroupChat: true } : {}),
  };
}

function readTaskInfo(record: Record<string, unknown>): HomeTaskInfoField[] {
  const fields = normalizeTaskInfoFields(record.taskInfoFields);
  if (!Array.isArray(record.taskInfoFields)) return fields;
  if (record.taskInfoVersion === 3) return fields;
  if (record.taskInfoVersion === 2) {
    if (
      fields.length === LEGACY_V2_DEFAULT_HOME_TASK_INFO_SET.size
      && fields.every((field) => LEGACY_V2_DEFAULT_HOME_TASK_INFO_SET.has(field))
    ) {
      return [...DEFAULT_HOME_TASK_INFO_FIELDS];
    }
    return fields;
  }
  return fields.includes('project') ? fields : [...fields, 'project'];
}

function readDeviceSelectionOwner(record: Record<string, unknown>, deviceId: string | null): { accountKey: string; directory: string | null } | null {
  const owner = readRecord(record.deviceSelectionOwner);
  if (!owner || owner.deviceId !== deviceId) return null;
  const accountKey = readString(owner.accountKey);
  return accountKey ? { accountKey, directory: readString(owner.directory) } : null;
}

function normalizeStoredPreferences(value: unknown, owner: string, deviceOwnerKey: string): HomeViewPreferences {
  const record = readRecord(value);
  if (!record) return emptyPreferences();
  const inbox = readRecord(record.inboxFilters);
  const deviceId = readString(record.deviceId);
  const deviceName = readString(record.deviceName);
  const selectedOwner = readDeviceSelectionOwner(record, deviceId);
  const matchesDeviceOwner = !selectedOwner || (
    selectedOwner.accountKey === deviceOwnerKey
    && (!selectedOwner.directory || selectedOwner.directory === getHomeDeviceDirectoryScopeKey(deviceOwnerKey))
  );
  return {
    groupByProject: typeof record.groupByProject === 'boolean'
      ? record.groupByProject
      : true,
    groupDevice: record.groupDevice !== false,
    pinnedView: record.pinnedView === 'card' ? 'card' : normalizeViewMode(record.pinnedView),
    pinnedSort: record.pinnedSort === 'activity' ? 'activity' : 'manual',
    pinnedOrder: readStringList(readRecord(record.pinnedOrders)?.[owner]),
    groupDialogue: record.groupDialogue !== false,
    groupAutomation: record.groupAutomation !== false,
    groupIm: record.groupIm !== false,
    selectedDevice: deviceId && matchesDeviceOwner
      ? { deviceId, name: deviceName || deviceId }
      : null,
    sortBy: record.sortBy === 'priority' || record.sortBy === 'created' ? record.sortBy : 'recency',
    statusFilter: record.statusFilter === 'archived' || record.statusFilter === 'all'
      ? record.statusFilter
      : 'active',
    projectOrder: record.projectOrder === 'custom' ? 'custom' : 'activity',
    manualProjectOrder: readStringList(record.manualProjectOrder),
    ...readFilters(record, owner),
    projectFilterOwner: readString(record.projectFilterOwner) === owner ? owner : '',
    teammateFilterOwner: readString(record.teammateFilterOwner) === owner ? owner : '',
    ...(inbox ? { inboxFilters: {
      ...readFilters(inbox, owner),
      viewMode: normalizeViewMode(inbox.viewMode),
      taskInfoFields: readTaskInfo(inbox),
    } } : {}),
    taskListMode: record.taskListMode === 'inbox' ? 'inbox' : 'tasks',
    viewMode: normalizeViewMode(record.viewMode),
    taskInfoFields: readTaskInfo(record),
  };
}

function normalizeDevice(device: { deviceId: string; name: string } | null): HomeViewPreferences['selectedDevice'] {
  if (!device) return null;
  const deviceId = typeof device.deviceId === 'string' ? device.deviceId.trim() : '';
  if (!deviceId) return null;
  const name = typeof device.name === 'string' ? device.name.trim() : '';
  return {
    deviceId,
    name: name || deviceId,
  };
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const next: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

export interface LastTeammateIdentity {
  deviceId: string;
  collectionId: string;
  resourceKind: 'bot';
  resourceId: string;
}
export type HomeTeammatesViewMode = 'list' | 'icons';

export interface HomeNavigationPreferences {
  lastTeammate?: LastTeammateIdentity;
  teammatesCollapsed?: boolean;
  teammatesViewMode?: HomeTeammatesViewMode;
  showCollapsedTeammateAvatars?: boolean;
  inboxShowCollapsedTeammateAvatars?: boolean;
  taskSuggestionFooterDismissed?: boolean;
  inboxClearedHintHidden?: boolean;
}
const NAVIGATION_PREFIX = 'cindy.mobile.home.navigation.v1.';

export function normalizeHomeNavigationPreferences(value: unknown): HomeNavigationPreferences {
  const record = readRecord(value);
  if (!record) return {};
  const last = readRecord(record.lastTeammate);
  const identityFields = ['deviceId', 'collectionId', 'resourceId'] as const;
  const validLast = last?.resourceKind === 'bot' && identityFields.every((field) =>
    typeof last[field] === 'string' && last[field].trim().length > 0 && last[field].length <= 256);
  const teammatesViewMode = record.teammatesViewMode === 'icons' || record.teammatesViewMode === 'list'
    ? record.teammatesViewMode
    : undefined;
  return {
    ...(typeof record.inboxShowCollapsedTeammateAvatars === 'boolean' ? { inboxShowCollapsedTeammateAvatars: record.inboxShowCollapsedTeammateAvatars } : {}),
    ...(typeof record.showCollapsedTeammateAvatars === 'boolean' ? { showCollapsedTeammateAvatars: record.showCollapsedTeammateAvatars } : {}),
    ...(typeof record.taskSuggestionFooterDismissed === 'boolean' ? { taskSuggestionFooterDismissed: record.taskSuggestionFooterDismissed } : {}),
    ...(typeof record.inboxClearedHintHidden === 'boolean' ? { inboxClearedHintHidden: record.inboxClearedHintHidden } : {}),
    ...(teammatesViewMode ? { teammatesViewMode } : {}),
    ...(typeof record.teammatesCollapsed === 'boolean' ? { teammatesCollapsed: record.teammatesCollapsed } : {}),
    ...(validLast ? { lastTeammate: {
      deviceId: last!.deviceId as string,
      collectionId: last!.collectionId as string,
      resourceKind: 'bot' as const,
      resourceId: last!.resourceId as string,
    } } : {}),
  };
}

export async function readHomeNavigationPreferences(owner: string): Promise<HomeNavigationPreferences> {
  if (!owner) return {};
  const raw = await AsyncStorage.getItem(NAVIGATION_PREFIX + encodeURIComponent(owner));
  if (!raw || raw.length > 4096) return {};
  try { return normalizeHomeNavigationPreferences(JSON.parse(raw)); } catch { return {}; }
}

export function saveHomeNavigationPreferences(
  owner: string,
  patch: Omit<HomeNavigationPreferences, 'lastTeammate'> & { lastTeammate?: LastTeammateIdentity | null },
): Promise<void> {
  if (!owner) return Promise.resolve();
  const next = writeChain.then(async () => {
    const current = await readHomeNavigationPreferences(owner);
    const merged = normalizeHomeNavigationPreferences({ ...current, ...patch });
    await AsyncStorage.setItem(NAVIGATION_PREFIX + encodeURIComponent(owner), JSON.stringify(merged));
  });
  writeChain = next.catch(() => undefined);
  return next;
}

export interface HomeCollapsePreferences {
  pinnedCollapsed?: boolean;
  sharedCollapsed?: boolean;
  collapsedProjectKeys?: string[];
  expandedAutomationGroups?: string[];
}
const COLLAPSE_PREFIX = 'cindy.mobile.home.collapse.v1.';
const COLLAPSE_KEY_LIMIT = 200;

function normalizeHomeCollapsePreferences(value: unknown): HomeCollapsePreferences {
  const record = readRecord(value);
  if (!record) return {};
  const next: HomeCollapsePreferences = {};
  for (const field of ['pinnedCollapsed', 'sharedCollapsed'] as const) {
    if (typeof record[field] === 'boolean') next[field] = record[field];
  }
  for (const field of ['collapsedProjectKeys', 'expandedAutomationGroups'] as const) {
    if (Array.isArray(record[field])) next[field] = readStringList(record[field]).slice(-COLLAPSE_KEY_LIMIT);
  }
  return next;
}

export async function readHomeCollapsePreferences(owner: string): Promise<HomeCollapsePreferences> {
  if (!owner) return {};
  const raw = await AsyncStorage.getItem(COLLAPSE_PREFIX + encodeURIComponent(owner));
  if (!raw) return {};
  try { return normalizeHomeCollapsePreferences(JSON.parse(raw)); } catch { return {}; }
}

export function saveHomeCollapsePreferences(owner: string, patch: HomeCollapsePreferences): Promise<void> {
  if (!owner) return Promise.resolve();
  const next = writeChain.then(async () => {
    const current = await readHomeCollapsePreferences(owner);
    const merged = normalizeHomeCollapsePreferences({ ...current, ...patch });
    await AsyncStorage.setItem(COLLAPSE_PREFIX + encodeURIComponent(owner), JSON.stringify(merged));
  });
  writeChain = next.catch(() => undefined);
  return next;
}

export const __testing = {
  storageKey: STORAGE_KEY,
  navigationPrefix: NAVIGATION_PREFIX,
  collapsePrefix: COLLAPSE_PREFIX,
};
