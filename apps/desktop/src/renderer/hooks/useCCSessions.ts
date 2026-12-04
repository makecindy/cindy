/**
 * useCCSessions — CC Agent 会话列表数据 hook
 * ---------------------------------------------------------------------------
 * 薄订阅 wrapper：所有数据所有权下沉到 lib/sessionsStore（模块级单例）。
 * 本 hook 只负责"订阅 store + 暴露同样的返回签名"，组件接入零改动。
 *
 * 与旧版（每个 mount 各自 useState/fetch/订阅 bus）的关键差异：
 *   - mount 时优先返回 store 缓存快照 → 命中即 isLoading=false，
 *     解决 tab 切换 sidebar skeleton 闪烁问题。
 *   - sessionsBus / electronAPI.sessionsPush 由 store 在模块加载时统一订阅一次，
 *     避免每个 hook 实例重复订阅。
 *   - 多个 hook 实例共享同一份 cache，一处 patch 多处同步。
 *
 * 对外暴露（与旧版 100% 一致）：
 *   sessions        — Session[]，按 updatedAt desc
 *   isLoading       — 当前 filter 桶尚未加载时为 true；命中 cache 直接 false
 *   error           — 最近一次 fetch 的错误，null 表示正常
 *   createSession() — 创建新 session 并本地 prepend，返回新 session
 *   refreshSessions — 强制重拉当前 filter 桶
 *   patchLocal      — 局部合并某条 session 字段（不重排序）
 *
 * 入参：
 *   includeArchived — 'active' | 'archived' | 'all'，默认 'active'。
 *     变化时自动切到对应桶，已加载桶立即出列表，未加载桶走一次 ensure。
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { AgentKind, Session, WorkspaceKind } from '@/lib/ccAgent.types';
import type { PLUGIN_ENGINE_AGENT_KIND } from '../../shared/pluginEngines';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import * as sessionService from '@/lib/sessionService';
import type { ListStatusFilter } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { getDraft, getDraftPermissionPreference } from '@/state/newMakerDraft';

interface UseCCSessionsOptions {
  /** Session status filter — F-PJ-10 V0.5.1。默认 'active'。 */
  includeArchived?: ListStatusFilter;
}

interface UseCCSessionsReturn {
  sessions: Session[];
  isLoading: boolean;
  error: Error | null;
  /**
   * 当前 `sessions` 数组实际所属的 IPC 桶 —— 不一定等于 caller 传入的
   * `options.includeArchived`：caller 切桶后到新数据回来前, 这里仍是旧桶,
   * 配合 caller 端「按桶决定是否做 status 客户端二次过滤」可消除切桶空白帧。
   */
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
    /** 计划模式一级开关(与 permissionMode 正交); 草稿开着时随建会话落库。 */
    planModeEnabled?: boolean;
    /** 'acp' = 插件引擎任务(只在本机新任务草稿创建，见 sessionService.create)。 */
    agentKind?: AgentKind | typeof PLUGIN_ENGINE_AGENT_KIND;
    extraDirs?: string[];
    writableDirs?: string[];
    remoteHostId?: string;
    /** Agent 在同账号另一台电脑上运行(任务与文件在本机)。 */
    agentDeviceId?: string;
    /** per-session 来源(供应商)显式选择; null/undefined = 跟随默认路由。透传到 sessionService.create。 */
    providerId?: string | null;
    /** Only the Cindy Make purpose may be requested from the renderer; Main validates it. */
    source?: 'cindy-make';
  }, onCreateError?: (error: unknown) => void) => Promise<Session | null>;
  refreshSessions: () => Promise<Session[]>;
  patchLocal: (id: string, patch: Partial<Session>) => void;
}

/** snapshot + 它实际所属的 filter 桶, 必须 atomically 一起更新, 否则上层
 *  「按桶决定是否过滤」的逻辑会出现一帧错位。 */
interface SnapshotState {
  data: Session[] | null;
  filter: ListStatusFilter;
}

