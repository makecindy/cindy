import { readLocalSessionInFlight } from '@/lib/localSessionReadFlight';
import { worktreeCreationStore } from '@/lib/worktreeCreationStore';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { WorktreeMeta } from '@/lib/worktree.types';
import { createLogger } from '@/lib/logger';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  isDataOwnerPushCurrent,
  type DataOwnerGeneration,
} from './dataOwnerGeneration';

interface ObservedWorktree {
  owner: DataOwnerGeneration;
  info: { workdir: string; branch: string | null } | null;
}

function createObservedStore() {
  const entries = new Map<string, ObservedWorktree>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    has(sessionId: string) {
      const entry = entries.get(sessionId);
      return Boolean(entry && isDataOwnerIdCurrent(entry.owner));
    },
    get(sessionId: string) {
      const entry = entries.get(sessionId);
      return entry && isDataOwnerIdCurrent(entry.owner) ? entry.info : null;
    },
    set(sessionId: string, owner: DataOwnerGeneration, info: ObservedWorktree['info'] | null) {
      const previous = entries.get(sessionId);
      if (
        previous &&
        isDataOwnerIdCurrent(previous.owner) &&
        previous.info?.workdir === info?.workdir &&
        previous.info?.branch === info?.branch
      )
        return;
      entries.set(sessionId, { owner, info });
      listeners.get(sessionId)?.forEach((listener) => listener());
    },
    subscribe(sessionId: string, listener: () => void) {
      const group = listeners.get(sessionId) ?? new Set<() => void>();
      listeners.set(sessionId, group);
      group.add(listener);
      return () => {
        group.delete(listener);
        if (group.size === 0) listeners.delete(sessionId);
      };
    },
  };
}

const log = createLogger('WorktreeContext');
interface WorktreeContextValue {
  metas: Record<string, WorktreeMeta>;
  rawMetas: Record<string, WorktreeMeta>;
  reportLiveness: (meta: WorktreeMeta, live: boolean) => void;
  observed: ReturnType<typeof createObservedStore>;
  refreshObserved: (sessionId: string, mode?: 'recent' | 'history') => Promise<void>;
  refreshSession: (sessionId: string) => Promise<void>;
}

const WorktreeContext = createContext<WorktreeContextValue | null>(null);

const unavailableWorktrees: WorktreeContextValue = {
  metas: {},
  rawMetas: {},
  reportLiveness: () => {},
  observed: createObservedStore(),
  refreshObserved: async () => {},
  refreshSession: async () => {},
};

export function UnavailableWorktreeProvider({ children }: { children: ReactNode }) {
  return <WorktreeContext.Provider value={unavailableWorktrees}>{children}</WorktreeContext.Provider>;
}


