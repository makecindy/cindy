import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { AgentKind, Session, WorkspaceKind } from '@/lib/ccAgent.types';
import type { PLUGIN_ENGINE_AGENT_KIND } from '../../shared/pluginEngines';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
} from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import * as sessionService from '@/lib/sessionService';
import type { ListStatusFilter } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { getDraft, getDraftPermissionPreference } from '@/state/newMakerDraft';

interface UseCCSessionsOptions {
  includeArchived?: ListStatusFilter;
}

interface UseCCSessionsReturn {
  sessions: Session[];
  isLoading: boolean;
  error: Error | null;
  effectiveIncludeArchived: ListStatusFilter;
  createSession: (opts?: {
    id?: string;
    model?: string;
    effort?: string;
    workingDir?: string;
    localPluginWorktree?: NonNullable<Parameters<typeof sessionService.create>[0]>['localPluginWorktree'];
    workspaceKind?: WorkspaceKind;
    permissionMode?: string;
    fastMode?: boolean | 'ultrafast';
    planModeEnabled?: boolean;
    agentKind?: AgentKind | typeof PLUGIN_ENGINE_AGENT_KIND;
    extraDirs?: string[];
    writableDirs?: string[];
    remoteHostId?: string;
    agentDeviceId?: string;
    providerId?: string | null;
    source?: 'cindy-make';
  }, onCreateError?: (error: unknown) => void) => Promise<Session | null>;
  refreshSessions: () => Promise<Session[]>;
  patchLocal: (id: string, patch: Partial<Session>) => void;
}

interface SnapshotState {
  data: Session[] | null;
  filter: ListStatusFilter;
}

function createSessionBucketLoad(filter: ListStatusFilter, settle: (error: Error | null) => void) {
  let revision = 0;
  return {
    load() {
      const current = ++revision;
      void sessionsStore.ensureByFilter(filter).then(
        () => { if (current === revision) settle(null); },
        (error: unknown) => {
          if (current === revision) settle(error instanceof Error ? error : new Error(String(error)));
        },
      );
    },
    dispose() { revision += 1; },
  };
}

export function useCCSessions(options?: UseCCSessionsOptions): UseCCSessionsReturn {
  const filter: ListStatusFilter = options?.includeArchived ?? 'active';
  const patchOwner = getDataOwnerGeneration();

  const [snapshotState, setSnapshotState] = useState<SnapshotState>(() => ({
    data: sessionsStore.getByFilter(filter),
    filter,
  }));
  const [isLoading, setIsLoading] = useState<boolean>(snapshotState.data === null);
  const [error, setError] = useState<Error | null>(null);

  const hasAnySnapshotRef = useRef(snapshotState.data !== null);
  hasAnySnapshotRef.current = snapshotState.data !== null;

  useEffect(() => {
    const cached = sessionsStore.getByFilter(filter);
    if (cached !== null) {
      setSnapshotState((previous) =>
        previous.data === cached && previous.filter === filter ? previous : { data: cached, filter },
      );
      setIsLoading(false);
      setError(null);
    } else if (!hasAnySnapshotRef.current) {
      setIsLoading(true);
    }

    const releaseFilter = sessionsStore.retainFilter?.(filter);
    const bucketLoad = createSessionBucketLoad(filter, (loadError) => {
      setError(loadError);
      if (loadError) setIsLoading(false);
    });
    const unsub = sessionsStore.subscribe((change) => {
      const next = sessionsStore.getByFilter(filter);
      if (change === 'reset') {
        hasAnySnapshotRef.current = false;
        setSnapshotState({ data: null, filter });
        setIsLoading(true);
        setError(null);
        bucketLoad.load();
        return;
      }
      if (next !== null) {
        setSnapshotState((previous) =>
          previous.data === next && previous.filter === filter ? previous : { data: next, filter },
        );
        setIsLoading(false);
        setError(null);
      }
    });

    if (sessionsStore.getByFilter(filter) === null) {
      bucketLoad.load();
    }
    return () => {
      bucketLoad.dispose();
      unsub();
      releaseFilter?.();
    };
  }, [filter]);

  const createSession = useCallback(
    async (opts?: {
      id?: string;
      model?: string;
      effort?: string;
      workingDir?: string;
      localPluginWorktree?: NonNullable<Parameters<typeof sessionService.create>[0]>['localPluginWorktree'];
      workspaceKind?: WorkspaceKind;
      permissionMode?: string;
      fastMode?: boolean | 'ultrafast';
      planModeEnabled?: boolean;
      agentKind?: AgentKind | typeof PLUGIN_ENGINE_AGENT_KIND;
      extraDirs?: string[];
      writableDirs?: string[];
      remoteHostId?: string;
      agentDeviceId?: string;
      providerId?: string | null;
      source?: 'cindy-make';
      provisional?: boolean;
    }, onCreateError?: (error: unknown) => void): Promise<Session | null> => {
      const worktreeOwner = opts?.localPluginWorktree ? getDataOwnerGeneration() : null;
      try {
        const newSession = await sessionService.create({
          permissionMode: getDraftPermissionPreference(getDraft()),
          fastMode: false,
          ...opts,
        });
        if (worktreeOwner && !isDataOwnerGenerationCurrent(worktreeOwner)) return null;
        sessionsStore.prependCreated(newSession);
        return newSession;
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
        onCreateError?.(err);
        return null;
      }
    },
    [],
  );

  const refreshSessions = useCallback(() => {
    const owner = getDataOwnerGeneration();
    return sessionsStore.forceRefresh(filter, () => isDataOwnerIdCurrent(owner));
  }, [filter]);

  const patchLocal = useCallback(
    (id: string, patch: Partial<Session>) => {
      if (!isDataOwnerGenerationCurrent(patchOwner) || getStickySessionDeviceId(id)) return;
      sessionsStore.patchLocal(id, patch);
    },
    [patchOwner],
  );

  return {
    sessions: snapshotState.data ?? [],
    effectiveIncludeArchived: snapshotState.filter,
    isLoading,
    error,
    createSession,
    refreshSessions,
    patchLocal,
  };
}