export function useCCSessions(options?: UseCCSessionsOptions): UseCCSessionsReturn {
  const filter: ListStatusFilter = options?.includeArchived ?? 'active';
  // patchLocal 可能被异步写入失败回调持有；让该回调只属于创建它的 data owner，
  // 避免旧账号的 remote/local pin 回滚在账号切换后的同 sessionId 上落入新缓存。
  const patchOwner = getDataOwnerGeneration();

  // 关键：初始 snapshot 来自 store —— remount 命中 cache 即非 null，无 skeleton 闪烁。
  const [snapshotState, setSnapshotState] = useState<SnapshotState>(() => ({
    data: sessionsStore.getByFilter(filter),
    filter,
  }));
  const [isLoading, setIsLoading] = useState<boolean>(snapshotState.data === null);
  const [error, setError] = useState<Error | null>(null);

  // 跨 effect 周期记忆"是否曾经加载过任何一桶":
  // 切 filter 时若新桶 cache miss, 我们要决定是「显骨架」还是「保留旧 snapshot」。
  // 不读 snapshot 闭包(避免依赖 + 闭包陈旧), 用 ref 跟当前 snapshot 同步。
  const hasAnySnapshotRef = useRef(snapshotState.data !== null);
  hasAnySnapshotRef.current = snapshotState.data !== null;

  useEffect(() => {
    // 命中 cache: 立刻 swap, 关 loading。
    const cached = sessionsStore.getByFilter(filter);
    if (cached !== null) {
      // Re-read after render, but do not publish the same warm snapshot twice.
      setSnapshotState((previous) =>
        previous.data === cached && previous.filter === filter ? previous : { data: cached, filter },
      );
      setIsLoading(false);
      setError(null);
    } else if (!hasAnySnapshotRef.current) {
      // 完全没数据(首次挂载) → 真正的骨架帧。
      setIsLoading(true);
    }
    // else: 切桶但旧桶有数据 → 保留旧 snapshotState (含旧 filter), 不动 isLoading,
    //       等新桶 IPC 回来再由下面 subscribe 一次性 swap, 杜绝中间空白帧。

    const unsub = sessionsStore.subscribe((change) => {
      const next = sessionsStore.getByFilter(filter);
      if (change === 'reset') {
        hasAnySnapshotRef.current = false;
        setSnapshotState({ data: null, filter });
        setIsLoading(true);
        setError(null);
        void sessionsStore
          .ensureByFilter(filter)
          .then(() => setError(null))
          .catch((e: unknown) => {
            setError(e instanceof Error ? e : new Error(String(e)));
            setIsLoading(false);
          });
        return;
      }
      // 只在新桶有确切数据时才覆盖, 否则其它桶的变化不应擦掉当前视图。
      if (next !== null) {
        setSnapshotState((previous) =>
          previous.data === next && previous.filter === filter ? previous : { data: next, filter },
        );
        setIsLoading(false);
        setError(null);
      }
    });

    if (sessionsStore.getByFilter(filter) === null) {
      sessionsStore
        .ensureByFilter(filter)
        .then(() => setError(null))
        .catch((e: unknown) => {
          setError(e instanceof Error ? e : new Error(String(e)));
          // 失败兜底: 防止首次挂载场景骨架卡死。
          setIsLoading(false);
        });
    }
    return unsub;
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
      /** 附加只读引用目录列表 (绝对路径); 透传到 sessionService.create → mapper 写库。 */
      extraDirs?: string[];
      writableDirs?: string[];
      /** 远端 host alias (Codex P2)。设置后 session.workingDir 必须是远端绝对路径,
       *  agent 跑在远端 SSH 机器上, 本地不 spawn codex 子进程。 */
      remoteHostId?: string;
      /** Agent 在同账号另一台电脑上运行(任务与文件在本机)。 */
      agentDeviceId?: string;
      /** per-session 来源(供应商)显式选择; null/undefined = 跟随默认路由。透传到 sessionService.create → mapper 落盘。 */
      providerId?: string | null;
      source?: 'cindy-make';
      /** 新建页的未发送任务(见 sessionService.create)。 */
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
        // 本地 prepend：新建必然是 active 且 _count.messages=0，
        // projectGrouping 自动把它落到"未分类区"。省掉一次全量 IPC。
        sessionsStore.prependCreated(newSession);
        return newSession;
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
        // The caller needs this invocation's error before React commits setError.
        onCreateError?.(err);
        return null;
      }
    },
    [],
  );

  const refreshSessions = useCallback(() => sessionsStore.forceRefresh(filter), [filter]);

  /** Update a session's fields without re-fetching. Preserves list order — useful
   *  for renames that shouldn't re-sort. 实际转发给 store 让所有 subscriber 同步。 */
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

