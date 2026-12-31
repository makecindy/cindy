import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { BotLifecycleActionRequest, BotLifecycleActionResult } from '../../shared/botLifecycle.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { botLifecycleEvents, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { readBotDeletionSessions } from '../localDb/botDeletionSessions.js';
import { withWorkspaceMoveDeletion } from '../workspace-migration/service.js';
import { removeBotProfileFolder } from './botProfileFolder.js';
import {
  promoteBotWorkspaceToProject,
  registerRetainedBotProject,
  resolveBotDeletionOptions,
} from './botDeleteProjectCore.js';
import { withBotProfileLocks } from './botProfileLock.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { resolveBotCanonicalSession } from './botCanonicalSessionRegistry.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { readSkippedImportAutomationRestoreWarnings } from '../bot-import/importDeletionWarningsCore.js';

export interface BotDeletedContext {
  keepLocalProject: boolean;
  retainedProjectDir: string | null;
  removedSessionIds?: ReadonlySet<string>;
  skipCloudRetire?: boolean;
  expectedActorId?: string;
}

export interface BotLifecycleRunOptions {
  skipCloudRetire?: boolean;
  expectedActorId?: string;
}

export interface BotLifecycleCorePorts {
  db(): DbClient;
  closeSession(id: string): Promise<unknown>;
  withTaskInputSuspended<T>(ids: string[], work: () => Promise<T>): Promise<T>;
  migrateProjectSchedules?(from: string, to: string, assertCurrent: () => void): Promise<unknown>;
  resolveBotCanonicalSession: typeof resolveBotCanonicalSession;
  userDataDir(): string;
  ownerScopedUserDataPath(): string;
  isAppSessionBoundaryPending(): boolean;
  activeOwnerScopeKey(): string;
  deleteProfileAndDetachSessions(
    botId: string,
    ids: string[],
    keep: boolean,
    projectIds?: string[],
    options?: {
      preserveProjectSessions?: boolean;
      oldProjectDir?: string;
      retainedProjectDir?: string;
      recycleWorktrees?: boolean;
    },
  ): Promise<void>;
  removeRecentProject(dir: string): Promise<void>;
  notifyRecentProjectChanged?: (dir: string) => void | Promise<void>;
  removeWallpaper(id: string): Promise<void>;
  broadcastBotLifecycleChanged(payload: { botId: string; action: BotLifecycleActionRequest['action'] }): void;
  broadcastBotRemoteResourceChanged(id: string): void;
  log: { warn(message: string, fields: Record<string, unknown>): void };
  restartRuntime?: (sessionId: string, assertOwnerCurrent: () => void) => Promise<void>;
  now?: () => number;
  onPaused?: (botId: string) => void | Promise<void>;
  onBeforeDelete?: (botId: string) => void | Promise<void>;
  onDeleteAborted?: (botId: string) => void | Promise<void>;
  onDeleted?: (
    botId: string,
    assertOwnerCurrent: () => void,
    context?: BotDeletedContext,
  ) => void | Promise<void>;
  onResumed?: (botId: string) => void | Promise<void>;
  onLifecycleChanged?: (botId: string) => void | Promise<void>;
}

const lifecycleLocks = new Map<
  string,
  { action: BotLifecycleActionRequest['action']; promise: Promise<BotLifecycleActionResult> }
>();

function withBotLifecycleLock(
  botId: string,
  action: BotLifecycleActionRequest['action'],
  run: () => Promise<BotLifecycleActionResult>,
  locks: typeof lifecycleLocks,
): Promise<BotLifecycleActionResult> {
  const current = locks.get(botId);
  if (current?.action === action) return current.promise;
  const execute = () => withBotProfileLocks([botId], run);
  const start = current ? current.promise.catch(() => undefined).then(execute) : execute();
  const next = start.finally(() => {
    if (locks.get(botId)?.promise === next) locks.delete(botId);
  });
  locks.set(botId, { action, promise: next });
  return next;
}

