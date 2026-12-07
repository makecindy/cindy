import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { readSidebarOwnerStorage, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';

const log = createLogger('UseAutomationGroupCollapsed');

const STORAGE_KEY = 'cc-agent.sidebar.collapsedAutomationGroups';

interface StoredEntry {
  collapsed: boolean;
  lastSeenAt: string;
}

type Stored = Record<string, StoredEntry>;

function loadStored(ownerId: string | null): Stored {
  try {
    const raw = readSidebarOwnerStorage(STORAGE_KEY, ownerId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Stored = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (value && typeof value === 'object') {
          const entry = value as Partial<StoredEntry>;
          if (typeof entry.collapsed === 'boolean' && typeof entry.lastSeenAt === 'string') {
            out[key] = { collapsed: entry.collapsed, lastSeenAt: entry.lastSeenAt };
          }
        }
      }
      return out;
    }
    return {};
  } catch (err) {
    log.warn('failed to load stored state:', err);
    return {};
  }
}

function writeStored(next: Stored, ownerId: string | null): void {
  if (!writeSidebarOwnerStorage(STORAGE_KEY, ownerId, JSON.stringify(next))) {
    log.warn('failed to write stored state');
  }
}

function isEntryCollapsed(entry: StoredEntry | undefined): boolean {
  return entry ? entry.collapsed : true;
}

function resolveStoredEntry(
  stored: Stored,
  groupKey: string,
  legacyGroupKey?: string,
): { entry: StoredEntry | undefined; migrated: boolean } {
  const entry = stored[groupKey];
  if (entry || !legacyGroupKey) return { entry, migrated: false };
  const legacyEntry = stored[legacyGroupKey];
  if (!legacyEntry) return { entry: undefined, migrated: false };
  stored[groupKey] = { ...legacyEntry };
  return { entry: stored[groupKey], migrated: true };
}

export function isAutomationGroupCollapsed(
  groupKey: string,
  ownerId: string | null,
  legacyGroupKey?: string,
): boolean {
  const stored = loadStored(ownerId);
  const resolved = resolveStoredEntry(stored, groupKey, legacyGroupKey);
  if (resolved.migrated) writeStored(stored, ownerId);
  return isEntryCollapsed(resolved.entry);
}

export function setAutomationGroupCollapsed(
  groupKey: string,
  collapsed: boolean,
  ownerId: string | null,
  legacyGroupKey?: string,
): void {
  setAutomationGroupsCollapsed(
    [groupKey],
    collapsed,
    ownerId,
    legacyGroupKey ? new Map([[groupKey, legacyGroupKey]]) : undefined,
  );
}

export function setAutomationGroupsCollapsed(
  groupKeys: readonly string[],
  collapsed: boolean,
  ownerId: string | null,
  legacyGroupKeys?: ReadonlyMap<string, string>,
): void {
  if (groupKeys.length === 0) return;
  const stored = loadStored(ownerId);
  const lastSeenAt = new Date().toISOString();
  let changed = false;
  for (const groupKey of groupKeys) {
    const legacyGroupKey = legacyGroupKeys?.get(groupKey);
    const resolved = resolveStoredEntry(stored, groupKey, legacyGroupKey);
    if (resolved.migrated) changed = true;
    if (collapsed && legacyGroupKey) {
      if (stored[groupKey]?.collapsed !== true) {
        stored[groupKey] = { collapsed: true, lastSeenAt };
        changed = true;
      }
      continue;
    }
    const wasCollapsed = isEntryCollapsed(resolved.entry);
    if (wasCollapsed === collapsed) continue;
    changed = true;
    if (collapsed) {
      delete stored[groupKey];
    } else {
      stored[groupKey] = { collapsed: false, lastSeenAt };
    }
  }
  if (changed) writeStored(stored, ownerId);
}

