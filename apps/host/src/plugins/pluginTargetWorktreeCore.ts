import { and, eq, inArray, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { pluginTaskRequests, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { prepareHandoffWorktree, type PrepareHandoffWorktreeResult } from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import { getForSession, listAll, revParseCommit } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import type { PluginTargetCandidate } from '../../../desktop/src/shared/pluginTargets.js';
import { hostHandoffSourceResolvers } from '../agent/handoff-source-resolvers.js';
import type { HostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';

const log = createLogger('plugin-target-worktree');

export const HOST_PLUGIN_TARGET_WORKTREE_NOTES = {
  reuse: '建树走任务交接同一条 prepareHandoffWorktree 加 HostWorktreeLifecycle，回收走 discardPrecreatedWorktree。没有接上工作树服务时投递返回 UNSUPPORTED_CAPABILITY，建不成时返回 WORKTREE_UNAVAILABLE，两种情况都不会改用原项目目录。',
  interrupt: 'hold、换绑和关闭会中止正在进行的检出：插件管道停机只等 3 秒，不中止的话大仓检出会把写权交接拖成超时。中止后写权已失，当场不能删树，登记项和投递回执都还在。',
  recover: '启动绑定和同一属主恢复时，按库里的投递回执找回没人用的树：回执指向项目、未受理，既没有任务行也没有建任务的回执，登记项又属于当前属主。只凭这些持久记录判断，所以进程中途退出也能回收；别人的树、普通任务的树和已受理的投递都不在范围内。',
  preserve: '回收沿用工作树服务自己的保护：有改动、有保留标记、被其他任务引用时保留不删。',
  order: '恢复要等运行时换上新的执行端口后再取写权，所以先让出一次微任务。',
} as const;

export interface HostPluginWorktreePlace {
  workingDir: string;
  projectDir: string;
  worktreePath: string;
}

export interface HostPluginWorktreePorts {
  ownerId(): string | null;
  entries(): WorktreeMeta[];
  prepare(
    input: { taskId: string; project: string; baseRef?: string; signal: AbortSignal },
    assertWritable: () => void,
  ): Promise<PrepareHandoffWorktreeResult>;
  discard(entry: WorktreeMeta, options: {
    ownerId: string;
    assertWriteAllowed(): void;
    canRemove(): Promise<boolean>;
  }): Promise<{ status: string; reason?: string }>;
}

export interface HostPluginTargetWorktrees {
  available(): boolean;
  create(
    input: { taskId: string; project: string; baseRef?: string },
    guard: () => void,
    open: (place: HostPluginWorktreePlace) => Promise<void>,
  ): Promise<{ staleBaseReason: string } | undefined>;
  recover(): Promise<void>;
  interrupt(): void;
  flush(): Promise<unknown> | undefined;
}

export function createHostPluginWorktreePorts(
  lifecycle: () => Pick<HostWorktreeLifecycle,
    'detect' | 'listBranches' | 'suggestName' | 'createWorktree' | 'discardPrecreatedWorktree'>,
  readOwnerStamp: () => { dataOwnerId: string | null },
): HostPluginWorktreePorts {
  return {
    ownerId: () => readOwnerStamp().dataOwnerId,
    entries: listAll,
    prepare({ taskId, project, baseRef, signal }, assertWritable) {
      const worktree = lifecycle();
      return prepareHandoffWorktree({
        getForSession, listAll, detectCwd: worktree.detect, listBranches: worktree.listBranches,
        suggestName: worktree.suggestName, createId: () => taskId, ...hostHandoffSourceResolvers,
        resolveCommit: revParseCommit,
        createWorktree: request => worktree.createWorktree(request, {
          awaitFullCheckout: true, assertWriteAllowed: assertWritable, signal,
        }),
      }, undefined, project, { signal, ...(baseRef !== undefined ? { sourceRef: baseRef } : {}) });
    },
    discard: (entry, options) => lifecycle().discardPrecreatedWorktree(entry.sessionId, entry.path, {
      ...options, reclaimOrphanedRuntimeLeases: true,
    }),
  };
}

export function createHostPluginTargetWorktrees(deps: {
  execution(): HostPluginTaskExecutionPorts | undefined;
  captureTaskDb(guard: () => void): { client: DbClient; check: () => void };
  projects(guard: () => void): Promise<PluginTargetCandidate[]>;
}): HostPluginTargetWorktrees {
  const creating = new Set<string>();
  const recovering = new Set<Promise<void>>();
  let running = new AbortController();

  const capture = () => {
    const execution = deps.execution();
    const worktrees = execution?.worktrees;
    if (!execution || !worktrees) {
      throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Managed worktrees are unavailable on this Host');
    }
    const ownerId = worktrees.ownerId();
    if (!ownerId) throw new PluginTaskError('HOST_NOT_READY', 'Plugin task owner is unavailable', true);
    const admit = execution.capture();
    const { client, check } = deps.captureTaskDb(() => {
      admit();
      if (deps.execution() !== execution || worktrees.ownerId() !== ownerId) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Task runtime changed');
      }
    });
    return { worktrees, ownerId, client, assertWritable: check };
  };

  const unclaimed = async ({ client, assertWritable }: ReturnType<typeof capture>, taskIds: string[]) => {
    const created = alias(pluginTaskRequests, 'created');
    const taskId = sql<string>`json_extract(${pluginTaskRequests.payload}, '$.taskId')`;
    assertWritable();
    const rows = await client.drizzle.select({ taskId }).from(pluginTaskRequests).where(and(
      eq(pluginTaskRequests.operation, 'target'),
      inArray(taskId, taskIds),
      sql`json_extract(${pluginTaskRequests.payload}, '$.target.kind') = 'project'`,
      sql`json_extract(${pluginTaskRequests.payload}, '$.status') IN ('pending', 'cancelled')`,
      notExists(client.drizzle.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, taskId))),
      notExists(client.drizzle.select({ id: created.id }).from(created)
        .where(and(eq(created.id, taskId), eq(created.operation, 'create')))),
    ));
    assertWritable();
    return new Set(rows.map(row => row.taskId));
  };

  const reclaim = async (only?: string) => {
    const scope = capture();
    const owned = scope.worktrees.entries().filter(entry => entry.ownerStamp?.dataOwnerId === scope.ownerId
      && !creating.has(entry.sessionId) && (only === undefined || entry.sessionId === only));
    if (!owned.length) return;
    const abandoned = await unclaimed(scope, owned.map(entry => entry.sessionId));
    for (const entry of owned) {
      if (!abandoned.has(entry.sessionId)) continue;
      const result = await scope.worktrees.discard(entry, {
        ownerId: scope.ownerId,
        assertWriteAllowed: scope.assertWritable,
        canRemove: async () => (await unclaimed(scope, [entry.sessionId])).has(entry.sessionId),
      });
      if (result.status !== 'discarded' && result.status !== 'absent') {
        log.warn('plugin target worktree was kept', { sessionId: entry.sessionId, status: result.status, reason: result.reason });
      }
    }
  };
  const track = (cleanup: Promise<void>) => {
    const work = cleanup.catch(error => {
      log.warn('plugin target worktree cleanup postponed', { code: (error as { code?: unknown })?.code });
    }).finally(() => recovering.delete(work));
    recovering.add(work);
    return work;
  };

  return {
    available: () => deps.execution()?.worktrees !== undefined,
    async create({ taskId, project, baseRef }, guard, open) {
      guard();
      const { worktrees, assertWritable } = capture();
      const { signal } = running;
      creating.add(taskId);
      try {
        const prepared = await worktrees.prepare({ taskId, project, baseRef, signal }, assertWritable);
        guard();
        if (!prepared.ok) {
          throw new PluginTaskError('WORKTREE_UNAVAILABLE', baseRef !== undefined
            ? `Could not create the worktree from base_ref "${baseRef}": ${prepared.message}` : prepared.message);
        }
        const projects = await deps.projects(guard);
        guard();
        if (!projects.some(item => item.id === project)) {
          throw new PluginTaskError('TARGET_UNAVAILABLE', 'The target project is no longer available');
        }
        const { path } = prepared.meta;
        await open({ workingDir: path, projectDir: project, worktreePath: path });
        return baseRef !== undefined && prepared.staleBaseReason ? { staleBaseReason: prepared.staleBaseReason } : undefined;
      } catch (error) {
        creating.delete(taskId);
        await track(reclaim(taskId));
        throw error;
      } finally {
        creating.delete(taskId);
      }
    },
    recover: () => track(Promise.resolve().then(async () => {
      if (deps.execution()?.worktrees) await reclaim();
    })),
    interrupt() {
      running.abort();
      running = new AbortController();
    },
    flush: () => recovering.size ? Promise.allSettled([...recovering]) : undefined,
  };
}