function sessionUpdatedAtSortKey(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return '';
}

export function useCCSessionById(
  sessionId: string | undefined,
  filter: ListStatusFilter = 'active',
): Session | null {
  useEffect(() => {
    const releaseFilter = sessionsStore.retainFilter?.(filter);
    if (sessionsStore.getByFilter(filter) === null) {
      void sessionsStore.ensureByFilter(filter).catch(() => undefined);
    }
    return () => {
      releaseFilter?.();
    };
  }, [filter]);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      sessionsStore.subscribe((change) => {
        if (change === 'reset') {
          void sessionsStore.ensureByFilter(filter).catch(() => undefined);
        }
        onStoreChange();
      }),
    [filter],
  );

  const getSnapshot = useCallback((): Session | null => {
    if (!sessionId) return null;
    const list = sessionsStore.getByFilter(filter);
    if (!list) return null;
    return list.find((s) => s.id === sessionId) ?? null;
  }, [filter, sessionId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useCCSessionActions(filter: ListStatusFilter = 'active') {
  const patchOwner = getDataOwnerGeneration();
  const refreshSessions = useCallback(() => {
    const owner = getDataOwnerGeneration();
    return sessionsStore.forceRefresh(filter, () => isDataOwnerIdCurrent(owner));
  }, [filter]);
  const patchLocal = useCallback(
    (id: string, patch: Partial<Session>) => {
      if (!isDataOwnerGenerationCurrent(patchOwner) || getStickySessionDeviceId(id)) return;
      sessionsStore.patchLocal(id, patch);
    },
    [patchOwner],
  );
  return useMemo(() => ({ refreshSessions, patchLocal }), [refreshSessions, patchLocal]);
}

export function useCCSessionsSummary(options?: UseCCSessionsOptions): {
  hasSessions: boolean;
  isLoading: boolean;
  error: Error | null;
  createSession: UseCCSessionsReturn['createSession'];
} {
  const filter: ListStatusFilter = options?.includeArchived ?? 'active';
  const [isLoading, setIsLoading] = useState<boolean>(() => sessionsStore.getByFilter(filter) === null);
  const [error, setError] = useState<Error | null>(null);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const releaseFilter = sessionsStore.retainFilter?.(filter);
      const bucketLoad = createSessionBucketLoad(filter, (loadError) => {
        setError(loadError);
        setIsLoading(false);
      });
      const unsubscribe = sessionsStore.subscribe((change) => {
        if (change === 'reset') {
          setIsLoading(true);
          setError(null);
          bucketLoad.load();
        } else if (sessionsStore.getByFilter(filter) !== null) {
          setIsLoading(false);
          setError(null);
        }
        onStoreChange();
      });
      const needsLoad = sessionsStore.getByFilter(filter) === null;
      setIsLoading(needsLoad);
      setError(null);
      if (needsLoad) bucketLoad.load();
      return () => {
        bucketLoad.dispose();
        unsubscribe();
        releaseFilter?.();
      };
    },
    [filter],
  );

  const getHasSessions = useCallback((): boolean => {
    const list = sessionsStore.getByFilter(filter);
    return Array.isArray(list) && list.length > 0;
  }, [filter]);

  const hasSessions = useSyncExternalStore(subscribe, getHasSessions, getHasSessions);

  const createSession = useCallback<UseCCSessionsReturn['createSession']>(
    async (opts = {}, onCreateError) => {
      const worktreeOwner = opts?.localPluginWorktree ? getDataOwnerGeneration() : null;
      try {
        const newSession = await sessionService.create({
          permissionMode: getDraftPermissionPreference(getDraft()),
          fastMode: false,
          ...opts,
        });
        if (worktreeOwner && !isDataOwnerGenerationCurrent(worktreeOwner)) return null;
        sessionsStore.prependCreated(newSession);
        return newSession;
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
        onCreateError?.(err);
        return null;
      }
    },
    [],
  );

  return { hasSessions, isLoading, error, createSession };
}

let cachedAllStatusesActive: Session[] | null = null;
let cachedAllStatusesArchived: Session[] | null = null;
let cachedAllStatusesMerged: Session[] = [];

function mergeAllStatusesSessions(active: Session[], archived: Session[]): Session[] {
  if (active === cachedAllStatusesActive && archived === cachedAllStatusesArchived) {
    return cachedAllStatusesMerged;
  }
  const byId = new Map<string, Session>();
  for (let i = 0; i < archived.length; i += 1) {
    const session = archived[i];
    byId.set(session.id, session);
  }
  for (let i = 0; i < active.length; i += 1) {
    const session = active[i];
    byId.set(session.id, session);
  }
  const entries = new Array<{ session: Session; key: string }>(byId.size);
  let index = 0;
  for (const session of byId.values()) {
    entries[index] = { session, key: sessionUpdatedAtSortKey(session.updatedAt) };
    index += 1;
  }
  entries.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  const merged = new Array<Session>(entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    merged[i] = entries[i].session;
  }
  cachedAllStatusesActive = active;
  cachedAllStatusesArchived = archived;
  cachedAllStatusesMerged = merged;
  return merged;
}

export function useCCSessionsAllStatuses(): Session[] {
  const active = useCCSessions({ includeArchived: 'active' });
  const archived = useCCSessions({ includeArchived: 'archived' });
  return useMemo(
    () => mergeAllStatusesSessions(active.sessions, archived.sessions),
    [active.sessions, archived.sessions],
  );
}