export function useAutomationGroupCollapsed(
  groupKey: string,
  legacyGroupKey?: string,
): readonly [boolean, () => void] {
  const { dataOwnerId: ownerId, generation: ownerGeneration } = getDataOwnerGeneration();
  const [collapsed, setCollapsedState] = useState(() =>
    isAutomationGroupCollapsed(groupKey, ownerId, legacyGroupKey),
  );
  const committedBindingRef = useRef({ groupKey, legacyGroupKey, ownerId });

  useLayoutEffect(() => {
    const committedBinding = committedBindingRef.current;
    if (
      committedBinding.groupKey === groupKey &&
      committedBinding.legacyGroupKey === legacyGroupKey &&
      committedBinding.ownerId === ownerId
    ) {
      return;
    }
    committedBindingRef.current = { groupKey, legacyGroupKey, ownerId };
    setCollapsedState(isAutomationGroupCollapsed(groupKey, ownerId, legacyGroupKey));
  }, [groupKey, legacyGroupKey, ownerId]);

  const toggle = useCallback(() => {
    const ownerAtRender = { dataOwnerId: ownerId, generation: ownerGeneration };
    const isCurrentBinding = (): boolean => {
      const currentBinding = committedBindingRef.current;
      return (
        currentBinding.groupKey === groupKey &&
        currentBinding.legacyGroupKey === legacyGroupKey &&
        currentBinding.ownerId === ownerId &&
        isDataOwnerGenerationCurrent(ownerAtRender)
      );
    };
    if (!isCurrentBinding()) return;
    setCollapsedState((prev) => {
      if (!isCurrentBinding()) return prev;
      const next = !prev;
      setAutomationGroupCollapsed(groupKey, next, ownerId, legacyGroupKey);
      return next;
    });
  }, [groupKey, legacyGroupKey, ownerGeneration, ownerId]);
  return [collapsed, toggle] as const;
}

export function useAutomationGroupsCollapsed(
  groupKeys: readonly string[],
  projectionScope: string,
  legacyGroupKeys?: ReadonlyMap<string, string>,
): readonly [
  boolean,
  (collapsed: boolean) => void,
  (groupKey: string) => boolean,
  (groupKey: string, collapsed: boolean) => void,
] {
  const { dataOwnerId: ownerId, generation: ownerGeneration } = getDataOwnerGeneration();
  const [memoryCollapsedByGroup, setMemoryCollapsedByGroup] = useState<Record<string, boolean>>({});

  useLayoutEffect(() => {
    setMemoryCollapsedByGroup({});
  }, [ownerGeneration, ownerId, projectionScope]);

  const isCollapsed = useCallback(
    (groupKey: string): boolean => {
      const memoryCollapsed = memoryCollapsedByGroup[groupKey];
      return typeof memoryCollapsed === 'boolean'
        ? memoryCollapsed
        : isAutomationGroupCollapsed(groupKey, ownerId, legacyGroupKeys?.get(groupKey));
    },
    [legacyGroupKeys, memoryCollapsedByGroup, ownerId],
  );
  const allCollapsed = groupKeys.every(isCollapsed);
  const setAllCollapsed = useCallback(
    (collapsed: boolean) => {
      const ownerAtRender = { dataOwnerId: ownerId, generation: ownerGeneration };
      if (!isDataOwnerGenerationCurrent(ownerAtRender)) return;
      setMemoryCollapsedByGroup((current) => {
        const next = { ...current };
        for (const groupKey of groupKeys) next[groupKey] = collapsed;
        return next;
      });
      setAutomationGroupsCollapsed(groupKeys, collapsed, ownerId, legacyGroupKeys);
    },
    [groupKeys, legacyGroupKeys, ownerGeneration, ownerId],
  );
  const setCollapsed = useCallback(
    (groupKey: string, collapsed: boolean) => {
      const ownerAtRender = { dataOwnerId: ownerId, generation: ownerGeneration };
      if (!isDataOwnerGenerationCurrent(ownerAtRender)) return;
      setMemoryCollapsedByGroup((current) => ({ ...current, [groupKey]: collapsed }));
      setAutomationGroupCollapsed(groupKey, collapsed, ownerId, legacyGroupKeys?.get(groupKey));
    },
    [legacyGroupKeys, ownerGeneration, ownerId],
  );
  return [allCollapsed, setAllCollapsed, isCollapsed, setCollapsed] as const;
}
