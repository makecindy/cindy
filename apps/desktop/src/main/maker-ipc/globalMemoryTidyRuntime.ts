import { createGlobalMemoryTidyRuntime } from './globalMemoryTidyRuntimeCore.js';
import { listLocalTeammatesForTidy } from './memoryTidyQueriesCore.js';
import path from 'node:path';

import { app, BrowserWindow } from 'electron';
import { and, eq, inArray, isNull, like, or } from 'drizzle-orm';

import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../appSessionState.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { getDbClient } from '../localDb/client/current.js';
import { scheduleToCamel } from '../localDb/mapper.js';
import { readBotSettingsProfile } from '../localDb/ipc/bots.js';
import { removeRecentWorkdir } from '../localDb/ipc/recentWorkdirsCore.js';
import { setSessionHidden } from '../localDb/ipc/sessionHidden.js';
import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import { botProfiles, botSessionLinks, messages, scheduleRuns, schedules, sessions } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { getClaudeSessionBackgroundActivity } from '../maker-host/claude-session-background-activity.js';
import { getMakerIfReady } from '../maker-host/index.js';
import { getSelectedNewMakerRoute } from '../maker-host/newMakerDefaultsCache.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { readSubscriptionPoolModelQuotaAvailability } from '../subscription-accounts/runtime.js';
import { isTaskArchiveRuntimeSessionBusy } from '../task-management/service.js';
import { inspectAppDefaultModel } from './appDefaultModelControl.js';
import {
  LEGACY_REVIEW_CONFIG_ID,
  retireLegacyTeammateMemoryReviews,
  sameDir,
  type LegacyReviewRetirementSummary,
} from './botMemoryTidyMigration.js';
import { teammateWorkspaceDir } from './botProjectMemory.js';
import { createCindyMemoryTidy, type CindyMemoryTidy } from './cindyMemoryTidyCore.js';
import { createLocalMemoryTextRequest } from './cindyMemoryTidyTextCore.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import {
  resolveLocalTidyRoutes,
  type GlobalMemoryTidyCoordinator,
  type LocalTidyRoute,
} from './globalMemoryTidy.js';

const log = createLogger('maker-ipc:global-memory-tidy');

const PROTECTED_BOT_LINK_ROLES = new Set(['canonical', 'thread', 'group', 'channel']);
const AUTOMATED_ORIGINS = new Set(['scheduler', 'heartbeat', 'delegation', 'agent']);
function broadcastRecentWorkdirsChanged(workingDir: string): void {
  const owner = getActiveDataOwnerPushStamp();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(win)) continue;
    try {
      win.webContents.send('local-db:recent-workdirs:changed', { path: workingDir }, owner);
    } catch (error) {
      log.warn('failed to broadcast recent-workdirs change', { error: String(error) });
    }
  }
}

function readMessageOriginKind(agentMeta: string | null): string | null {
  if (!agentMeta) return null;
  try {
    const parsed = JSON.parse(agentMeta) as { origin?: { kind?: unknown } };
    return typeof parsed?.origin?.kind === 'string' ? parsed.origin.kind : null;
  } catch {
    return null;
  }
}