function lifecycleResult(
  botId: string,
  action: BotLifecycleActionRequest['action'],
  status: BotLifecycleActionResult['status'],
  affected: Partial<BotLifecycleActionResult['affected']>,
  warnings: string[] = [],
): BotLifecycleActionResult {
  return {
    botId,
    action,
    status,
    affected: {
      sessions: affected.sessions ?? 0,
      routes: affected.routes ?? 0,
      automations: affected.automations ?? 0,
      delegations: affected.delegations ?? 0,
      deliveries: affected.deliveries ?? 0,
      worktrees: affected.worktrees ?? 0,
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function createBotLifecycleCore(deps: BotLifecycleCorePorts, assertCurrent?: () => void, assertDelivery?: () => void) {
  const settle = assertDelivery ?? assertCurrent;
  const locks: typeof lifecycleLocks = assertCurrent ? new Map() : lifecycleLocks;
  const now = deps.now ?? Date.now;
  const { deleteProfileAndDetachSessions, log, broadcastBotLifecycleChanged, broadcastBotRemoteResourceChanged,
    activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath, resolveBotCanonicalSession } = deps;
  const getDbClient = () => { assertCurrent?.(); return deps.db(); };
  const notifyLifecycleChanged = async (
    botId: string,
    action: BotLifecycleActionRequest['action'],
  ): Promise<void> => {
    settle?.();
    broadcastBotLifecycleChanged({ botId, action });
    broadcastBotRemoteResourceChanged(botId);
    settle?.();
    await deps.onLifecycleChanged?.(botId);
  };

  const readProfile = async (botId: string) => {
    const [profile] = await getDbClient()
      .drizzle.select()
      .from(botProfiles)
      .where(eq(botProfiles.id, botId))
      .limit(1);
    if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
    return profile;
  };

  const readCanonicalSessionId = async (botId: string): Promise<string | null> => {
    const canonical = await resolveBotCanonicalSession(botId);
    return canonical.status === 'resolved' ? canonical.sessionId : null;
  };

  const closeBotSessions = async (botId: string): Promise<{ count: number; warnings: string[] }> => {
    const links = await getDbClient()
      .drizzle.select({ sessionId: botSessionLinks.sessionId })
      .from(botSessionLinks)
      .where(eq(botSessionLinks.botId, botId));
    const ids = [...new Set(links.map((row) => row.sessionId))];
    assertCurrent?.();
    const settled = await Promise.allSettled(ids.map((sessionId) => deps.closeSession(sessionId)));
    const warnings = settled.flatMap((result, index) =>
      result.status === 'rejected'
        ? [`SESSION_CLOSE_FAILED:${ids[index]}:${String(result.reason)}`]
        : [],
    );
    return { count: ids.length, warnings };
  };

  const pause = async (botId: string): Promise<BotLifecycleActionResult> => {
    const profile = await readProfile(botId);
    const canonicalSessionId = await readCanonicalSessionId(botId);
    if (profile.status === 'archived' || profile.status === 'deleting') {
      throwIpcError('PRECONDITION_FAILED', `Bot 当前状态为 ${profile.status}`);
    }
    const db = drizzleForWrite(getDbClient(), assertCurrent);
    const at = now();
    await getDbClient().tx('bots.pauseLifecycle', {
      botId,
      canonicalSessionId,
      expectedProfileStatus: profile.status,
      at,
      eventId: randomUUID(),
    }, undefined, assertCurrent);

    assertCurrent?.();
    const [closed] = await Promise.all([
      closeBotSessions(botId),
      deps.onPaused?.(botId),
    ]);
    const warnings = [...closed.warnings];
    const completedAt = now();
    assertCurrent?.();
    await db.insert(botLifecycleEvents).values({
      id: randomUUID(),
      botId,
      sessionId: canonicalSessionId,
      eventType: warnings.length > 0 ? 'paused-with-warnings' : 'paused',
      payloadJson: JSON.stringify({ warnings }),
      createdAt: completedAt,
    }).run();
    const result = lifecycleResult(
      botId,
      'pause',
      'paused',
      { sessions: closed.count },
      warnings,
    );
    await notifyLifecycleChanged(botId, 'pause');
    return result;
  };

  const resume = async (botId: string): Promise<BotLifecycleActionResult> => {
    const profile = await readProfile(botId);
    const canonicalSessionId = await readCanonicalSessionId(botId);
    if (profile.status === 'archived' || profile.status === 'deleting') {
      throwIpcError('PRECONDITION_FAILED', `Bot 当前状态为 ${profile.status}`);
    }
    const at = now();
    await getDbClient().tx('bots.resumeLifecycle', {
      botId,
      canonicalSessionId,
      expectedProfileStatus: profile.status,
      at,
      eventId: randomUUID(),
    }, undefined, assertCurrent);
    const result = lifecycleResult(botId, 'resume', 'active', {});
    await notifyLifecycleChanged(botId, 'resume');
    settle?.();
    await deps.onResumed?.(botId);
    return result;
  };

  const restart = async (botId: string, owner: string): Promise<BotLifecycleActionResult> => {
    const assertOwnerCurrent = () => {
      assertCurrent?.();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) {
        throwIpcError('PRECONDITION_FAILED', 'Bot restart owner changed');
      }
    };
    assertOwnerCurrent();
    const profile = await readProfile(botId);
    assertOwnerCurrent();
    if (profile.status !== 'active' && profile.status !== 'error') {
      throwIpcError('PRECONDITION_FAILED', 'Bot must be active to restart');
    }
    const sessionId = await readCanonicalSessionId(botId);
    assertOwnerCurrent();
    if (!sessionId || !deps.restartRuntime) {
      throwIpcError('PRECONDITION_FAILED', 'Bot runtime is not available for restart');
    }
    try {
      await deps.restartRuntime(sessionId, assertOwnerCurrent);
    } catch (error) {
      log.warn('Bot restart failed', { botId, error: String(error) });
      throwIpcError('PRECONDITION_FAILED', 'Bot restart failed; retry when the runtime is available');
    }
    assertOwnerCurrent();
    await getDbClient().tx('bots.resumeLifecycle', {
      botId,
      canonicalSessionId: sessionId,
      expectedProfileStatus: profile.status,
      at: now(),
      eventId: randomUUID(),
    }, undefined, assertCurrent);
    (assertDelivery ?? assertOwnerCurrent)();
    await notifyLifecycleChanged(botId, 'restart');
    return lifecycleResult(botId, 'restart', 'active', { sessions: 1 });
  };

  const prepareForDeletion = async (request: {
    botId: string;
    worktreeDisposition?: BotLifecycleActionRequest['worktreeDisposition'];
  }): Promise<{ warnings: string[] }> => {
    let profile = await readProfile(request.botId);
    if (profile.status === 'deleting') {
      throwIpcError('PRECONDITION_FAILED', 'Bot 正在永久删除');
    }
    if (profile.status === 'archived') {
      return { warnings: [] };
    }

    if (profile.status !== 'paused') {
      await pause(request.botId);
      profile = await readProfile(request.botId);
    }

    const canonicalSessionId = await readCanonicalSessionId(request.botId);
    const at = now();
    await getDbClient().tx<{ sessions: number }>('bots.archiveLifecycle', {
      botId: request.botId,
      canonicalSessionId,
      expectedProfileStatus: profile.status,
      worktreeDisposition: request.worktreeDisposition ?? 'retain',
      at,
      eventId: randomUUID(),
    }, undefined, assertCurrent);
    assertCurrent?.();
    broadcastBotRemoteResourceChanged(request.botId);

    return { warnings: [] };
  };

  const remove = async (
    request: BotLifecycleActionRequest,
    options?: BotLifecycleRunOptions,
  ): Promise<BotLifecycleActionResult> => {
    const ownerScopeAtEntry = activeOwnerScopeKey();
    const ownerRootAtEntry = ownerScopedUserDataPath();
    const assertOwnerUnchanged = (): void => {
      assertCurrent?.();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeAtEntry) {
        throwIpcError('PRECONDITION_FAILED', '账号已切换，请重新发起删除');
      }
    };
    const deletion = resolveBotDeletionOptions(request);
    return withWorkspaceMoveDeletion(ownerRootAtEntry, request.botId, assertOwnerUnchanged, async (cancelPending) => {
      const profile = await readProfile(request.botId);
      assertOwnerUnchanged();
      if (profile.status === 'deleting') {
        throwIpcError('PRECONDITION_FAILED', 'Bot 已在永久删除流程中');
      }
      await getDbClient().tx('bots.prepareProfileDeletion', { botId: request.botId }, undefined, assertCurrent);
      assertOwnerUnchanged();
      const activeBotSessions = deletion.keepLocalProject ? [] : await getDbClient().drizzle
        .select({ id: sessions.id })
        .from(botSessionLinks)
        .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
        .where(and(eq(botSessionLinks.botId, request.botId), eq(sessions.source, 'bot'), eq(sessions.status, 'active')));
      assertOwnerUnchanged();
      let preparationWarnings: string[] = [];
      if (profile.status !== 'archived') {
        const prepared = await prepareForDeletion({
          botId: request.botId,
          worktreeDisposition: deletion.worktreeDisposition,
        });
        preparationWarnings = prepared.warnings;
      }

      const { sessionIds, ownedSessionIds, projectSessionIds, projectDir } = await readBotDeletionSessions(
        getDbClient().drizzle, ownerRootAtEntry, request.botId,
      );
      const removedSessionIds = new Set(projectSessionIds);
      for (const { id } of activeBotSessions) {
        if (ownedSessionIds.includes(id)) removedSessionIds.add(id);
      }
      const unlinkedProjectSessionIds = projectSessionIds.filter((id) => !sessionIds.includes(id));
      const finish = async () => {
        const closed = await closeBotSessions(request.botId);
        assertCurrent?.();
        const projectClosed = await Promise.allSettled(unlinkedProjectSessionIds.map((sessionId) => deps.closeSession(sessionId)));
        closed.warnings.push(...projectClosed.flatMap((result, index) => result.status === 'rejected'
          ? [`SESSION_CLOSE_FAILED:${unlinkedProjectSessionIds[index]}:${String(result.reason)}`] : []));

        if (deletion.keepLocalProject && closed.warnings.length) throw new Error(closed.warnings[0]);

        assertOwnerUnchanged();
        let retainedProjectDir: string | null = null;
        try {
          await deps.onBeforeDelete?.(request.botId);
          assertOwnerUnchanged();
          try {
            const skippedImportAutomations = await readSkippedImportAutomationRestoreWarnings(
              ownerRootAtEntry,
              request.botId,
            );
            assertOwnerUnchanged();
            preparationWarnings.push(...skippedImportAutomations);
          } catch (cause) {
            assertOwnerUnchanged();
            log.warn('Read skipped imported automation restore warnings failed', {
              botId: request.botId,
              error: String(cause),
            });
          }
          if (deletion.keepLocalProject) {
            const promoted = await promoteBotWorkspaceToProject({
              ownerRoot: ownerRootAtEntry,
              botId: request.botId,
              displayName: profile.displayName,
              assertCurrent: assertOwnerUnchanged,
            });
            retainedProjectDir = promoted.retainedProjectDir;
            if (retainedProjectDir) {
              await deps.migrateProjectSchedules?.(projectDir, retainedProjectDir, assertOwnerUnchanged);
            }
          }
          assertOwnerUnchanged();
          try {
            await deleteProfileAndDetachSessions(
              request.botId,
              ownedSessionIds,
              deletion.keepTaskHistory,
              projectSessionIds,
              deletion.keepLocalProject
                ? {
                    preserveProjectSessions: true,
                    oldProjectDir: projectDir,
                    retainedProjectDir: retainedProjectDir ?? undefined,
                    recycleWorktrees: false,
                  }
                : { recycleWorktrees: deletion.worktreeDisposition === 'recycle' },
            );
          } catch (error) {
            if (isDbTransportOutcomeUnknown(error)) throw error;
            assertOwnerUnchanged();
            const remaining = await getDbClient().drizzle.select({ id: botProfiles.id })
              .from(botProfiles).where(eq(botProfiles.id, request.botId)).limit(1)
              .catch(() => { throw error; });
            assertOwnerUnchanged();
            if (remaining.length) throw error;
            preparationWarnings.push('DELETED_BOT_TASK_CLEANUP_PENDING');
            log.warn('Bot task cleanup failed after committed deletion', { botId: request.botId, error: String(error) });
          }
        } catch (error) {
          try {
            await deps.onDeleteAborted?.(request.botId);
          } catch (cause) {
            log.warn('Bot delete compensation failed', { botId: request.botId, error: String(cause) });
          }
          throw error;
        }
        try {
          assertCurrent?.();
          await cancelPending();
        } catch {
          preparationWarnings.push('WORKSPACE_MOVE_CANCELLATION_PENDING');
          log.warn('Deleted companion workspace move cancellation remains pending', { botId: request.botId });
        }
        try {
          assertOwnerUnchanged();
          if (!options?.skipCloudRetire && (companionHomes.isShadowed(request.botId) || !companionHomes.isHomeHere(request.botId))) {
            preparationWarnings.push('COMPANION_LOCAL_COPY_DELETED');
          }
          await deps.onDeleted?.(request.botId, assertOwnerUnchanged, {
            keepLocalProject: deletion.keepLocalProject,
            retainedProjectDir,
            ...(!deletion.keepLocalProject ? { removedSessionIds } : {}),
            skipCloudRetire: options?.skipCloudRetire,
            ...(options?.expectedActorId ? { expectedActorId: options.expectedActorId } : {}),
          });
        } catch {
          preparationWarnings.push('IMPORTED_ENVIRONMENT_CLEANUP_PENDING');
          log.warn('Imported companion environment cleanup remains pending', { botId: request.botId });
        }

        try {
          assertOwnerUnchanged();
          await removeBotProfileFolder(
            ownerRootAtEntry,
            request.botId,
            deps.userDataDir(),
            assertOwnerUnchanged,
          );
        } catch (cause) {
          log.warn('remove bot profile folder failed', {
            botId: request.botId,
            error: String(cause),
          });
        }

        try {
          assertOwnerUnchanged();
          if (retainedProjectDir) {
            const changedDirs = await registerRetainedBotProject({
              oldProjectDir: projectDir,
              retainedProjectDir,
              displayName: profile.displayName,
              assertCurrent: assertOwnerUnchanged,
            });
            for (const changedDir of changedDirs) {
              await deps.notifyRecentProjectChanged?.(changedDir);
            }
          } else {
            await deps.removeRecentProject(projectDir);
          }
        } catch (cause) {
          log.warn('remove teammate project from project list failed', { botId: request.botId, error: String(cause) });
        }

        try {
          assertOwnerUnchanged();
          await deps.removeWallpaper(request.botId);
        } catch (cause) {
          log.warn('remove companion wallpaper failed', { botId: request.botId, error: String(cause) });
        }

        const result = lifecycleResult(request.botId, 'delete', 'deleted', {
          sessions: sessionIds.length + unlinkedProjectSessionIds.length,
        }, [...preparationWarnings, ...closed.warnings]);
        if (!isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScopeAtEntry) {
          await notifyLifecycleChanged(request.botId, 'delete');
        }
        return result;
      };
      return deletion.keepLocalProject
        ? deps.withTaskInputSuspended([...sessionIds, ...unlinkedProjectSessionIds], finish)
        : finish();
    });
  };

  const run = (
    request: BotLifecycleActionRequest,
    beforeRun?: () => Promise<void>,
    options?: BotLifecycleRunOptions,
  ): Promise<BotLifecycleActionResult> => {
    try { assertCurrent?.(); } catch (error) { return Promise.reject(error); }
    const owner = activeOwnerScopeKey();
    return withBotLifecycleLock(request.botId, request.action, async () => {
      assertCurrent?.();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed');
      await beforeRun?.();
      assertCurrent?.();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed');
      if (request.action === 'pause') return pause(request.botId);
      if (request.action === 'resume') return resume(request.botId);
      if (request.action === 'restart') return restart(request.botId, owner);
      if (request.action === 'delete') return remove(request, options);
      throwIpcError('PRECONDITION_FAILED', `${request.action} 尚未接入 Bot 生命周期协调器`);
    }, locks);
  };

  return { run };
}
