import { randomUUID } from 'node:crypto';

import { app, BrowserWindow, ipcMain } from 'electron';
import { eq } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';

import type {
  BotLifecycleActionRequest,
  BotLifecycleActionResult,
} from '../../shared/botLifecycle.js';
import { getDbClient } from '../localDb/client/current.js';
import { deleteBotProfileAndDetachSessionsInDb } from '../localDb/ipc/sessions.js';
import { removeRecentWorkdir } from '../localDb/ipc/recentWorkdirsCore.js';
import { readBotDeletionSessions } from '../localDb/botDeletionSessions.js';
import {
  botLifecycleEvents,
  botProfiles,
  botSessionLinks,
} from '../localDb/schema.js';
import { removeBotProfileFolder } from './botProfileFolder.js';
import { withBotProfileLocks } from './botProfileLock.js';
import { withWorkspaceMoveDeletion } from '../workspace-migration/service.js';
import { broadcastCompanionWallpapers } from '../appearance-settings-ipc.js';
import { deleteCompanionWallpaper } from '../custom-wallpaper.js';
import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';
import { resolveBotCanonicalSession } from './botCanonicalSessionRegistry.js';
import { broadcastBotRemoteResourceChanged } from './botRemoteResourceInvalidation.js';
import { signalBotProfilesChanged } from './botProfilesChangedSignal.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';

const log = createLogger('maker-ipc:bot-lifecycle');

export interface BotLifecycleServiceDeps {
  maker: Maker;
  deleteProfileAndDetachSessions?: (
    botId: string,
    sessionIds: string[],
    keepTaskHistory: boolean,
    projectSessionIds?: string[],
  ) => Promise<void>;
  restartRuntime?: (sessionId: string, assertOwnerCurrent: () => void) => Promise<void>;
  now?: () => number;
  onPaused?: (botId: string) => void | Promise<void>;
  onBeforeDelete?: (botId: string) => void | Promise<void>;
  onDeleted?: (botId: string, assertOwnerCurrent: () => void) => void | Promise<void>;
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
): Promise<BotLifecycleActionResult> {
  const current = lifecycleLocks.get(botId);
  if (current?.action === action) return current.promise;
  const execute = () => withBotProfileLocks([botId], run);
  const start = current ? current.promise.catch(() => undefined).then(execute) : execute();
  const next = start.finally(() => {
    if (lifecycleLocks.get(botId)?.promise === next) lifecycleLocks.delete(botId);
  });
  lifecycleLocks.set(botId, { action, promise: next });
  return next;
}

function broadcastBotLifecycleChanged(payload: {
  botId: string;
  action: BotLifecycleActionRequest['action'];
}): void {
  signalBotProfilesChanged();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.BOT_LIFECYCLE_CHANGED, payload);
    } catch (error) {
      log.warn('Bot lifecycle broadcast failed', { error: String(error) });
    }
  }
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