export async function runLegacyTeammateMemoryReviewCleanup(
  ownerRoot: string,
  assertCurrent: () => void,
): Promise<LegacyReviewRetirementSummary> {
  const { getProjectAutomationLoader, getSchedulerIfInitialized } = await import('../scheduler-host/index.desktop.js');
  const loader = getProjectAutomationLoader();

  return retireLegacyTeammateMemoryReviews({
    ownerRoot,
    assertCurrent,
    log,
    async listLocalTeammateWorkspaces(): Promise<string[]> {
      const rows = await getDbClient().drizzle
        .select({ id: botProfiles.id })
        .from(botProfiles)
        .where(inArray(botProfiles.status, ['active', 'paused']));
      const demoted = new Set(companionHomes.snapshot().demotedBotIds);
      return rows
        .filter((row) => !demoted.has(row.id))
        .map((row) => teammateWorkspaceDir(ownerRoot, row.id));
    },
    loadProjectSchedules: (workingDir) => loader.loadProjectSchedules(workingDir),
    removeProjectSchedule: async (workingDir, configId) => {
      await loader.removeSchedule(workingDir, configId);
    },
    async listLegacyReviewSchedules() {
      const rows = await getDbClient().drizzle
        .select()
        .from(schedules)
        .where(eq(schedules.projectConfigId, LEGACY_REVIEW_CONFIG_ID));
      return rows.map((row) => {
        const saved = scheduleToCamel(row);
        return {
          id: row.id,
          workingDir: row.workingDir,
          targetSessionId: row.targetSessionId,
          projectConfigId: row.projectConfigId,
          savedDefinition: {
            name: saved.name,
            prompt: saved.prompt,
            cronExpr: saved.cronExpr,
            timezone: saved.timezone,
            recurring: saved.recurring,
            manual: saved.manual,
            intervalMs: saved.intervalMs,
            expireAt: saved.expireAt,
            useWorktree: saved.useWorktree,
            persistentSession: saved.persistentSession,
            silentWhenIdle: saved.silentWhenIdle,
            notify: saved.notify,
            agentKind: saved.agentKind,
            modelAgentKind: saved.modelAgentKind,
            modelAgentDeviceId: saved.modelAgentDeviceId,
            model: saved.model,
            providerId: saved.providerId,
            agentDeviceId: saved.agentDeviceId,
            effort: saved.effort,
            fastMode: saved.fastMode,
            modelGroup: saved.modelGroup,
            preRunHook: saved.preRunHook,
          },
        };
      });
    },
    async listRunSessionIds(scheduleId: string): Promise<string[]> {
      const rows = await getDbClient().drizzle
        .select({ sessionId: scheduleRuns.sessionId })
        .from(scheduleRuns)
        .where(eq(scheduleRuns.scheduleId, scheduleId));
      return rows.flatMap((row) => (row.sessionId ? [row.sessionId] : []));
    },
    async deleteSchedule(scheduleId: string): Promise<void> {
      const scheduler = getSchedulerIfInitialized();
      if (scheduler) {
        try {
          await scheduler.delete(scheduleId);
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          const message = error instanceof Error ? error.message : String(error);
          if (code === 'NOT_FOUND' || /not found/i.test(message)) return;
          throw error;
        }
        return;
      }
      await getDbClient().drizzle.delete(schedules).where(eq(schedules.id, scheduleId)).run();
    },
    async isSafeAutoReviewSession(sessionId: string): Promise<boolean> {
      const db = getDbClient().drizzle;
      const [sessionRow] = await db
        .select({ id: sessions.id, status: sessions.status })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (!sessionRow || sessionRow.status !== 'active') return false;

      const links = await db
        .select({ role: botSessionLinks.role })
        .from(botSessionLinks)
        .where(eq(botSessionLinks.sessionId, sessionId));
      if (links.some((link) => PROTECTED_BOT_LINK_ROLES.has(link.role))) return false;

      const userMsgs = await db
        .select({ agentMeta: messages.agentMeta })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user')));
      for (const msg of userMsgs) {
        const originKind = readMessageOriginKind(msg.agentMeta);
        if (!originKind || !AUTOMATED_ORIGINS.has(originKind)) return false;
      }
      return true;
    },
    async archiveSession(sessionId: string): Promise<boolean> {
      return archiveSessionInDb(sessionId);
    },
    async hasActiveProjectTasks(workingDir: string): Promise<boolean> {
      const activeRows = await getDbClient().drizzle
        .select({ workingDir: sessions.workingDir, projectDir: sessions.projectDir })
        .from(sessions)
        .where(
          and(
            eq(sessions.status, 'active'),
            or(eq(sessions.workingDir, workingDir), eq(sessions.projectDir, workingDir)),
          ),
        );
      if (activeRows.some((row) => sameDir(row.workingDir, workingDir) || sameDir(row.projectDir, workingDir))) {
        return true;
      }
      if (process.platform === 'win32') {
        const allActive = await getDbClient().drizzle
          .select({ workingDir: sessions.workingDir, projectDir: sessions.projectDir })
          .from(sessions)
          .where(eq(sessions.status, 'active'));
        return allActive.some((row) => sameDir(row.workingDir, workingDir) || sameDir(row.projectDir, workingDir));
      }
      return false;
    },
    async removeRecentWorkdir(workingDir: string): Promise<boolean> {
      const res = await removeRecentWorkdir(workingDir);
      return res.deleted;
    },
    notifyRecentWorkdirsChanged: broadcastRecentWorkdirsChanged,
  });
}