export function WorktreeProvider({ children }: { children: ReactNode }) {
  const [observed] = useState(createObservedStore);
  const observedRequests = useRef(
    new Map<
      string,
      { owner: DataOwnerGeneration; queued: boolean; history: boolean; promise: Promise<void> }
    >(),
  );
  const refreshObserved = useCallback(
    (sessionId: string, mode: 'recent' | 'history' = 'history'): Promise<void> => {
      const pending = observedRequests.current.get(sessionId);
      if (pending && isDataOwnerGenerationCurrent(pending.owner)) {
        pending.queued = true;
        pending.history ||= mode === 'history';
        return pending.promise;
      }
      const owner = getDataOwnerGeneration();
      const request = {
        owner,
        queued: false,
        history: mode === 'history',
        promise: Promise.resolve(),
      };
      const isCurrent = () =>
        observedRequests.current.get(sessionId) === request && isDataOwnerGenerationCurrent(owner);
      observedRequests.current.set(sessionId, request);
      request.promise = (async () => {
        do {
          request.queued = false;
          try {
            const session = await readLocalSessionInFlight(sessionId);
            if (!isCurrent()) return;
            if (!session || session.remoteHostId || session.deviceLinkDeviceId) return;
            let found: ObservedWorktree['info'] = null;
            if (request.history || !observed.has(sessionId)) {
              found = await window.electronAPI.gitContext.findLinkedWorktree({ sessionId });
            } else {
              const recent = await window.electronAPI.gitContext.getForSession({
                sessionId,
                workingDir: null,
                worktreePath: null,
              });
              if (!isCurrent()) return;
              const previous = observed.get(sessionId);
              const candidate = recent.source === 'telemetry' ? recent.workdir : null;
              const paths = new Set(
                [candidate, previous?.workdir].filter((p): p is string => Boolean(p)),
              );
              for (const cwd of paths) {
                const detected = await window.electronAPI.worktreeDetectCwd({ cwd });
                if (!isCurrent()) return;
                if (detected.isInsideWorktree) {
                  found = {
                    workdir: detected.repoRoot ?? cwd,
                    branch: detected.currentBranch ?? null,
                  };
                  break;
                }
              }
              if (!found && previous) {
                found = await window.electronAPI.gitContext.findLinkedWorktree({ sessionId });
              }
            }
            if (!isCurrent()) return;
            if (request.queued) continue;
            observed.set(sessionId, owner, found?.workdir ? found : null);
          } catch {
          }
        } while (request.queued && isCurrent());
      })().finally(() => {
        if (observedRequests.current.get(sessionId) === request)
          observedRequests.current.delete(sessionId);
      });
      return request.promise;
    },
    [observed],
  );
  useEffect(
    () => () => {
      observedRequests.current.clear();
    },
    [],
  );
  const [snapshot, setSnapshot] = useState<{
    metas: Record<string, WorktreeMeta>;
    invalid: Set<string>;
  }>({ metas: {}, invalid: new Set() });
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  useEffect(() => {
    return window.electronAPI?.localDb?.messages?.onCreated?.(
      ({ sessionId, message }, ownerStamp) => {
        if (!sessionId || !isDataOwnerPushCurrent(ownerStamp)) return;
        if (message.role !== 'tool_use' && message.role !== 'tool_result') return;
        const current = snapshotRef.current;
        if (current.metas[sessionId] && !current.invalid.has(sessionId)) return;
        void refreshObserved(sessionId, 'recent');
      },
    );
  }, [refreshObserved]);
  const fullRefreshGenerationRef = useRef(0);
  const eventGenerationRef = useRef(0);
  const sessionEventGenerationsRef = useRef(new Map<string, number>());
  const refresh = useCallback(async () => {
    const myTurn = ++fullRefreshGenerationRef.current;
    const eventGenerationAtStart = eventGenerationRef.current;
    try {
      const list = await window.electronAPI.worktreeListAll();
      if (myTurn !== fullRefreshGenerationRef.current) return;
      const entries = (list ?? []).filter((meta) => meta?.sessionId && meta.path);
      const mergeSnapshot = (next: Record<string, WorktreeMeta>) =>
        setSnapshot((current) => {
          if (myTurn !== fullRefreshGenerationRef.current) return current;
          const merged = { ...next };
          for (const [sessionId, generation] of sessionEventGenerationsRef.current) {
            if (generation <= eventGenerationAtStart) continue;
            if (current.metas[sessionId]) merged[sessionId] = current.metas[sessionId];
            else delete merged[sessionId];
          }
          return { ...current, metas: merged };
        });
      mergeSnapshot(Object.fromEntries(entries.map((meta) => [meta.sessionId, meta])));
    } catch (err) {
      log.warn('refresh failed:', err);
    }
  }, []);

  const refreshSession = useCallback(async (sessionId: string) => {
    const getForSession = window.electronAPI?.worktreeGetForSession;
    if (!getForSession) return;
    const generation = ++eventGenerationRef.current;
    sessionEventGenerationsRef.current.set(sessionId, generation);
    const fullRefreshGenerationAtStart = fullRefreshGenerationRef.current;
    const isCurrent = () =>
      sessionEventGenerationsRef.current.get(sessionId) === generation &&
      fullRefreshGenerationRef.current === fullRefreshGenerationAtStart;
    try {
      const meta = await getForSession(sessionId);
      if (!isCurrent()) return;
      const next = meta?.sessionId === sessionId && meta.path ? meta : null;
      if (!isCurrent()) return;
      setSnapshot((current) => {
        if (!isCurrent()) return current;
        const existing = current.metas[sessionId];
        const hadInvalid = current.invalid.has(sessionId);
        if (!next && !existing && !hadInvalid) return current;
        const metas = { ...current.metas };
        if (next) metas[sessionId] = next;
        else delete metas[sessionId];
        const invalid = hadInvalid ? new Set(current.invalid) : current.invalid;
        if (hadInvalid) invalid.delete(sessionId);
        return { metas, invalid };
      });
    } catch (err) {
      log.warn('session refresh failed:', { sessionId, err });
    }
  }, []);

  const reportLiveness = useCallback((meta: WorktreeMeta, live: boolean) => {
    setSnapshot((current) => {
      if (current.metas[meta.sessionId] !== meta) return current;
      if (current.invalid.has(meta.sessionId) === !live) return current;
      const invalid = new Set(current.invalid);
      if (live) invalid.delete(meta.sessionId);
      else invalid.add(meta.sessionId);
      return { ...current, invalid };
    });
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      fullRefreshGenerationRef.current++;
    };
  }, [refresh]);

  useEffect(() => {
    const subscribe = window.electronAPI?.onWorktreeChanged;
    if (!subscribe) return;
    return subscribe(({ sessionId }) => {
      if (!sessionId) return;
      void refreshSession(sessionId);
      if (observed.get(sessionId)) void refreshObserved(sessionId);
    });
  }, [refreshSession, observed, refreshObserved]);

  useEffect(() => {
    const subscribe = window.electronAPI?.localDb?.sessionsPush?.onCreated;
    if (!subscribe) return;
    return subscribe(({ sessionId }, ownerStamp) => {
      if (ownerStamp !== undefined || !sessionId) return;
      void refreshSession(sessionId);
    });
  }, [refreshSession]);

  useEffect(() => {
    let active = true;
    const listProvisioning = window.electronAPI?.worktreeListProvisioning;
    if (listProvisioning) {
      void listProvisioning()
        .then((items) => {
          if (active && Array.isArray(items)) {
            worktreeCreationStore.replaceHostProvisioningList(items);
          }
        })
        .catch(() => undefined);
    }
    const subscribe = window.electronAPI?.onWorktreeProvisioningChanged;
    const unsubscribe = subscribe?.(({ sessionId, snapshot }) => {
      if (!sessionId) return;
      worktreeCreationStore.syncHostProvisioning(sessionId, snapshot);
      if (snapshot === null) {
        void refreshSession(sessionId);
      }
    });
    const unsubscribeCreateProgress = window.electronAPI?.onWorktreeCreateProgress?.(
      ({ sessionId, progress }) => {
        if (!sessionId || !progress) return;
        worktreeCreationStore.updateProgress(sessionId, progress);
      },
    );
    return () => {
      active = false;
      unsubscribe?.();
      unsubscribeCreateProgress?.();
    };
  }, [refreshSession]);

  const value = useMemo<WorktreeContextValue>(
    () => ({
      metas: Object.fromEntries(
        Object.entries(snapshot.metas).filter(([sessionId]) => !snapshot.invalid.has(sessionId)),
      ),
      rawMetas: snapshot.metas,
      reportLiveness,
      observed,
      refreshObserved,
      refreshSession,
    }),
    [snapshot, reportLiveness, observed, refreshObserved, refreshSession],
  );

  return <WorktreeContext.Provider value={value}>{children}</WorktreeContext.Provider>;
}

