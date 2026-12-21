import { refineCreatedTaskTitle } from '../../maker-ipc/createdTaskTitles.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import { listPluginSessionStatuses } from '../../maker-ipc/pluginObserveTasks.js';
import { completeSessionsOnDesktop } from '../completeSessions.desktop.js';
import { isTaskBusyForArchive } from '../../task-management/service.js';
import { reconcileDeletedTaskViewState } from '../../mcp-apps/viewStateStore.js';
import { registerCompanionImport } from '../../bot-import/registration.js';
import { registerTaskTagsIpc } from './taskTags';

import { app, ipcMain } from 'electron';
import path from 'node:path';

import { closeDb, ensureReady, getCurrentUserId } from '../index';
import { getCurrentDbClientUserId, tryGetDbClient } from '../client/current';
import {
  registerSessionIpc,
  type RegisterSessionIpcOpts,
  type SessionWorktreeRecycle,
  setSessionWorktreeBindingLookup,
  setSessionWorktreeRecycle,
} from './sessions';
import { registerMessageIpc } from './messages';
import { registerOrcaWorkflowIpc } from './orcaTeams';
import { registerSessionImportIpc } from '../../session-import/ipc';
import { registerSessionShareIpc } from './session-share';
import { registerRecentWorkdirsIpc } from './recentWorkdirs';
import { registerProjectAliasesIpc } from './projectAliases';
import { registerRightSidebarTabsIpc } from './rightSidebarTabs.desktop';
import { registerSubagentRunsIpc } from './subagentRuns';
import { enqueueDurableWrite } from '../../messagePersistBroadcaster.desktop';
import { registerDevSqliteVecIpc } from './dev/sqliteVec';
import { registerSearchIpc } from './search.desktop';
import { registerRemoteHistoryIpc } from './history.desktop';
import { registerHistoryQueryIpc } from './historyQuery';
import { recoverActiveTeammateInvitations, registerBotIpc } from './bots';
import { registerBotSkillSettingsIpc } from './botSkillSettingsIpc';
import { botRemoteManagement } from './botRemoteManagement';
import { registerBotRemoteResourceProvider } from './botRemoteResourceProvider';

import { createLogger } from '../../logger';
import { recordDesktopDevLocalDbStartupResult } from '../../devStartupStatus';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../../shared/dataOwnerPush.js';
import { parseGuestAdoptionDecision } from '../../../shared/guestAdoption.js';
import {
  createOwnerEnsureCoordinator,
  type OwnerEnsureBlock,
  type OwnerEnsureRequest,
} from './ownerEnsureCoordinator';
import { replyToEnsureReady, type EnsureReadyReply } from '../ensureReadyReply.js';
import { reconcileSessionMediaRefsForDeletedSessions } from '../../cindy-media/sessionCleanup';
import { reconcileGeneratedImageRecovery } from '../../cindy-media/generatedImageRecovery';
import { reconcileMediaRefCompensationsForOwner } from '../../cindy-media/refCompensationJournal.desktop';
import { setSessionRouteLockImplementation } from '../sessionRouteLock';
import { LOCAL_DATA_OWNER_ID } from '../../appSessionState';
import { ensureDialogueWorkspaceDir } from '../dialogueWorkspace';
import { isUiMockDataEnabled, seedUiMockData } from '../uiMockSeed';

const log = createLogger('registerAll');
const MEDIA_REF_COMPENSATION_BUSY_RETRY_MS = 12_000;

