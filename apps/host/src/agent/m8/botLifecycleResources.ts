import { lstatSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import {
  activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { commitBotProfileDeletion } from '../../../../desktop/src/main/localDb/botProfileDeletionStore.js';
import type { BotProfileDeletionSessionState } from '../../../../desktop/src/main/localDb/client/tx/types.js';
import { botProfiles } from '../../../../desktop/src/main/localDb/schema.js';
import { withSessionRouteLocks } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { resolveBotCanonicalSession } from '../../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { createBotLifecycleCore, type BotLifecycleCorePorts } from '../../../../desktop/src/main/maker-ipc/botLifecycleCore.js';
import { botProfileDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureWorkspaceResources } from '../../../../desktop/src/main/workspace-migration/service.js';
import { createBotRequestCapture } from '../../assembly/bot-resources-collab-stage5.js';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { bindBotRuntime, type BotRuntimeAuthority } from './botMemoryAndState.js';
import type { captureCompanionSchedules } from './companionSchedulesCore.js';

type Check = () => void;
interface CompanionConnections {
  preflight(check: Check): Promise<void>;
  cleanup(check: Check): Promise<void>;
}
type CompanionSchedules = Pick<ReturnType<typeof captureCompanionSchedules>, 'assertCurrent' | 'assertMovable' | 'remove' | 'migrate'>;

export const HOST_COMPANION_DELETE_NOTES = {
  order: '断开机器人、恢复原应用的自动化都撤不回，所以排在能拒绝的检查之后、删库之前；中途失败不会把它们接回去。',
  retry: '删库之前停下（断电、失败、换窗口）时伙伴停在已归档，再点一次删除会从头走一遍，已经做完的步骤自动跳过；工作目录已经挪走也能走完。',
  missing: '工作文件夹已经不在（外置盘丢了、手动删掉、保留项目时已经挪走）也要能删，所以删除时不因为读不到它而拒绝；中途被换掉仍由 dev/ino 核对，正在搬家时由共用的删除流程拒绝。',
  memory: '挪走或删除伙伴文件夹之前先关掉里面的记忆库，否则 Windows 会报文件占用。',
  tasks: '删库之后再收尾被删任务的共享、提醒、附件和工作树；这些做不完只记日志，伙伴已经删掉。',
} as const;

interface LifecycleRuntime extends BotRuntimeAuthority, Pick<BotLifecycleCorePorts,
  'broadcastBotLifecycleChanged' | 'broadcastBotRemoteResourceChanged' | 'log'> {
  stopTask(id: string, check: Check): Promise<unknown>;
  closeTask(id: string, check: Check): Promise<unknown>;
  restartRuntime(id: string, check: Check): Promise<void>;
  withTaskInputSuspended<T>(ids: string[], work: () => Promise<T>): Promise<T>;
  tasksChanged(states: readonly BotProfileDeletionSessionState[]): void;
  finishRemovedTasks(states: readonly BotProfileDeletionSessionState[], recycleWorktrees: boolean, check: Check): Promise<void>;
  captureConnections(botId: string): CompanionConnections;
  prepareImportDeletion(botId: string, check: Check): Promise<void>;
  closeMemory(directory: string): void;
  retireCompanion(id: string, check: Check, options?: { keepLocalProject?: boolean }): Promise<void>;
  captureSchedules(): CompanionSchedules;
  finishEnvironmentRemoval(root: string, botId: string, check: Check): Promise<void>;
  removeRecentProject(dir: string, check: Check): Promise<void>;
  notifyRecentProjectChanged?(dir: string, check: Check): void | Promise<void>;
  removeWallpaper(id: string, check: Check): Promise<void>;
}

export function createHostBotLifecycleResources(ports: LifecycleRuntime): Record<'maker:bot-lifecycle:action', HostIpcBinding> {
  const capture = createBotRequestCapture(bindBotRuntime(ports, true));
  return {
    'maker:bot-lifecycle:action': async ([raw], ctx) => {
      const request = capture(ctx, true, false);
      const input = requireObject(raw, 'request');
      const botId = requireString(input.botId, 'botId');
      const action = requireString(input.action, 'action');
      if (action !== 'pause' && action !== 'resume' && action !== 'restart' && action !== 'delete')
        throwIpcError('INVALID_PARAMS', 'Unknown companion action');
      const keepLocalProject = action === 'delete' && input.keepLocalProject === true;
      const schedules = action === 'delete' ? ports.captureSchedules() : null;
      schedules?.assertCurrent();
      const connections = action === 'delete' ? ports.captureConnections(botId) : null;
      const client = request.database?.client;
      if (!client) throwIpcError('PRECONDITION_FAILED', 'Companion database unavailable');
      const root = request.userDataDir;
      const home = botProfileDir(root, botId);
      request.checkPath(home);
      const logical = path.join(home, 'workspace');
      const entry = () => lstatSync(logical, { bigint: true, throwIfNoEntry: false });
      const initial = entry();
      const identity = () => client.drizzle.select({
        createdAt: botProfiles.createdAt, version: botProfiles.currentVersion, session: botProfiles.canonicalSessionId,
      }).from(botProfiles).where(eq(botProfiles.id, botId)).get();
      const original = identity();
      if (!original || original instanceof Promise) throwIpcError('NOT_FOUND', 'Companion unavailable');
      let workspace: Awaited<ReturnType<typeof captureWorkspaceResources>> | null = null;
      let deleted = false;
      const sessionCurrent = (session: string | null) =>
        session === original.session || (action === 'delete' && session === null);
      const companionCurrent = () => {
        request.assertCurrent();
        const current = identity();
        if (deleted ? current !== undefined : !current || current.createdAt !== original.createdAt
          || current.version !== original.version || !sessionCurrent(current.session))
          throwIpcError('PRECONDITION_FAILED', 'Companion changed');
        if (!deleted || lstatSync(home, { bigint: true, throwIfNoEntry: false })) {
          request.checkPath(home);
          const node = entry();
          const promotedGone = keepLocalProject && !node;
          if (!promotedGone && (initial?.dev !== node?.dev || initial?.ino !== node?.ino))
            throwIpcError('PRECONDITION_FAILED', 'Companion workspace replaced');
          if (!promotedGone) workspace?.assertCurrent();
        }
      };
      const check = () => {
        companionCurrent();
        if (!deleted) schedules?.assertCurrent();
      };
      const outcome = () => {
        try {
          const row = identity();
          return row instanceof Promise ? 'unknown' : row ? 'present' : 'deleted';
        } catch { return 'unknown'; }
      };
      const captured = captureWorkspaceResources(root, botId);
      workspace = await (action === 'delete' ? captured.catch(() => null) : captured);
      if (keepLocalProject) await schedules?.assertMovable(logical);
      if (connections) {
        check();
        await connections.preflight(check);
        check();
      }
      const core = createBotLifecycleCore({
        db: () => client, activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath,
        resolveBotCanonicalSession: id => { check(); return resolveBotCanonicalSession(id, client); },
        userDataDir: () => ports.profileDir,
        async closeSession(id) {
          check();
          await ports.stopTask(id, check);
          check();
          await ports.closeTask(id, check);
        },
        withTaskInputSuspended: (ids, work) => ports.withTaskInputSuspended(ids, work),
        ...(schedules ? {
          migrateProjectSchedules: (from, to, assertCurrent) => schedules.migrate(from, to, assertCurrent),
        } : {}),
        restartRuntime: (id, assertCurrent) => ports.restartRuntime(id, assertCurrent),
        async onBeforeDelete(id) {
          if (!connections || id !== botId) throwIpcError('PRECONDITION_FAILED', 'Companion detach unavailable');
          check();
          await connections.cleanup(check);
          check();
          await ports.prepareImportDeletion(id, check);
          check();
          ports.closeMemory(home);
        },
        onDeleteAborted(id) {
          if (outcome() === 'unknown') ports.log.warn('Companion delete outcome unknown', { botId: id });
        },
        async deleteProfileAndDetachSessions(id, sessionIds, keepTaskHistory, projectSessionIds = [], options) {
          const ids = [...new Set([...sessionIds, ...projectSessionIds])];
          check();
          const states = await ports.withTaskInputSuspended(ids, () => withSessionRouteLocks(ids, async () => {
            check();
            const result = await commitBotProfileDeletion({
              botId: id,
              sessionIds,
              keepTaskHistory,
              projectSessionIds,
              ...(options?.preserveProjectSessions ? { preserveProjectSessions: true } : {}),
              ...(options?.oldProjectDir ? { oldProjectDir: options.oldProjectDir } : {}),
              ...(options?.retainedProjectDir ? { retainedProjectDir: options.retainedProjectDir } : {}),
              assertCurrent: check,
            }).catch((error: unknown) => {
              if (outcome() === 'deleted') deleted = true;
              throw error;
            });
            deleted = true;
            request.assertDelivery();
            for (const state of result.sessionStates) cleanupSessionRuntimeForTerminalStatus(state.id, state.status);
            ports.tasksChanged(result.sessionStates);
            return result.sessionStates;
          }));
          try {
            check();
            await ports.finishRemovedTasks(states, options?.recycleWorktrees === true, check);
          } catch (cause) {
            ports.log.warn('Companion removed task cleanup pending', { botId: id, error: String(cause) });
          }
        },
        async onDeleted(id, assertOwner, context) {
          assertOwner();
          if (!context?.skipCloudRetire) {
            await ports.retireCompanion(id, assertOwner, { keepLocalProject: context?.keepLocalProject === true });
          }
          assertOwner();
          const finish = (guard: Check) => ports.finishEnvironmentRemoval(root, id, guard);
          try {
            if (context?.keepLocalProject) await finish(assertOwner);
            else if (schedules) await schedules.remove(logical, {
              assertCurrent: assertOwner, finish, removedSessionIds: context?.removedSessionIds,
            });
            else throwIpcError('PRECONDITION_FAILED', 'Companion schedules unavailable');
          } finally { ports.closeMemory(home); }
        },
        removeRecentProject: dir => ports.removeRecentProject(dir, check),
        ...(ports.notifyRecentProjectChanged ? {
          notifyRecentProjectChanged: dir => ports.notifyRecentProjectChanged!(dir, check),
        } : {}),
        removeWallpaper: id => ports.removeWallpaper(id, check),
        broadcastBotLifecycleChanged: payload => ports.broadcastBotLifecycleChanged(payload),
        broadcastBotRemoteResourceChanged: id => { request.assertDelivery(); ports.broadcastBotRemoteResourceChanged(id); },
        log: ports.log,
      }, check, request.assertDelivery);
      const result = await core.run({
        botId, action, keepTaskHistory: input.keepTaskHistory === true,
        keepLocalProject: typeof input.keepLocalProject === 'boolean' ? input.keepLocalProject : undefined,
        confirmName: typeof input.confirmName === 'string' ? input.confirmName : undefined,
        worktreeDisposition: input.worktreeDisposition === 'retain' || input.worktreeDisposition === 'recycle'
          ? input.worktreeDisposition : undefined,
      });
      request.assertDelivery();
      return result;
    },
  };
}