export function createBotLifecycleService(deps: BotLifecycleServiceDeps) {
  const now = deps.now ?? Date.now;
  const deleteProfileAndDetachSessions =
    deps.deleteProfileAndDetachSessions ?? deleteBotProfileAndDetachSessionsInDb;
  const notifyLifecycleChanged = async (
    botId: string,
    action: BotLifecycleActionRequest['action'],
  ): Promise<void> => {
    broadcastBotLifecycleChanged({ botId, action });
    broadcastBotRemoteResourceChanged(botId);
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
    const settled = await Promise.allSettled(ids.map((sessionId) => deps.maker.closeSession(sessionId)));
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
    const db = getDbClient().drizzle;
    const at = now();
    await getDbClient().tx('bots.pauseLifecycle', {
      botId,
      canonicalSessionId,
      expectedProfileStatus: profile.status,
      at,
      eventId: randomUUID(),
    });

    const [closed] = await Promise.all([
      closeBotSessions(botId),
      deps.onPaused?.(botId),
    ]);
    const warnings = [...closed.warnings];
    const completedAt = now();
    await db.insert(botLifecycleEvents).values({
      id: randomUUID(),
      botId,
      sessionId: canonicalSessionId,
      eventType: warnings.length > 0 ? 'paused-with-warnings' : 'paused',
      payloadJson: JSON.stringify({ warnings }),
      createdAt: completedAt,
    });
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
    });
    const result = lifecycleResult(botId, 'resume', 'active', {});
    await notifyLifecycleChanged(botId, 'resume');
    await deps.onResumed?.(botId);
    return result;
  };

  const restart = async (botId: string, owner: string): Promise<BotLifecycleActionResult> => {
    const assertOwnerCurrent = () => {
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
    });
    assertOwnerCurrent();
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
    });
    broadcastBotRemoteResourceChanged(request.botId);

    return { warnings: [] };
  };

  const remove = async (
    request: BotLifecycleActionRequest,
  ): Promise<BotLifecycleActionResult> => {
    const ownerScopeAtEntry = activeOwnerScopeKey();
    const ownerRootAtEntry = ownerScopedUserDataPath();
    const assertOwnerUnchanged = (): void => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeAtEntry) {
        throwIpcError('PRECONDITION_FAILED', '账号已切换，请重新发起删除');
      }
    };
    return withWorkspaceMoveDeletion(ownerRootAtEntry, request.botId, assertOwnerUnchanged, async (cancelPending) => {
      const profile = await readProfile(request.botId);
      assertOwnerUnchanged();
      if (request.confirmName !== profile.displayName) {
        throwIpcError('INVALID_PARAMS', '请输入完整 Bot 名称以确认永久删除');
      }
      if (profile.status === 'deleting') {
        throwIpcError('PRECONDITION_FAILED', 'Bot 已在永久删除流程中');
      }
      await getDbClient().tx('bots.prepareProfileDeletion', { botId: request.botId });
      assertOwnerUnchanged();
      let preparationWarnings: string[] = [];
      if (profile.status !== 'archived') {
        const prepared = await prepareForDeletion({
          botId: request.botId,
          worktreeDisposition: request.worktreeDisposition ?? 'retain',
        });
        preparationWarnings = prepared.warnings;
      }

      const { sessionIds, ownedSessionIds, projectSessionIds, projectDir } = await readBotDeletionSessions(
        getDbClient().drizzle, ownerRootAtEntry, request.botId,
      );
      const closed = await closeBotSessions(request.botId);
      const unlinkedProjectSessionIds = projectSessionIds.filter((id) => !sessionIds.includes(id));
      const projectClosed = await Promise.allSettled(unlinkedProjectSessionIds.map((sessionId) => deps.maker.closeSession(sessionId)));
      closed.warnings.push(...projectClosed.flatMap((result, index) => result.status === 'rejected'
        ? [`SESSION_CLOSE_FAILED:${unlinkedProjectSessionIds[index]}:${String(result.reason)}`] : []));

      assertOwnerUnchanged();
      await deps.onBeforeDelete?.(request.botId);
      assertOwnerUnchanged();
      try {
        await deleteProfileAndDetachSessions(
          request.botId,
          ownedSessionIds,
          request.keepTaskHistory === true,
          projectSessionIds,
        );
      } catch (error) {
        assertOwnerUnchanged();
        const remaining = await getDbClient().drizzle.select({ id: botProfiles.id })
          .from(botProfiles).where(eq(botProfiles.id, request.botId)).limit(1)
          .catch(() => { throw error; });
        assertOwnerUnchanged();
        if (remaining.length) throw error;
        preparationWarnings.push('DELETED_BOT_TASK_CLEANUP_PENDING');
        log.warn('Bot task cleanup failed after committed deletion', { botId: request.botId, error: String(error) });
      }
      try {
        await cancelPending();
      } catch {
        preparationWarnings.push('WORKSPACE_MOVE_CANCELLATION_PENDING');
        log.warn('Deleted companion workspace move cancellation remains pending', { botId: request.botId });
      }
      try {
        assertOwnerUnchanged();
        await deps.onDeleted?.(request.botId, assertOwnerUnchanged);
      } catch {
        preparationWarnings.push('IMPORTED_ENVIRONMENT_CLEANUP_PENDING');
        log.warn('Imported companion environment cleanup remains pending', { botId: request.botId });
      }

      try {
        await removeBotProfileFolder(
          ownerRootAtEntry,
          request.botId,
          app.getPath('userData'),
        );
      } catch (cause) {
        log.warn('remove bot profile folder failed', {
          botId: request.botId,
          error: String(cause),
        });
      }

      try {
        if ((await removeRecentWorkdir(projectDir)).deleted) {
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) win.webContents.send('local-db:recent-workdirs:changed', { path: projectDir });
          }
        }
      } catch (cause) {
        log.warn('remove teammate project from project list failed', { botId: request.botId, error: String(cause) });
      }

      try {
        const nextWallpapers = await deleteCompanionWallpaper(request.botId);
        broadcastCompanionWallpapers(nextWallpapers);
      } catch (cause) {
        log.warn('remove companion wallpaper failed', { botId: request.botId, error: String(cause) });
      }

      const result = lifecycleResult(request.botId, 'delete', 'deleted', {
        sessions: sessionIds.length + unlinkedProjectSessionIds.length,
      }, [...preparationWarnings, ...closed.warnings]);
      await notifyLifecycleChanged(request.botId, 'delete');
      return result;
    });
  };

  const run = (request: BotLifecycleActionRequest, beforeRun?: () => Promise<void>): Promise<BotLifecycleActionResult> => {
    const owner = activeOwnerScopeKey();
    return withBotLifecycleLock(request.botId, request.action, async () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed');
      await beforeRun?.();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed');
      if (request.action === 'pause') return pause(request.botId);
      if (request.action === 'resume') return resume(request.botId);
      if (request.action === 'restart') return restart(request.botId, owner);
      if (request.action === 'delete') return remove(request);
      throwIpcError('PRECONDITION_FAILED', `${request.action} 尚未接入 Bot 生命周期协调器`);
    });
  };

  return { run };
}

let registeredLifecycleService: ReturnType<typeof createBotLifecycleService> | null = null;
export function runRegisteredBotLifecycleAction(request: BotLifecycleActionRequest, beforeRun: () => Promise<void>) {
  if (!registeredLifecycleService) throwIpcError('PRECONDITION_FAILED', 'Lifecycle unavailable');
  return registeredLifecycleService.run(request, beforeRun);
}

export function registerBotLifecycleHandlers(deps: BotLifecycleServiceDeps): void {
  const service = createBotLifecycleService(deps);
  registeredLifecycleService = service;
  ipcMain.handle(MAKER_INVOKE.BOT_LIFECYCLE_ACTION, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = requireObject(raw, 'request');
    const botId = requireString(body.botId, 'botId');
    const action = requireString(body.action, 'action');
    if (!['pause', 'resume', 'restart', 'delete'].includes(action)) {
      throwIpcError('INVALID_PARAMS', '未知 Bot 生命周期操作');
    }
    return service.run({
      botId,
      action: action as BotLifecycleActionRequest['action'],
      confirmName: typeof body.confirmName === 'string' ? body.confirmName : undefined,
      worktreeDisposition:
        body.worktreeDisposition === 'retain' || body.worktreeDisposition === 'recycle'
          ? body.worktreeDisposition
          : undefined,
      keepTaskHistory: body.keepTaskHistory === true,
    });
  });
}