function useCtx(): WorktreeContextValue {
  const ctx = useContext(WorktreeContext);
  if (!ctx) {
    throw new Error('[WorktreeContext] missing provider — wrap your tree in <WorktreeProvider>');
  }
  return ctx;
}

export function useWorktrees(): Record<string, WorktreeMeta> {
  return useCtx().metas;
}

export function useOptionalWorktrees(): Readonly<Record<string, WorktreeMeta>> | undefined {
  return useContext(WorktreeContext)?.metas;
}

export function useWorktreeForSession(
  sessionId: string | null | undefined,
  opts?: { includeInvalid?: boolean },
): WorktreeMeta | null {
  const { metas, rawMetas } = useCtx();
  if (!sessionId) return null;
  return (opts?.includeInvalid ? rawMetas : metas)[sessionId] ?? null;
}

export function useReportWorktreeLiveness(): WorktreeContextValue['reportLiveness'] {
  return useCtx().reportLiveness;
}

export function useObservedWorktreeForSession(sessionId: string): ObservedWorktree['info'] | null {
  const { observed } = useCtx();
  const subscribe = useCallback(
    (listener: () => void) => observed.subscribe(sessionId, listener),
    [observed, sessionId],
  );
  return useSyncExternalStore(subscribe, () => observed.get(sessionId));
}

export function useRefreshObservedWorktree(): WorktreeContextValue['refreshObserved'] {
  return useCtx().refreshObserved;
}

export function useRefreshWorktreeForSession(): (sessionId: string) => Promise<void> {
  return useCtx().refreshSession;
}
