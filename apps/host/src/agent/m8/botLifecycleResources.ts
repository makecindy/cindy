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
import type { captureCompanionOfficialAssignments } from './companionOfficialAssignmentsCore.js';
import type { captureCompanionSchedules } from './companionSchedulesCore.js';

type Check = () => void;
type Compensate = (check: Check) => Promise<void>;
type Detach = (botId: string, check: Check) => Promise<Compensate>;
interface CompanionConnections {
  assertCurrent(): void;
  preflight(check: Check): Promise<void>;
  detach(check: Check, undoCheck: Check): Promise<Compensate>;
}
type CompanionSchedules = Pick<ReturnType<typeof captureCompanionSchedules>, 'assertCurrent' | 'assertMovable' | 'remove' | 'migrate'>;
type CompanionAssignments = Pick<ReturnType<typeof captureCompanionOfficialAssignments>, 'detach'>;

interface LifecycleRuntime extends BotRuntimeAuthority, Pick<BotLifecycleCorePorts,
  'broadcastBotLifecycleChanged' | 'broadcastBotRemoteResourceChanged' | 'log'> {
  stopTask(id: string, check: Check): Promise<unknown>;
  closeTask(id: string, check: Check): Promise<unknown>;
  restartRuntime(id: string, check: Check): Promise<void>;
  withTaskInputSuspended<T>(ids: string[], work: () => Promise<T>): Promise<T>;
  tasksChanged(states: readonly BotProfileDeletionSessionState[]): void;
  recycleSessionWorktrees?(states: readonly BotProfileDeletionSessionState[], check: Check): Promise<void>;
  captureConnections?(botId: string, check: Check): CompanionConnections;
  captureAssignments(): CompanionAssignments;
  prepareImportDeletion: Detach;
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
      const hold = ports.profileHoldGeneration();
      const assertHeld = () => {
        request.assertRetained();
        if (ports.profileHoldGeneration() !== hold) throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed');
        ports.assertWritable();
      };
      const input = requireObject(raw, 'request');
      const botId = requireString(input.botId, 'botId');
      const action = requireString(input.action, 'action');
      if (action !== 'pause' && action !== 'resume' && action !== 'restart' && action !== 'delete')
        throwIpcError('INVALID_PARAMS', 'Unknown companion action');
      const keepLocalProject = action === 'delete' && input.keepLocalProject === true;
      const schedules = action === 'delete' ? ports.captureSchedules() : null;
      schedules?.assertCurrent();
      const assignments = action === 'delete' ? ports.captureAssignments() : null;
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
      const companionMatches = (assert: Check) => () => {
        assert();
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
      const companionCurrent = companionMatches(request.assertCurrent);
      const companionHeld = companionMatches(assertHeld);
      let connections: CompanionConnections | null = null;
      const check = () => {
        companionCurrent();
        if (deleted) return;
        schedules?.assertCurrent();
        connections?.assertCurrent();
      };
      const outcome = () => {
        try {
          const row = identity();
          return row instanceof Promise ? 'unknown' : row ? 'present' : 'deleted';
        } catch { return 'unknown'; }
      };
      if (action === 'delete') {
        if (!ports.captureConnections) throwIpcError('UNSUPPORTED_CAPABILITY', 'Companion connections unavailable');
        connections = ports.captureConnections(botId, check);
        check();
      }
      workspace = await captureWorkspaceResources(root, botId);
      if (keepLocalProject) await schedules?.assertMovable(logical);
      if (connections) {
        check();
        await connections.preflight(check);
        check();
      }
      const rollback: Compensate[] = [];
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
          const captured = connections;
          if (!assignments || !captured || id !== botId) throwIpcError('PRECONDITION_FAILED', 'Companion detach unavailable');
          for (const detach of [
            () => captured.detach(check, companionHeld),
            () => assignments.detach(id, check, companionHeld),
            () => ports.prepareImportDeletion(id, check),
          ]) {
            check();
            rollback.push(await detach());
          }
        },
        async onDeleteAborted() {
          const steps = rollback.splice(0).reverse();
          const settled = deleted ? 'deleted' : outcome();
          if (settled === 'present') for (const undo of steps) {
            try { companionHeld(); await undo(companionHeld); }
            catch (cause) { ports.log.warn('Companion detach rollback pending', { botId, error: String(cause) }); }
          }
          else if (!deleted && steps.length)
            ports.log.warn('Companion delete outcome unknown; detached resources await settlement', { botId, outcome: settled });
        },
        async deleteProfileAndDetachSessions(id, sessionIds, keepTaskHistory, projectSessionIds = [], options) {
          const ids = [...new Set([...sessionIds, ...projectSessionIds])];
          check();
          await ports.withTaskInputSuspended(ids, () => withSessionRouteLocks(ids, async () => {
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
            if (options?.recycleWorktrees === true && ports.recycleSessionWorktrees) {
              const deletedStates = result.sessionStates.filter(state => state.status === 'deleted');
              if (deletedStates.length > 0) {
                try {
                  check();
                  await ports.recycleSessionWorktrees(deletedStates, check);
                } catch (cause) {
                  ports.log.warn('Companion deleted session worktree recycle pending', { botId: id, error: String(cause) });
                }
              }
            }
          }));
        },
        async onDeleted(id, assertOwner, context) {
          assertOwner();
          if (!context?.skipCloudRetire) {
            await ports.retireCompanion(id, assertOwner, { keepLocalProject: context?.keepLocalProject === true });
          }
          assertOwner();
          const finish = (guard: Check) => ports.finishEnvironmentRemoval(root, id, guard);
          if (context?.keepLocalProject) await finish(assertOwner);
          else if (schedules) await schedules.remove(logical, { assertCurrent: assertOwner, finish });
          else throwIpcError('PRECONDITION_FAILED', 'Companion schedules unavailable');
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
