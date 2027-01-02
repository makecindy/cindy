import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { sidebarModeKey } from '@/hooks/sidebarModeKey';
import { readSidebarOwnerStorage, sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { useStableCallback } from '@/hooks/useStableCallback';

import { type PluginSessionFilter, type PluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { useTaskListMode, type TaskListMode } from '@/hooks/useTaskListMode';
import { cancelActiveSortable } from '@/components/sidebar/SortableList';
import type { TaskBotIdentity } from '@/features/bots/botFollowScopes';
import { keepUnavailableOrHiddenRemoteKeys, type RecentWorkdirRow, type RemoteProjectCatalogs } from '@/features/device-link/remoteRecentWorkdirs';
import { createLogger } from '@/lib/logger';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { DataOwnerPushStamp } from '../../../../shared/dataOwnerPush';
import {
  sidebarPinnedEntryComparisonKey,
  type SidebarPinnedOrderMutation,
  type SidebarSettingsSnapshot,
} from '../../../../shared/sidebarSettings';

import {
  loadCreators,
  loadHideAutomations,
  persistHideAutomations,
  loadHideIm,
  persistHideIm,
  loadHideTaskCreated,
  persistHideTaskCreated,
  loadHideGroupChat,
  persistHideGroupChat,
  loadPluginSources,
  persistPluginSources,
  pluginSourcesStorageKey,
  loadHideEmptyProjects,
  persistHideEmptyProjects,
  persistCreators,
  nextCreatorsAfterToggle,
  normalizeTaskCreators,
  type FilterCreators,
  loadStatus,
  loadProjects,
  loadVendor,
  nextVendorAfterToggle,
  loadGroupBy,
  loadGroupDialogue,
  loadGroupAutomation,
  loadGroupIm,
  loadGroupPlugin,
  loadGroupDevice,
  loadLastActivity,
  loadSortBy,
  loadPinnedSortBy,
  persistPinnedSortBy,
  PINNED_SORT_BY_KEY,
  HIDE_AUTOMATIONS_KEYS,
  HIDE_IM_KEYS,
  HIDE_TASK_CREATED_KEYS,
  HIDE_GROUP_CHAT_KEYS,
  HIDE_EMPTY_PROJECTS_KEY,
  STATUS_KEY,
  GROUP_BY_KEY,
  GROUP_DIALOGUE_KEY,
  GROUP_AUTOMATION_KEY,
  GROUP_IM_KEY,
  GROUP_PLUGIN_KEY,
  GROUP_DEVICE_KEY,
  SORT_BY_KEY,
  PROJECT_ORDER_KEY,
  MANUAL_PROJECT_ORDER_KEY,
  VENDOR_KEY,
  LAST_ACTIVITY_KEY,
  PROJECTS_KEY,
  CREATORS_KEY,
  type PinnedSortBy,
  loadProjectOrder,
  loadManualProjectOrder,
  migrateLegacyManualSort,
  loadManualPinnedOrder,
  finishManualPinnedOrderLegacyMigration,
  persistStatus,
  persistProjects,
  persistVendor,
  persistGroupBy,
  persistGroupDialogue,
  persistGroupAutomation,
  persistGroupIm,
  persistGroupPlugin,
  persistGroupDevice,
  persistLastActivity,
  persistSortBy,
  persistProjectOrder,
  persistManualProjectOrder,
  persistManualPinnedOrder,
  nextProjectsAfterToggle,
  includeProjectInFilter,
  projectFilterIncludes,
  removeProjectsFromFilter,
  gcProjectsAgainstActive,
  normalizeManualProjectOrder,
  normalizeManualPinnedOrder,
  type FilterStatus,
  type FilterProjects,
  type FilterVendor,
  type FilterGroupBy,
  type FilterLastActivity,
  type FilterSortBy,
  type FilterProjectOrder,
} from './helpers/sidebarFilterCore';

export type {
  FilterStatus,
  FilterProjects,
  FilterVendor,
  FilterGroupBy,
  FilterLastActivity,
  FilterSortBy,
  FilterProjectOrder,
} from './helpers/sidebarFilterCore';
export {
  STATUS_KEY,
  PROJECTS_KEY,
  VENDOR_KEY,
  GROUP_BY_KEY,
  LAST_ACTIVITY_KEY,
  SORT_BY_KEY,
  PROJECT_ORDER_KEY,
  TASK_INFO_KEY,
  MANUAL_PROJECT_ORDER_KEY,
  MANUAL_PINNED_ORDER_KEY,
} from './helpers/sidebarFilterCore';

export interface UseSidebarFilterReturn {
  status: FilterStatus;
  creators: FilterCreators;
  hideAutomations: boolean;
  setHideAutomations: (hide: boolean) => void;
  hideIm?: boolean;
  setHideIm?: (hide: boolean) => void;
  hideTaskCreated: boolean;
  setHideTaskCreated: (hide: boolean) => void;
  hideGroupChat?: boolean;
  setHideGroupChat?: (hide: boolean) => void;
  hideEmptyProjects?: boolean;
  setHideEmptyProjects?: (hide: boolean) => void;
  creatorOptions: readonly TaskBotIdentity[];
  pluginSources?: PluginSessionFilter;
  pluginSourceOptions?: readonly PluginSessionSource[];
  setPluginSources?(next: PluginSessionFilter): void;
  toggleCreator: (key: string) => void;
  setCreatorsAll: () => void;
  setCreatorsNone: () => void;
  projects: FilterProjects;
  projectsAsSet: Set<string> | null;
  isFilterActive: boolean;
  isSessionContentFiltered: boolean;
  vendor: FilterVendor;
  lastActivity: FilterLastActivity;
  groupBy: FilterGroupBy;
  groupDialogue: boolean;
  groupAutomation: boolean;
  groupIm?: boolean;
  groupPlugin: boolean;
  groupDevice: boolean;
  sortBy: FilterSortBy;
  pinnedSortBy: PinnedSortBy;
  projectOrder: FilterProjectOrder;
  manualProjectOrder: readonly string[];
  manualPinnedOrder: readonly string[];

  setStatus: (s: FilterStatus) => void;
  toggleProject: (workingDir: string) => void;
  ensureProjectIncluded: (workingDir: string) => void;
  setProjectsAll: () => void;
  gc: (activeWorkingDirs: readonly string[], loadedRemoteCatalogs?: RemoteProjectCatalogs, remoteOnly?: boolean) => void;
  setVendor: (v: FilterVendor) => void;
  toggleVendor: (key: string) => void;
  setLastActivity: (lastActivity: FilterLastActivity) => void;
  setGroupBy: (groupBy: FilterGroupBy) => void;
  setGroupDialogue: (groupDialogue: boolean) => void;
  setGroupAutomation: (groupAutomation: boolean) => void;
  setGroupIm?: (groupIm: boolean) => void;
  setGroupPlugin: (groupPlugin: boolean) => void;
  setGroupDevice: (groupDevice: boolean) => void;
  setSortBy: (sortBy: FilterSortBy) => void;
  setPinnedSortBy: (sortBy: PinnedSortBy) => void;
  setProjectOrder: (projectOrder: FilterProjectOrder) => void;
  resetContentFilters: () => void;
  setManualProjectOrder: (order: readonly string[], activeWorkingDirs: readonly string[]) => void;
  setManualPinnedOrder: (
    order: readonly string[],
    activeEntryIds: readonly string[],
    baseOrder: readonly string[],
  ) => Promise<void>;
  promotePin: (entryId: string) => Promise<void>;
  removePin: (entryId: string) => Promise<void>;
}

const log = createLogger('UseSidebarFilter');

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function isExactOwnerStampCurrent(
  actual: DataOwnerPushStamp,
  expected: DataOwnerPushStamp,
): boolean {
  return (
    actual.dataOwnerId === expected.dataOwnerId &&
    actual.ownerGeneration === expected.ownerGeneration &&
    isDataOwnerPushStampCurrent(actual)
  );
}

function useStorageReload(key: string | null, reload: () => void) {
  const onStorage = useStableCallback((event: StorageEvent) => {
    if (event.key === null || event.key === key) reload();
  });
  useEffect(() => {
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [onStorage]);
}

function useStoredFilter<T>(key: string | null, load: () => T) {
  const [value, setValue] = useState(load);
  useStorageReload(key, () => setValue(load()));
  return [value, setValue] as const;
}

function useProjectSelection(mode: TaskListMode, owner: DataOwnerPushStamp, scope: ProjectKeyComparisonScope) {
  const ownerId = owner.dataOwnerId;
  const [projects, setProjects] = useState(() => loadProjects(ownerId, mode));
  const key = ownerId ? sidebarOwnerStorageKey(sidebarModeKey(PROJECTS_KEY, mode), ownerId) : null;
  const intentKey = sidebarModeKey(PROJECTS_KEY + '.intent', mode);
  const storageGeneration = useRef(0);
  const unsaved = useRef<{ owner: DataOwnerPushStamp; current: FilterProjects; version: number; record: string | null } | null>(null);
  const readSelection = useCallback(() => {
    const record = readSidebarOwnerStorage(intentKey, ownerId);
    const pending = unsaved.current;
    if (pending?.owner === owner && (record === null || record === pending.record)) return pending;
    if (pending) storageGeneration.current++;
    unsaved.current = null;
    const current = loadProjects(ownerId, mode);
    const version = Number.parseInt(record ?? '', 10);
    if (!Number.isSafeInteger(version)) return { current, version: 0 };
    return { current, version: record === version + ':' + JSON.stringify(current) ? version : version + 1 };
  }, [intentKey, mode, owner, ownerId]);

  useStorageReload(key, () => {
    const { current: next } = readSelection();
    if (next === projects || (next !== 'all' && projects !== 'all' && sameStringArray(next, projects))) return;
    setProjects(next);
  });

  const update = useCallback((
    change: (prev: FilterProjects) => FilterProjects,
    intent: 'manual' | 'automatic' | { version: number; generation: number } = 'automatic',
  ) => {
    let entered = false;
    const apply = () => {
      entered = true;
      if (!isDataOwnerPushStampCurrent(owner)) return;
      const { current, version } = readSelection();
      if (typeof intent === 'object' && (intent.version !== version || intent.generation !== storageGeneration.current)) return;
      const next = change(current);
      if (next !== current || intent === 'manual') {
        const nextVersion = intent === 'manual' ? version + 1 : version;
        const record = nextVersion + ':' + JSON.stringify(next);
        const intentSaved = writeSidebarOwnerStorage(intentKey, ownerId, record);
        if (!intentSaved) log.warn('projectFilter', 'writeIntent', 'STORAGE_UNAVAILABLE');
        const saved = (next === current && !unsaved.current) || persistProjects(next, ownerId, mode);
        unsaved.current = saved && intentSaved ? null : {
          owner, current: next, version: nextVersion,
          record: intentSaved ? record : readSidebarOwnerStorage(intentKey, ownerId),
        };
        if (typeof intent === 'object' && saved && key) {
          window.dispatchEvent(new StorageEvent('storage', { key }));
        }
      }
      setProjects(prev => prev === next || (prev !== 'all' && next !== 'all' && sameStringArray(prev, next)) ? prev : next);
    };
    if (!key || !navigator.locks?.request) return apply();
    return navigator.locks.request(key, apply).catch(() => {
      if (entered) {
        log.warn('projectFilter', 'update', 'UPDATE_FAILED');
        return;
      }
      log.warn('projectFilter', 'lock', 'LOCK_UNAVAILABLE');
      apply();
    });
  }, [intentKey, key, mode, owner, ownerId, readSelection]);

  const select = (change: (prev: FilterProjects) => FilterProjects) => { void update(change, 'manual'); };
  const capture = (projectKey: string) => {
    const { current, version } = readSelection();
    const captured = { version, generation: storageGeneration.current };
    if (current === 'all' || !projectFilterIncludes(new Set(current), projectKey, scope)) return;
    return () => update(prev => includeProjectInFilter(prev === 'all' ? [] : prev, projectKey, scope), captured);
  };
  return { projects, update, select, capture };
}

function useModeFilterState<T>(
  mode: TaskListMode, load: (mode: TaskListMode) => T, key: (mode: TaskListMode) => string | null,
) {
  const tasks = useStoredFilter(key('tasks'), () => load('tasks'));
  const inbox = useStoredFilter(key('inbox'), () => load('inbox'));
  const [value, setValue] = mode === 'inbox' ? inbox : tasks;
  return [value, setValue, inbox[0]] as const;
}

export function useSidebarFilterGc(
  mode: TaskListMode,
  activeProjectKeys: readonly string[],
  gc: UseSidebarFilterReturn['gc'],
  loadedRemoteCatalogs?: RemoteProjectCatalogs,
): void {
  const gcDoneRef = useRef<Record<TaskListMode, boolean>>({ tasks: false, inbox: false });
  const checkedCatalogs = useRef<Record<TaskListMode, Set<string>>>({ tasks: new Set(), inbox: new Set() });
  useEffect(() => {
    const checked = checkedCatalogs.current[mode];
    if (!gcDoneRef.current[mode] && activeProjectKeys.length > 0) {
      gc(activeProjectKeys, loadedRemoteCatalogs);
      gcDoneRef.current[mode] = true;
      for (const deviceId of loadedRemoteCatalogs?.keys() ?? []) checked.add(deviceId);
      return;
    }
    const firstArrivals = new Map<string, readonly RecentWorkdirRow[]>();
    for (const [deviceId, rows] of loadedRemoteCatalogs ?? []) {
      if (checked.has(deviceId)) continue;
      checked.add(deviceId);
      firstArrivals.set(deviceId, rows);
    }
    if (firstArrivals.size > 0) gc(activeProjectKeys, firstArrivals, true);
  }, [mode, activeProjectKeys, gc, loadedRemoteCatalogs]);
}

export function useSidebarPluginSources(ownerId: string | null) {
  const { mode } = useTaskListMode();
  const pluginSourceKey = pluginSourcesStorageKey(ownerId, mode);
  const [pluginFilterState, setPluginFilterState] = useState<{ key: string; value: PluginSessionFilter }>();
  const pluginSources = useMemo(() => pluginFilterState?.key === pluginSourceKey
    ? pluginFilterState.value : loadPluginSources(ownerId, mode), [pluginSourceKey, pluginFilterState, ownerId, mode]);
  useStorageReload(pluginSourceKey, () => setPluginFilterState({ key: pluginSourceKey, value: loadPluginSources(ownerId, mode) }));
  const setPluginSources = useStableCallback((value: PluginSessionFilter) => {
    setPluginFilterState({ key: pluginSourceKey, value });
    persistPluginSources(ownerId, mode, value);
  });
  return useMemo(() => ({ pluginSources, setPluginSources }), [pluginSources, setPluginSources]);
}

export function useSidebarFilter(
  hiddenProjectKeys: ReadonlySet<string>,
  initialSnapshot: SidebarSettingsSnapshot,
  creatorOptions: readonly TaskBotIdentity[] = [],
  pluginSourceControls?: ReturnType<typeof useSidebarPluginSources>,
  projectKeyScope: ProjectKeyComparisonScope = window.electronAPI.platform,
): UseSidebarFilterReturn & {
  captureProjectFilter: (projectKey: string) => (() => Promise<void>) | undefined;
  inbox: Pick<UseSidebarFilterReturn, 'projects' | 'projectsAsSet' | 'vendor' | 'creators' | 'lastActivity' | 'hideAutomations' | 'hideIm' | 'hideTaskCreated' | 'hideGroupChat'>;
} {
  const { mode } = useTaskListMode();
  const [hideAutomations, setHideAutomationsState, inboxHideAutomations] = useModeFilterState(mode, loadHideAutomations, scope => HIDE_AUTOMATIONS_KEYS[scope]);
  const setHideAutomations = useStableCallback((hide: boolean) => {
    setHideAutomationsState(hide);
    persistHideAutomations(hide, mode);
  });
  const [hideIm, setHideImState, inboxHideIm] = useModeFilterState(mode, loadHideIm, scope => HIDE_IM_KEYS[scope]);
  const setHideIm = useStableCallback((hide: boolean) => {
    setHideImState(hide);
    persistHideIm(hide, mode);
  });
  const [hideTaskCreated, setHideTaskCreatedState, inboxHideTaskCreated] = useModeFilterState(mode, loadHideTaskCreated, scope => HIDE_TASK_CREATED_KEYS[scope]);
  const setHideTaskCreated = useStableCallback((hide: boolean) => {
    setHideTaskCreatedState(hide);
    persistHideTaskCreated(hide, mode);
  });
  const [hideGroupChat, setHideGroupChatState, inboxHideGroupChat] = useModeFilterState(mode, loadHideGroupChat, scope => HIDE_GROUP_CHAT_KEYS[scope]);
  const setHideGroupChat = useStableCallback((hide: boolean) => {
    setHideGroupChatState(hide);
    persistHideGroupChat(hide, mode);
  });
  const [hideEmptyProjects, setHideEmptyProjectsState] = useModeFilterState(
    mode, loadHideEmptyProjects, scope => sidebarModeKey(HIDE_EMPTY_PROJECTS_KEY, scope),
  );
  const setHideEmptyProjects = useStableCallback((hide: boolean) => {
    setHideEmptyProjectsState(hide);
    persistHideEmptyProjects(hide, mode);
  });
  const ownerId = initialSnapshot.dataOwnerId;
  const pluginSources = pluginSourceControls?.pluginSources ?? 'all';
  const setPluginSources = pluginSourceControls?.setPluginSources;
  const ownerStamp = useMemo<DataOwnerPushStamp>(
    () => ({
      dataOwnerId: initialSnapshot.dataOwnerId,
      ownerGeneration: initialSnapshot.ownerGeneration,
    }),
    [initialSnapshot.dataOwnerId, initialSnapshot.ownerGeneration],
  );
  const [loadedPinned] = useState(() => loadManualPinnedOrder(initialSnapshot));
  const [status, setStatusState] = useStoredFilter(STATUS_KEY, loadStatus);
  const taskSelection = useProjectSelection('tasks', ownerStamp, projectKeyScope);
  const inboxSelection = useProjectSelection('inbox', ownerStamp, projectKeyScope);
  const { projects, update: updateProjects, select } = mode === 'inbox' ? inboxSelection : taskSelection;
  const inboxProjects = inboxSelection.projects;
  const [storedCreators, setCreators, inboxStoredCreators] = useModeFilterState(
    mode, scope => loadCreators(ownerId, scope),
    scope => ownerId ? sidebarOwnerStorageKey(sidebarModeKey(CREATORS_KEY, scope), ownerId) : null,
  );
  const creators = useMemo(() => normalizeTaskCreators(storedCreators, creatorOptions), [storedCreators, creatorOptions]);
  useEffect(() => {
    if (creators === storedCreators) return;
    setCreators(creators);
    persistCreators(creators, ownerId, mode);
  }, [creators, storedCreators, ownerId, mode, setCreators]);
  const toggleCreator = useStableCallback((key: string) => {
    setCreators(previous => {
      const next = nextCreatorsAfterToggle(normalizeTaskCreators(previous, creatorOptions), key);
      persistCreators(next, ownerId, mode);
      return next;
    });
  });
  const setCreatorsNone = useStableCallback(() => {
    setCreators('none');
    persistCreators('none', ownerId, mode);
  });
  const setCreatorsAll = useStableCallback(() => {
    setCreators('all');
    persistCreators('all', ownerId, mode);
  });
  const [vendor, setVendorState, inboxVendor] = useModeFilterState(mode, loadVendor, scope => sidebarModeKey(VENDOR_KEY, scope));
  const [lastActivity, setLastActivityState, inboxLastActivity] = useModeFilterState(mode, loadLastActivity, scope => sidebarModeKey(LAST_ACTIVITY_KEY, scope));
  const [groupBy, setGroupByState] = useStoredFilter(GROUP_BY_KEY, loadGroupBy);
  const [groupDialogue, setGroupDialogueState] = useStoredFilter(GROUP_DIALOGUE_KEY, loadGroupDialogue);
  const [groupAutomation, setGroupAutomationState] = useStoredFilter(GROUP_AUTOMATION_KEY, loadGroupAutomation);
  const [groupIm, setGroupImState] = useStoredFilter(GROUP_IM_KEY, loadGroupIm);
  const [groupPlugin, setGroupPluginState] = useStoredFilter(GROUP_PLUGIN_KEY, loadGroupPlugin);
  const [groupDevice, setGroupDeviceState] = useStoredFilter(GROUP_DEVICE_KEY, loadGroupDevice);
  const [sortBy, setSortByState] = useState<FilterSortBy>(() => {
    migrateLegacyManualSort();
    return loadSortBy();
  });
  const [projectOrder, setProjectOrderState] = useStoredFilter(PROJECT_ORDER_KEY, loadProjectOrder);
  const [pinnedSortBy, setPinnedSortByState] = useState(loadPinnedSortBy);
  const pinnedSortByRef = useRef(pinnedSortBy);
  const applyPinnedSortBy = useStableCallback((next: PinnedSortBy) => {
    if (next === pinnedSortByRef.current) return;
    pinnedSortByRef.current = next;
    cancelActiveSortable('[data-sortable-scope="pinned"]');
    setPinnedSortByState(next);
  });
  const setPinnedSortBy = useStableCallback((next: PinnedSortBy) => {
    applyPinnedSortBy(next);
    persistPinnedSortBy(next);
  });
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === PINNED_SORT_BY_KEY || event.key === null) {
        applyPinnedSortBy(loadPinnedSortBy());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [applyPinnedSortBy]);
  const [manualProjectOrder, setManualProjectOrderState] = useStoredFilter(
    ownerId ? sidebarOwnerStorageKey(MANUAL_PROJECT_ORDER_KEY, ownerId) : null,
    () => loadManualProjectOrder(ownerId),
  );
  useStorageReload(SORT_BY_KEY, () => setSortByState(loadSortBy()));
  const [manualPinnedOrder, setManualPinnedOrderState] = useState<string[]>(
    () => loadedPinned.order,
  );
  const latestPinnedOrderRef = useRef<string[]>(loadedPinned.order);
  const durablePinnedOrderRef = useRef<string[]>(
    loadedPinned.needsLegacyMigration
      ? Array.from(loadedPinned.order)
      : Array.from(initialSnapshot.pinnedOrder),
  );
  const pinnedWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingPinnedWritesRef = useRef(0);
  const deferredPinnedSnapshotStampRef = useRef<DataOwnerPushStamp | null>(null);
  const legacyMigrationStartedRef = useRef(false);
  const legacyMigrationPendingRef = useRef(loadedPinned.needsLegacyMigration);

  const reconcilePinnedSnapshot = useStableCallback(
    (
      next: readonly string[],
      nextOwnerStamp: DataOwnerPushStamp,
      pinnedOrderIsAuthoritative: boolean,
    ): void => {
      if (!isExactOwnerStampCurrent(nextOwnerStamp, ownerStamp)) return;
      const snapshot = Array.from(next);
      if (pinnedOrderIsAuthoritative) {
        finishManualPinnedOrderLegacyMigration(ownerId);
        legacyMigrationPendingRef.current = false;
        durablePinnedOrderRef.current = snapshot;
      } else if (legacyMigrationPendingRef.current) {
        return;
      } else {
        durablePinnedOrderRef.current = snapshot;
      }
      if (pendingPinnedWritesRef.current > 0) {
        deferredPinnedSnapshotStampRef.current = nextOwnerStamp;
        return;
      }
      deferredPinnedSnapshotStampRef.current = null;
      latestPinnedOrderRef.current = snapshot;
      setManualPinnedOrderState((prev) => (sameStringArray(prev, snapshot) ? prev : snapshot));
    },
  );

  const enqueuePinnedPersist = useStableCallback(
    (
      mutation: SidebarPinnedOrderMutation,
      desiredOrder: readonly string[],
      mutationOwnerStamp = ownerStamp,
    ): Promise<void> => {
      const desired = Array.from(desiredOrder);
      pendingPinnedWritesRef.current += 1;
      const task = pinnedWriteQueueRef.current.then(async () => {
        let succeeded = false;
        try {
          if (mutation.kind !== 'migrate-legacy' && legacyMigrationPendingRef.current) {
            const migrated = await persistManualPinnedOrder(
              {
                kind: 'migrate-legacy',
                order: durablePinnedOrderRef.current,
              },
              mutationOwnerStamp,
            );
            if (isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp)) {
              durablePinnedOrderRef.current = Array.from(migrated);
              finishManualPinnedOrderLegacyMigration(ownerId);
              legacyMigrationPendingRef.current = false;
            }
          }
          const persisted = await persistManualPinnedOrder(mutation, mutationOwnerStamp);
          if (isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp)) {
            durablePinnedOrderRef.current = Array.from(persisted);
            finishManualPinnedOrderLegacyMigration(ownerId);
            legacyMigrationPendingRef.current = false;
          }
          succeeded = true;
        } catch (err) {
          if (
            isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp) &&
            sameStringArray(latestPinnedOrderRef.current, desired)
          ) {
            const rollback = Array.from(durablePinnedOrderRef.current);
            latestPinnedOrderRef.current = rollback;
            setManualPinnedOrderState(rollback);
          }
          throw err;
        } finally {
          pendingPinnedWritesRef.current = Math.max(0, pendingPinnedWritesRef.current - 1);
          const deferredStamp = deferredPinnedSnapshotStampRef.current;
          if (pendingPinnedWritesRef.current === 0) {
            deferredPinnedSnapshotStampRef.current = null;
          }
          if (
            pendingPinnedWritesRef.current === 0 &&
            ((succeeded && isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp)) ||
              (deferredStamp?.dataOwnerId === ownerId &&
                isDataOwnerPushStampCurrent(deferredStamp)))
          ) {
            const persisted = Array.from(durablePinnedOrderRef.current);
            latestPinnedOrderRef.current = persisted;
            setManualPinnedOrderState((prev) =>
              sameStringArray(prev, persisted) ? prev : persisted,
            );
          }
        }
      });
      pinnedWriteQueueRef.current = task.catch(() => undefined);
      return task;
    },
  );

  const updatePinnedOrder = useStableCallback(
    (
      updater: (current: readonly string[]) => string[],
      createMutation: (
        current: readonly string[],
        next: readonly string[],
      ) => SidebarPinnedOrderMutation,
    ): Promise<void> => {
      const current = Array.from(latestPinnedOrderRef.current);
      const next = updater(current);
      if (sameStringArray(next, current)) return Promise.resolve();
      latestPinnedOrderRef.current = next;
      setManualPinnedOrderState(next);
      return enqueuePinnedPersist(createMutation(current, next), next);
    },
  );

  useLayoutEffect(() => {
    if (hiddenProjectKeys.size === 0) return;
    void updateProjects((prev) => {
      const next = removeProjectsFromFilter(prev, hiddenProjectKeys, projectKeyScope);
      return next;
    });
  }, [hiddenProjectKeys, mode, projectKeyScope, updateProjects]);

  useEffect(() => {
    const unsubscribe = window.electronAPI.sidebarSettings.onPinnedOrderChanged(
      (order, ownerStamp) => {
        reconcilePinnedSnapshot(order, ownerStamp, true);
      },
    );
    const latest = window.electronAPI.sidebarSettings.loadSnapshot();
    reconcilePinnedSnapshot(latest.pinnedOrder, latest, latest.pinnedOrderIsAuthoritative);
    if (
      isExactOwnerStampCurrent(latest, ownerStamp) &&
      !latest.pinnedOrderIsAuthoritative &&
      legacyMigrationPendingRef.current &&
      !legacyMigrationStartedRef.current
    ) {
      legacyMigrationStartedRef.current = true;
      const legacyOrder = Array.from(durablePinnedOrderRef.current);
      void enqueuePinnedPersist(
        { kind: 'migrate-legacy', order: legacyOrder },
        legacyOrder,
        ownerStamp,
      ).catch((err) => {
        log.warn('legacy pinned order migration failed; keeping the legacy copy', err);
      });
    }
    return unsubscribe;
  }, [enqueuePinnedPersist, ownerStamp, reconcilePinnedSnapshot]);

  const setStatus = useStableCallback((s: FilterStatus) => {
    setStatusState(s);
    persistStatus(s);
  });

  const toggleProject = useStableCallback((workingDir: string) => {
    select((prev) => nextProjectsAfterToggle(prev, workingDir, projectKeyScope));
  });

  const ensureProjectIncluded = useStableCallback((workingDir: string) => {
    void updateProjects(prev => includeProjectInFilter(prev, workingDir, projectKeyScope));
  });

  const captureProjectFilter = useStableCallback((projectKey: string) => {
    const restoreTasks = taskSelection.capture(projectKey);
    const restoreInbox = inboxSelection.capture(projectKey);
    if (!restoreTasks && !restoreInbox) return;
    return async () => {
      await Promise.all([restoreTasks?.(), restoreInbox?.()]);
    };
  });

  const setProjectsAll = useStableCallback(() => select(() => 'all'));

  const gc = useStableCallback((activeWorkingDirs: readonly string[], loadedRemoteCatalogs?: RemoteProjectCatalogs, remoteOnly = false) => {
      const localPlatform = projectKeyScope;
      void updateProjects((prev) => {
        if (prev === 'all') return prev;
        const active = keepUnavailableOrHiddenRemoteKeys(activeWorkingDirs, prev, localPlatform, loadedRemoteCatalogs, remoteOnly);
        return gcProjectsAgainstActive(prev, active, localPlatform);
      });
      setManualProjectOrderState((prev) => {
        if (prev.length === 0) return prev;
        const next = normalizeManualProjectOrder(
          prev,
          keepUnavailableOrHiddenRemoteKeys(activeWorkingDirs, prev, localPlatform, loadedRemoteCatalogs, remoteOnly),
          localPlatform,
        );
        if (next.length === prev.length && next.every((wd, index) => wd === prev[index]))
          return prev;
        persistManualProjectOrder(next, ownerId);
        return next;
      });
    });

  const projectsAsSet = useMemo<Set<string> | null>(
    () => (projects === 'all' ? null : new Set(projects)),
    [projects],
  );

  const setVendor = useStableCallback((v: FilterVendor) => {
    setVendorState(v);
    persistVendor(v, mode);
  });

  const toggleVendor = useStableCallback((key: string) => {
    setVendorState((previous) => {
      const next = nextVendorAfterToggle(previous, key);
      persistVendor(next, mode);
      return next;
    });
  });

  const setLastActivity = useStableCallback((next: FilterLastActivity) => {
    setLastActivityState(next);
    persistLastActivity(next, mode);
  });

  const setGroupBy = useStableCallback((next: FilterGroupBy) => {
    setGroupByState(next);
    persistGroupBy(next);
  });

  const setGroupDialogue = useStableCallback((next: boolean) => {
    setGroupDialogueState(next);
    persistGroupDialogue(next);
  });

  const setGroupAutomation = useStableCallback((next: boolean) => {
    setGroupAutomationState(next);
    persistGroupAutomation(next);
  });

  const setGroupIm = useStableCallback((next: boolean) => {
    setGroupImState(next);
    persistGroupIm(next);
  });

  const setGroupPlugin = useStableCallback((next: boolean) => {
    setGroupPluginState(next);
    persistGroupPlugin(next);
  });

  const setGroupDevice = useStableCallback((next: boolean) => {
    setGroupDeviceState(next);
    persistGroupDevice(next);
  });

  const setSortBy = useStableCallback((next: FilterSortBy) => {
    setSortByState(next);
    persistSortBy(next);
  });

  const setProjectOrder = useStableCallback((next: FilterProjectOrder) => {
    setProjectOrderState(next);
    persistProjectOrder(next);
  });

  const resetContentFilters = useStableCallback(() => {
    setPluginSources?.('all');
    setProjectsAll();
    setCreators((previous) => {
      if (previous === 'all' || previous === 'none') return previous;
      persistCreators('all', ownerId, mode);
      return 'all';
    });
    setVendorState('all');
    persistVendor('all', mode);
    setLastActivityState('all');
    persistLastActivity('all', mode);
  });

  const setManualProjectOrder = useStableCallback(
    (order: readonly string[], activeWorkingDirs: readonly string[]) => {
      setManualProjectOrderState((prev) => {
        const next = normalizeManualProjectOrder(
          order,
          activeWorkingDirs,
          projectKeyScope,
        );
        if (next.length === prev.length && next.every((wd, index) => wd === prev[index]))
          return prev;
        persistManualProjectOrder(next, ownerId);
        return next;
      });
    },
  );

  const setManualPinnedOrder = useStableCallback(
    (order: readonly string[], activeEntryIds: readonly string[], baseOrder: readonly string[]) => {
      if (pinnedSortByRef.current !== 'manual') return Promise.resolve();
      return updatePinnedOrder(
        () =>
          normalizeManualPinnedOrder(order, activeEntryIds, (entryId) =>
            sidebarPinnedEntryComparisonKey(entryId, projectKeyScope),
          ),
        (_latestOrder, nextOrder) => ({
          kind: 'reorder',
          baseOrder: Array.from(baseOrder),
          order: nextOrder,
        }),
      );
    },
  );

  const storedPinEntryId = (entryId: string) => {
    const identity = sidebarPinnedEntryComparisonKey(entryId, projectKeyScope);
    return latestPinnedOrderRef.current.find(
      id => sidebarPinnedEntryComparisonKey(id, projectKeyScope) === identity,
    ) ?? entryId;
  };

  const promotePin = useStableCallback((visibleEntryId: string) => {
    const entryId = storedPinEntryId(visibleEntryId);
    return updatePinnedOrder(
        (prev) => {
          const identity = sidebarPinnedEntryComparisonKey(
            entryId,
            projectKeyScope,
          );
          return [
            entryId,
            ...prev.filter(
              (id) =>
                sidebarPinnedEntryComparisonKey(id, projectKeyScope) !== identity,
            ),
          ];
        },
        () => ({ kind: 'promote', entryId }),
      );
  });

  const removePin = useStableCallback(async (visibleEntryId: string) => {
    const identity = sidebarPinnedEntryComparisonKey(visibleEntryId, projectKeyScope);
    const storedIds = latestPinnedOrderRef.current.filter(
      id => sidebarPinnedEntryComparisonKey(id, projectKeyScope) === identity,
    );
    await Promise.all([...new Set(storedIds)].map(entryId =>
      updatePinnedOrder(
        prev => prev.filter(id => id !== entryId),
        () => ({ kind: 'remove', entryId }),
      ),
    ));
  });

  const isSessionContentFiltered =
    status !== 'active' || projects !== 'all' || vendor !== 'all' || lastActivity !== 'all' || creators !== 'all' || hideAutomations || hideIm || hideTaskCreated || hideGroupChat || pluginSources !== 'all';

  const isFilterActive = isSessionContentFiltered || (groupBy !== 'flat' && hideEmptyProjects) || groupBy !== 'project' || sortBy !== 'recency';

  const inbox = useMemo(() => {
    const visibleProjects = removeProjectsFromFilter(inboxProjects, hiddenProjectKeys, projectKeyScope);
    return {
      projects: visibleProjects,
      projectsAsSet: visibleProjects === 'all' ? null : new Set(visibleProjects),
      creators: normalizeTaskCreators(inboxStoredCreators, creatorOptions),
      vendor: inboxVendor,
      lastActivity: inboxLastActivity,
      hideAutomations: inboxHideAutomations,
      hideIm: inboxHideIm,
      hideTaskCreated: inboxHideTaskCreated,
      hideGroupChat: inboxHideGroupChat,
    };
  }, [inboxProjects, hiddenProjectKeys, projectKeyScope, inboxStoredCreators, creatorOptions, inboxVendor, inboxLastActivity, inboxHideAutomations, inboxHideIm, inboxHideTaskCreated, inboxHideGroupChat]);

  return {
    inbox,
    hideAutomations,
    setHideAutomations,
    hideIm,
    setHideIm,
    hideTaskCreated,
    setHideTaskCreated,
    hideGroupChat,
    setHideGroupChat,
    hideEmptyProjects,
    setHideEmptyProjects,
    creators,
    creatorOptions,
    pluginSources,
    setPluginSources,
    toggleCreator,
    setCreatorsAll,
    setCreatorsNone,
    status,
    projects,
    projectsAsSet,
    isFilterActive,
    isSessionContentFiltered,
    vendor,
    lastActivity,
    groupBy,
    groupDialogue,
    groupAutomation,
    groupIm,
    groupPlugin,
    groupDevice,
    sortBy,
    pinnedSortBy,
    projectOrder,
    manualProjectOrder,
    manualPinnedOrder,
    setStatus,
    toggleProject,
    ensureProjectIncluded,
    captureProjectFilter,
    setProjectsAll,
    gc,
    setVendor,
    toggleVendor,
    setLastActivity,
    setGroupBy,
    setGroupDialogue,
    setGroupAutomation,
    setGroupIm,
    setGroupPlugin,
    setGroupDevice,
    setSortBy,
    setPinnedSortBy,
    setProjectOrder,
    resetContentFilters,
    setManualProjectOrder,
    setManualPinnedOrder,
    promotePin,
    removePin,
  };
}