async function resolveTidyRoutes(scope: string): Promise<LocalTidyRoute[]> {
  const assertScope = () => { if (activeOwnerScopeKey() !== scope) throw new Error('OWNER_CHANGED'); };
  const inspected = await inspectAppDefaultModel().catch(() => null);
  assertScope();
  return resolveLocalTidyRoutes(
    inspected,
    getSelectedNewMakerRoute(scope),
    (providerId, model) => readSubscriptionPoolModelQuotaAvailability(providerId, model),
    assertScope,
  );
}

async function hideTidySessionInDb(sessionId: string): Promise<void> {
  await setSessionHidden({ sessionId, hidden: true });
}

async function hideLegacyTidySessions(): Promise<void> {
  const rows = await getDbClient().drizzle
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(like(sessions.id, 'global-memory-tidy-%'), isNull(sessions.hiddenAt)));
  for (const row of rows) {
    await hideTidySessionInDb(row.id).catch((error) => {
      log.warn('failed to hide legacy global tidy session', { sessionId: row.id, error: String(error) });
    });
  }
}

async function archiveSessionInDb(sessionId: string): Promise<boolean> {
  const now = Date.now();
  const result = (await getDbClient().drizzle
    .update(sessions)
    .set({ status: 'archived', updatedAt: now })
    .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'active')))
    .run()) as { changes?: number } | undefined;
  if ((result?.changes ?? 0) > 0) {
    broadcastSessionPatched(sessionId, { status: 'archived', updatedAt: new Date(now).toISOString() });
    return true;
  }
  return false;
}

let activeCoordinator: {
  scope: string;
  coordinator: GlobalMemoryTidyCoordinator;
  cindyMemory: CindyMemoryTidy;
} | null = null;

export const getGlobalMemoryTidyCoordinator = (): GlobalMemoryTidyCoordinator => activeTidy().coordinator;
export const getCindyMemoryTidy = (): CindyMemoryTidy => activeTidy().cindyMemory;

function activeTidy(): NonNullable<typeof activeCoordinator> {
  const scope = activeOwnerScopeKey();
  if (activeCoordinator && activeCoordinator.scope === scope) {
    return activeCoordinator;
  }
  activeCoordinator?.coordinator.stop();
  const assertCurrent = (expectedOwnerRoot: string) => {
    if (activeOwnerScopeKey() !== scope || ownerScopedUserDataPath() !== expectedOwnerRoot) {
      throw new Error('OWNER_CHANGED');
    }
  };
  const cindyMemory = createCindyMemoryTidy({
    readOwnerRoot: () => ownerScopedUserDataPath(),
    assertCurrent,
    getManager: () => getMakerIfReady()?.makerMemory ?? null,
    requestText: createLocalMemoryTextRequest({
      getMaker: getMakerIfReady,
      resolveRoutes: () => resolveTidyRoutes(scope),
      requestUtilityText,
    }),
    log,
  });
  const coordinator = createGlobalMemoryTidyRuntime({
    readOwnerRoot: () => ownerScopedUserDataPath(),
    assertCurrent,
    listLocalTeammates: () => listLocalTeammatesForTidy(ownerScopedUserDataPath(), {
      demotedBotIds: () => companionHomes.snapshot().demotedBotIds, readProfile: readBotSettingsProfile,
    }),
    tidyCindyMemory: (cadence) => cindyMemory.run({ cadence }),
    getRunningSessionChecker() {
      const maker = getMakerIfReady();
      if (!maker || typeof maker.getSession !== 'function') return null;
      return (sessionId: string) => {
        const session = maker.getSession(sessionId);
        return session?.isTurnRunning() === true
          || (session?.listBackgroundTasks().length ?? 0) > 0
          || getClaudeSessionBackgroundActivity(sessionId)
          || isTaskArchiveRuntimeSessionBusy(sessionId) !== false;
      };
    },
    turn: {
      getMaker: getMakerIfReady, resolveRoutes: () => resolveTidyRoutes(scope), hide: hideTidySessionInDb, archive: archiveSessionInDb,
      warn: (message, fields) => log.warn(message, fields),
    },
    globalSkillsDir: path.join(app.getPath('home'), '.agents', 'skills'),
    log,
  });
  activeCoordinator = { scope, coordinator, cindyMemory };
  return activeCoordinator;
}

export function startGlobalMemoryTidy(): void {
  void hideLegacyTidySessions().catch((error) => {
    log.warn('failed to clean up legacy global tidy sessions', { error: String(error) });
  });
  getGlobalMemoryTidyCoordinator().start();
}

export function stopGlobalMemoryTidy(): void {
  activeCoordinator?.coordinator.stop();
  activeCoordinator = null;
}
