import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createLogger } from '@/lib/logger';
import { readSidebarOwnerStorage, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { normalizeProjectKey, projectKeyComparisonKey } from '../lib/projectGrouping';

const log = createLogger('UseCollapsedProjects');

const STORAGE_KEY = 'cc-agent.sidebar.collapsedProjects';
const GC_DAYS = 30;
const GC_MS = GC_DAYS * 24 * 60 * 60 * 1000;

interface StoredEntry {
  collapsed: true;
  lastSeenAt: string;
}

type Stored = Record<string, StoredEntry>;

function storedProjectKeyForIdentity(
  stored: Stored,
  projectKeyOrWorkingDir: string,
  localPlatform: ProjectKeyComparisonScope,
): string | null {
  const projectKey = normalizeProjectKey(projectKeyOrWorkingDir);
  if (!projectKey) return null;
  const identity = projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey;
  return (
    Object.keys(stored).find(
      (storedKey) => (projectKeyComparisonKey(storedKey, localPlatform) ?? storedKey) === identity,
    ) ?? null
  );
}

interface UseCollapsedProjectsReturn {
  collapsed: Set<string>;
  toggle: (projectKeyOrWorkingDir: string) => void;
  expand: (projectKeyOrWorkingDir: string) => void;
  setCollapsed: (projectKeyOrWorkingDir: string, collapsed: boolean) => void;
  collapseAll: () => void;
  expandAll: () => void;
  isAllCollapsed: boolean;
}

function loadFromStorage(ownerId: string | null, localPlatform: ProjectKeyComparisonScope): Stored {
  try {
    const raw = readSidebarOwnerStorage(STORAGE_KEY, ownerId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Stored = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v && typeof v === 'object') {
          const entry = v as Partial<StoredEntry>;
          if (entry.collapsed === true && typeof entry.lastSeenAt === 'string') {
            const projectKey = normalizeProjectKey(k);
            if (projectKey) {
              const storedKey = storedProjectKeyForIdentity(out, projectKey, localPlatform);
              if (storedKey == null) {
                out[projectKey] = { collapsed: true, lastSeenAt: entry.lastSeenAt };
              } else if (
                new Date(entry.lastSeenAt).getTime() >
                new Date(out[storedKey]!.lastSeenAt).getTime()
              ) {
                out[storedKey] = { collapsed: true, lastSeenAt: entry.lastSeenAt };
              }
            }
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

function writeToStorage(next: Stored, ownerId: string | null): void {
  if (!writeSidebarOwnerStorage(STORAGE_KEY, ownerId, JSON.stringify(next))) {
    log.warn('failed to write stored state');
  }
}

export function useCollapsedProjects(
  activeWorkingDirs: readonly string[],
  ownerId: string | null,
  localPlatform: ProjectKeyComparisonScope = '',
): UseCollapsedProjectsReturn {
  const [stored, setStored] = useState<Stored>(() => loadFromStorage(ownerId, localPlatform));
  const loadedOwnerRef = useRef(ownerId);
  const currentOwnerRef = useRef(ownerId);
  currentOwnerRef.current = ownerId;

  const activeDirsRef = useRef<readonly string[]>(activeWorkingDirs);
  activeDirsRef.current = activeWorkingDirs;

  const updateForOwner = useCallback(
    (updater: (prev: Stored, writeOwnerId: string | null) => Stored) => {
      const expectedOwnerId = ownerId;
      if (currentOwnerRef.current !== expectedOwnerId) return;
      setStored((prev) =>
        currentOwnerRef.current === expectedOwnerId ? updater(prev, expectedOwnerId) : prev,
      );
    },
    [ownerId],
  );

  useLayoutEffect(() => {
    const cutoff = Date.now() - GC_MS;
    const activeSet = new Set(
      activeDirsRef.current.map(
        (projectKey) => projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
      ),
    );
    const ownerChanged = loadedOwnerRef.current !== ownerId;
    const ownerStored = ownerChanged ? loadFromStorage(ownerId, localPlatform) : null;
    loadedOwnerRef.current = ownerId;
    setStored((prev) => {
      const source = ownerStored ?? prev;
      const next: Stored = {};
      let changed = false;
      for (const [dir, entry] of Object.entries(source)) {
        const lastSeen = new Date(entry.lastSeenAt).getTime();
        const fresh = Number.isFinite(lastSeen) && lastSeen >= cutoff;
        const identity = projectKeyComparisonKey(dir, localPlatform) ?? dir;
        if (fresh || activeSet.has(identity)) {
          next[dir] = entry;
        } else {
          changed = true;
        }
      }
      if (changed) {
        writeToStorage(next, ownerId);
        return next;
      }
      return source;
    });
  }, [localPlatform, ownerId]);

  const collapsed = useMemo(() => {
    const activeProjectKeyByIdentity = new Map<string, string>();
    for (const activeWorkingDir of activeWorkingDirs) {
      const projectKey = normalizeProjectKey(activeWorkingDir);
      if (!projectKey) continue;
      const identity = projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey;
      if (!activeProjectKeyByIdentity.has(identity)) {
        activeProjectKeyByIdentity.set(identity, projectKey);
      }
    }

    return new Set(
      Object.keys(stored).map((storedProjectKey) => {
        const identity =
          projectKeyComparisonKey(storedProjectKey, localPlatform) ?? storedProjectKey;
        return activeProjectKeyByIdentity.get(identity) ?? storedProjectKey;
      }),
    );
  }, [activeWorkingDirs, localPlatform, stored]);

  const toggle = useCallback(
    (projectKeyOrWorkingDir: string) => {
      const projectKey = normalizeProjectKey(projectKeyOrWorkingDir);
      if (!projectKey) return;
      updateForOwner((prev, writeOwnerId) => {
        const next: Stored = { ...prev };
        const storedKey = storedProjectKeyForIdentity(next, projectKey, localPlatform);
        if (storedKey != null) {
          delete next[storedKey];
        } else {
          next[projectKey] = { collapsed: true, lastSeenAt: new Date().toISOString() };
        }
        writeToStorage(next, writeOwnerId);
        return next;
      });
    },
    [localPlatform, updateForOwner],
  );

  const expand = useCallback(
    (projectKeyOrWorkingDir: string) => {
      const projectKey = normalizeProjectKey(projectKeyOrWorkingDir);
      if (!projectKey) return;
      updateForOwner((prev, writeOwnerId) => {
        const storedKey = storedProjectKeyForIdentity(prev, projectKey, localPlatform);
        if (storedKey == null) return prev;
        const next: Stored = { ...prev };
        delete next[storedKey];
        writeToStorage(next, writeOwnerId);
        return next;
      });
    },
    [localPlatform, updateForOwner],
  );

  const setCollapsed = useCallback(
    (projectKeyOrWorkingDir: string, nextCollapsed: boolean) => {
      const projectKey = normalizeProjectKey(projectKeyOrWorkingDir);
      if (!projectKey) return;
      updateForOwner((prev, writeOwnerId) => {
        const storedKey = storedProjectKeyForIdentity(prev, projectKey, localPlatform);
        const isCollapsed = storedKey != null;
        if (isCollapsed === nextCollapsed) return prev;
        const next: Stored = { ...prev };
        if (nextCollapsed) {
          next[projectKey] = { collapsed: true, lastSeenAt: new Date().toISOString() };
        } else if (storedKey != null) {
          delete next[storedKey];
        }
        writeToStorage(next, writeOwnerId);
        return next;
      });
    },
    [localPlatform, updateForOwner],
  );

  const collapseAll = useCallback(() => {
    updateForOwner((prev, writeOwnerId) => {
      const now = new Date().toISOString();
      const next: Stored = { ...prev };
      for (const dir of activeDirsRef.current) {
        const projectKey = normalizeProjectKey(dir);
        if (!projectKey) continue;
        const storedKey = storedProjectKeyForIdentity(next, projectKey, localPlatform);
        next[storedKey ?? projectKey] = { collapsed: true, lastSeenAt: now };
      }
      writeToStorage(next, writeOwnerId);
      return next;
    });
  }, [localPlatform, updateForOwner]);

  const expandAll = useCallback(() => {
    updateForOwner((prev, writeOwnerId) => {
      const next: Stored = { ...prev };
      for (const dir of activeDirsRef.current) {
        const projectKey = normalizeProjectKey(dir);
        if (!projectKey) continue;
        const storedKey = storedProjectKeyForIdentity(next, projectKey, localPlatform);
        if (storedKey != null) delete next[storedKey];
      }
      writeToStorage(next, writeOwnerId);
      return next;
    });
  }, [localPlatform, updateForOwner]);

  const collapsedComparisonKeys = useMemo(
    () =>
      new Set(
        Array.from(collapsed).map(
          (projectKey) => projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
        ),
      ),
    [collapsed, localPlatform],
  );

  const isAllCollapsed = useMemo(
    () =>
      activeWorkingDirs.length > 0 &&
      activeWorkingDirs.every((d) => {
        const projectKey = normalizeProjectKey(d);
        if (!projectKey) return false;
        return collapsedComparisonKeys.has(
          projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
        );
      }),
    [activeWorkingDirs, collapsedComparisonKeys, localPlatform],
  );

  return { collapsed, toggle, expand, setCollapsed, collapseAll, expandAll, isAllCollapsed };
}