/**
 * A bounded `all` query lets recent archived history displace active tasks. Keep
 * each status's existing allowance and let sessionsStore own updates / migration.
 * Concurrent subscribers share the same two bucket requests and subscriptions.
 */
/**
 * Targeted per-session selector over `sessionsStore`. Because `sessionsStore`
 * preserves referential identity of unchanged Session rows across refreshes,
 * consumers only re-render when THIS session's row actually changes (not when
 * background tasks update titles, spend, or timestamps).
 */
export function useCCSessionById(
  sessionId: string | undefined,
  filter: ListStatusFilter = 'active',
): Session | null {
  useEffect(() => {
    if (sessionsStore.getByFilter(filter) === null) {
      void sessionsStore.ensureByFilter(filter).catch(() => undefined);
    }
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

/** Action-only handle for sessionsStore without subscribing to full list updates. */
export function useCCSessionActions(filter: ListStatusFilter = 'active') {
  const patchOwner = getDataOwnerGeneration();
  const refreshSessions = useCallback(() => sessionsStore.forceRefresh(filter), [filter]);
  const patchLocal = useCallback(
    (id: string, patch: Partial<Session>) => {
      if (!isDataOwnerGenerationCurrent(patchOwner) || getStickySessionDeviceId(id)) return;
      sessionsStore.patchLocal(id, patch);
    },
    [patchOwner],
  );
  return useMemo(() => ({ refreshSessions, patchLocal }), [refreshSessions, patchLocal]);
}

/**
 * Lightweight summary subscription for callers (such as NewMakerDraftRoute) that
 * only need `createSession` + boolean `hasSessions` / load status, avoiding full-page
 * re-renders on every background session patch or 120ms provisional title sync.
 */
export function useCCSessionsSummary(options?: UseCCSessionsOptions): {
  hasSessions: boolean;
  isLoading: boolean;
  error: Error | null;
  createSession: UseCCSessionsReturn['createSession'];
} {
  const filter: ListStatusFilter = options?.includeArchived ?? 'active';
  const [isLoading, setIsLoading] = useState<boolean>(() => sessionsStore.getByFilter(filter) === null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    const cached = sessionsStore.getByFilter(filter);
    if (cached !== null) {
      setIsLoading(false);
      setError(null);
      return;
    }
    setIsLoading(true);
    sessionsStore
      .ensureByFilter(filter)
      .then(() => {
        if (!active) return;
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [filter]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let subscribed = true;
      const unsubscribe = sessionsStore.subscribe((change) => {
        if (change === 'reset') {
          setIsLoading(true);
          setError(null);
          void sessionsStore
            .ensureByFilter(filter)
            .then(() => {
              if (!subscribed) return;
              setError(null);
            })
            .catch((err) => {
              if (!subscribed) return;
              setError(err instanceof Error ? err : new Error(String(err)));
            })
            .finally(() => {
              if (subscribed) setIsLoading(false);
            });
        } else if (sessionsStore.getByFilter(filter) !== null) {
          setIsLoading(false);
          setError(null);
        }
        onStoreChange();
      });
      return () => {
        subscribed = false;
        unsubscribe();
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

export function useCCSessionsAllStatuses(): Session[] {
  const active = useCCSessions({ includeArchived: 'active' });
  const archived = useCCSessions({ includeArchived: 'archived' });
  return useMemo(() => [...new Map(
    [...archived.sessions, ...active.sessions].map(session => [session.id, session]),
  ).values()].sort((a, b) =>
    sessionUpdatedAtSortKey(b.updatedAt).localeCompare(sessionUpdatedAtSortKey(a.updatedAt)),
  ), [active.sessions, archived.sessions]);
}
