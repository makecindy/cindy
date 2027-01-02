import {
  createBotLifecycleCore,
  type BotDeletedContext,
  type BotLifecycleRunOptions,
  type BotLifecycleCorePorts,
} from './botLifecycleCore.js';

import { app, BrowserWindow, ipcMain } from 'electron';
import type { Maker } from '@cindy/maker-core';

import type {
  BotLifecycleActionRequest,
  BotLifecycleActionResult,
} from '../../shared/botLifecycle.js';
import { getDbClient } from '../localDb/client/current.js';
import { deleteBotProfileAndDetachSessionsInDb } from '../localDb/ipc/sessions.js';
import { removeRecentWorkdir } from '../localDb/ipc/recentWorkdirsCore.js';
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

export type { BotDeletedContext, BotLifecycleRunOptions };

const log = createLogger('maker-ipc:bot-lifecycle');

export interface BotLifecycleServiceDeps {
  maker: Maker;
  withTaskInputSuspended: BotLifecycleCorePorts['withTaskInputSuspended'];
  migrateProjectSchedules?: BotLifecycleCorePorts['migrateProjectSchedules'];
  deleteProfileAndDetachSessions?: (
    botId: string,
    sessionIds: string[],
    keepTaskHistory: boolean,
    projectSessionIds?: string[],
    options?: {
      preserveProjectSessions?: boolean;
      oldProjectDir?: string;
      retainedProjectDir?: string;
      recycleWorktrees?: boolean;
    },
  ) => Promise<void>;
  restartRuntime?: (sessionId: string, assertOwnerCurrent: () => void) => Promise<void>;
  now?: () => number;
  onPaused?: (botId: string) => void | Promise<void>;
  onBeforeDelete?: (botId: string) => void | Promise<void>;
  onDeleted?: (
    botId: string,
    assertOwnerCurrent: () => void,
    context?: BotDeletedContext,
  ) => void | Promise<void>;
  onResumed?: (botId: string) => void | Promise<void>;
  onLifecycleChanged?: (botId: string) => void | Promise<void>;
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

function broadcastRecentProjectChanged(projectDir: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('local-db:recent-workdirs:changed', { path: projectDir });
  }
}

export function createBotLifecycleService(deps: BotLifecycleServiceDeps) {
  return createBotLifecycleCore({
    ...deps,
    db: getDbClient,
    closeSession: id => deps.maker.closeSession(id),
    deleteProfileAndDetachSessions: deps.deleteProfileAndDetachSessions ?? deleteBotProfileAndDetachSessionsInDb,
    activeOwnerScopeKey,
    isAppSessionBoundaryPending,
    ownerScopedUserDataPath,
    resolveBotCanonicalSession,
    broadcastBotLifecycleChanged,
    broadcastBotRemoteResourceChanged,
    userDataDir: () => app.getPath('userData'),
    log,
    async removeRecentProject(projectDir) {
      if ((await removeRecentWorkdir(projectDir)).deleted) {
        broadcastRecentProjectChanged(projectDir);
      }
    },
    notifyRecentProjectChanged(projectDir) {
      broadcastRecentProjectChanged(projectDir);
    },
    async removeWallpaper(botId) {
      broadcastCompanionWallpapers(await deleteCompanionWallpaper(botId));
    },
  });
}

let registeredLifecycleService: ReturnType<typeof createBotLifecycleService> | null = null;
export function runRegisteredBotLifecycleAction(
  request: BotLifecycleActionRequest,
  beforeRun: () => Promise<void>,
  options?: BotLifecycleRunOptions,
) {
  if (!registeredLifecycleService) throwIpcError('PRECONDITION_FAILED', 'Lifecycle unavailable');
  return registeredLifecycleService.run(request, beforeRun, options);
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
      keepLocalProject: typeof body.keepLocalProject === 'boolean' ? body.keepLocalProject : undefined,
      worktreeDisposition:
        body.worktreeDisposition === 'retain' || body.worktreeDisposition === 'recycle'
          ? body.worktreeDisposition
          : undefined,
      keepTaskHistory: typeof body.keepTaskHistory === 'boolean' ? body.keepTaskHistory : undefined,
    }, undefined, body.keepLocalProject === false ? { explicitDiscardLocalProject: true } : undefined);
  });
}