function startMediaRefCompensationReconcile(
  userId: string,
  client: NonNullable<ReturnType<typeof tryGetDbClient>>,
  isOwnerCurrent: () => boolean,
): void {
  const run = async (allowBusyRetry: boolean): Promise<void> => {
    if (!isOwnerCurrent()) return;
    const result = await reconcileMediaRefCompensationsForOwner({
      ownerId: userId,
      db: client.drizzle,
      isOwnerCurrent,
    });
    if (!allowBusyRetry || result.busy === 0 || !isOwnerCurrent()) return;
    const retry = setTimeout(() => {
      void run(false).catch((error) => {
        log.warn('delayed media reference compensation reconcile failed', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, MEDIA_REF_COMPENSATION_BUSY_RETRY_MS);
    retry.unref?.();
  };
  void reconcileGeneratedImageRecovery().catch(() => log.warn('native image cleanup reconciliation deferred'));
  void run(true).catch((error) => {
    log.warn('media reference compensation reconcile failed', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export interface RegisterLocalDbIpcOpts {
  reopenVideoSettlementForSession?: (sessionId: string) => Promise<void>;
  isSessionTurnPendingCompletion?: (sessionId: string) => boolean;
  readHistoryLiveMessages?: (sessionId: string) => import('../../../renderer/lib/ccAgent.types').Message[];
  resolveContextWindow?: RegisterSessionIpcOpts['resolveContextWindow'];
  isOwnerCurrent?: (userId: string, recovery?: DataOwnerPushStamp) => boolean;
  discardStaleOwner?: (userId: string) => void | Promise<void>;
  beforeEnsureReady?: (
    userId: string,
    recovery?: DataOwnerPushStamp,
    request?: OwnerEnsureRequest,
  ) => void | OwnerEnsureBlock | Promise<void | OwnerEnsureBlock>;
  requestWorktreeRecycle?: SessionWorktreeRecycle;
  lookupSessionWorktreeBinding?: (sessionId: string) => string | null;
  localPluginWorktrees?: RegisterSessionIpcOpts['localPluginWorktrees'];
  closeIdleSessionForMove?: (sessionId: string, storedAgentKind: string) => Promise<boolean>;
  applyContextWindowBudget?: RegisterSessionIpcOpts['applyContextWindowBudget'];
  withSessionLock?: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>;
  isParentPiSessionLive?: (sessionId: string) => boolean;
  onReady?: (userId: string) => void | Promise<void>;
}

export function registerLocalDbIpc(opts: RegisterLocalDbIpcOpts = {}): void {
  setSessionWorktreeRecycle(opts.requestWorktreeRecycle ?? null);
  setSessionWorktreeBindingLookup(opts.lookupSessionWorktreeBinding ?? null);
  setSessionRouteLockImplementation(opts.withSessionLock ?? null);
  const runEnsureReady = createOwnerEnsureCoordinator({
    isOwnerCurrent: opts.isOwnerCurrent ?? (() => true),
    beforeEnsureReady: opts.beforeEnsureReady,
    ensureReady,
    getCorruptionError: (userId) => getCurrentDbClientUserId() === userId
      ? tryGetDbClient()?.corruptionError ?? null : null,
    onReady: async (userId) => {
      await opts.onReady?.(userId);
      const client = tryGetDbClient();
      if (
        !client ||
        getCurrentDbClientUserId() !== userId ||
        !(opts.isOwnerCurrent?.(userId) ?? true)
      ) {
        return;
      }
      const isReadyOwnerCurrent = (): boolean =>
        tryGetDbClient() === client &&
        getCurrentDbClientUserId() === userId &&
        (opts.isOwnerCurrent?.(userId) ?? true);
      if (isUiMockDataEnabled() && userId === LOCAL_DATA_OWNER_ID) {
        try {
          const added = await seedUiMockData({
            db: client.drizzle,
            projectRoot: path.join(app.getPath('userData'), 'ui-mock', 'projects'),
            dialogueDir: ensureDialogueWorkspaceDir,
          });
          log.info('ui mock data seeded', { added });
        } catch (error) {
          log.warn('ui mock data seed failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (!isReadyOwnerCurrent()) return;
      }
      await recoverActiveTeammateInvitations();
      if (!isReadyOwnerCurrent()) return;
      void reconcileDeletedTaskViewState(client, isReadyOwnerCurrent);
      startMediaRefCompensationReconcile(userId, client, isReadyOwnerCurrent);
      const withSessionLock = opts.withSessionLock;
      const db = client.drizzle;
      void (async () => {
        if (!isReadyOwnerCurrent()) return;
        if (
          !isReadyOwnerCurrent() ||
          !withSessionLock
        ) {
          return;
        }
        await reconcileSessionMediaRefsForDeletedSessions({
          db,
          isOwnerCurrent: isReadyOwnerCurrent,
          withSessionLock,
        });
      })().catch((error) => {
        log.warn('deleted task media reconcile failed', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    onReadyError: (userId, err) => {
      log.warn(
        JSON.stringify({
          event: 'localDb.ipc.ensure-ready.onReady.failed',
          userId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    },
    discardReadyOwner: async (userId) => {
      if (getCurrentUserId() === userId) closeDb();
      await opts.discardStaleOwner?.(userId);
    },
  });
  ipcMain.handle('local-db:ensure-ready', (_e, userId: unknown, recovery: unknown, guestAdoption: unknown) =>
    replyToEnsureReady(userId, {
      run: (id) => {
        if (recovery != null && (!isDataOwnerPushStamp(recovery) || recovery.dataOwnerId !== id)) {
          return Promise.resolve({ ready: false, error: { code: 'DB_INIT_FAILED', message: 'invalid database recovery request' } });
        }
        const decision = guestAdoption == null ? undefined : parseGuestAdoptionDecision(guestAdoption);
        if (decision === null) {
          return Promise.resolve({ ready: false, error: { code: 'DB_INIT_FAILED', message: 'invalid guest adoption decision' } });
        }
        return runEnsureReady(
          id,
          recovery ?? undefined,
          decision ? { guestAdoption: decision } : undefined,
        ) as Promise<EnsureReadyReply>;
      },
      record: recordDesktopDevLocalDbStartupResult as (result: EnsureReadyReply) => void,
      log,
    }));

  registerSessionIpc(getCurrentDbClientUserId, {
    completeInbox: id => completeSessionsOnDesktop([id], isTaskBusyForArchive),
    isBusyForArchive: isTaskBusyForArchive,
    isBusyForProjectArchive: isTaskBusyForArchive,
    readSessionStatuses: ids => listPluginSessionStatuses(ids, isDeviceLinkInvoke() ? 'device-link' : 'local'),
    resolveContextWindow: opts.resolveContextWindow,
    closeIdleSessionForMove: opts.closeIdleSessionForMove,
    applyContextWindowBudget: opts.applyContextWindowBudget,
    localPluginWorktrees: opts.localPluginWorktrees,
  });
  registerMessageIpc(opts.isSessionTurnPendingCompletion, opts.readHistoryLiveMessages, undefined, opts.reopenVideoSettlementForSession);
  registerRemoteHistoryIpc();
  registerHistoryQueryIpc();
  registerBotIpc((id, subject, initialTitle) => { void refineCreatedTaskTitle(id, subject, { initialTitle }); });
  registerBotSkillSettingsIpc();
  registerCompanionImport();
  registerBotRemoteResourceProvider(botRemoteManagement);
  registerSessionImportIpc();
  registerSessionShareIpc();
  registerOrcaWorkflowIpc();
  registerRecentWorkdirsIpc();
  registerProjectAliasesIpc();
  registerTaskTagsIpc();
  registerRightSidebarTabsIpc();
  registerSubagentRunsIpc({
    enqueueDurableWrite,
    ...(opts.isParentPiSessionLive ? { isParentPiSessionLive: opts.isParentPiSessionLive } : {}),
  });
  registerSearchIpc();
  registerDevSqliteVecIpc();
}
