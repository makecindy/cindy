import { projectForNewTask } from '../mcp-integrations/projectManagementCore.js';
import * as path from 'node:path';
import { ScriptStateStore } from './script-state-store.js';
import { DrizzleResidentLeaseStore } from './resident-lease-store.js';
import { ResidentSupervisor } from './resident-supervisor.js';
import { ResidentScriptExecutor } from './resident-script-runner.js';
import {
  commitDesktopBoundScheduleModelGroupDecision,
  findDesktopModelGroupLocationName,
  modelGroupSessionStart,
  resolveDesktopBoundScheduleModelGroup,
} from '../model-groups/sessionStart.desktop.js';
import { hasModelGroup } from '../model-groups/store.js';
import { app, net, Notification } from 'electron';
import { warnMissingHookNode } from './missing-hook-node.desktop.js';
import './pre-run-hook.desktop.js';
import './pre-run-hook-windows.desktop.js';
import { configurePreRunPosixLauncher } from './pre-run-hook.js';
import type { BrowserWindow } from 'electron';
import { eq } from 'drizzle-orm';

import type { FeishuIM } from '@cindy/im';

import { dialogueWorkspaceRoots } from '../localDb/dialogueWorkspace';
import { sessions } from '../localDb/schema.js';
import { getDbClient, getCurrentDbClientUserId } from '../localDb/client/current';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { getUserDataDir } from '../userDataPath.js';
import { startRewoundSchedulerPromptCleanup, stopRewoundSchedulerPromptCleanup } from './rewoundSchedulerPromptCleanup.js';
import { readRemotePluginEngines, readRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.desktop.js';
import {
  resolveDefaultScheduleRoute,
  resolveRouteCopyCapabilities,
  resolveScheduledModelSelectionLive,
  verdictForModelRoute,
} from '../maker-host/model-route-guard-live.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { getDesktopNotificationsEnabled } from '../notificationService.js';
import {
  applyPiImModelSelectionUnderLock,
  applyScheduledModelSelectionUnderLock,
  acquirePendingAgentSwitchForDirectSend,
  readSessionPermanentModelGroupSelection,
  recoverScheduledBoundModelGroup,
  prepareScheduledModelPreferencesUnderLock,
  resolveScheduledBillingFallback,
  recordDispatchedModel,
  broadcastSessionCreated,
  bootstrapScheduledSession,
  dispatchInterAgentMessage,
  cancelSchedulerAutoResume,
  checkHostOutboundConnectivity,
  enqueueSchedulerPrompt,
  ensureSchedulerQueueRestored,
  findSchedulerUsageLimitWait,
  getSessionLastUserActionAt,
  hasQueuedSchedulerPrompt,
  hasPendingSchedulerTargetInput,
  isSchedulerAutoResumePending,
  isSchedulerSharedReconnectPending,
  isSchedulerPromptTracked,
  releaseQueuedSchedulerPrompt,
  isSchedulerTargetSessionBusy,
  onSchedulerAutoResumeFailed,
  removeQueuedSchedulerPrompt,
} from '../maker-ipc/register.js';
import { DrizzleScheduleStorage } from './storage.desktop';
import { withoutScheduleReplyOrigin } from './replyOrigin';
import { scheduledReplyRequest, shouldSendScheduleOwnerNotification } from './replyOrigin.desktop';
import { runOutsideDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { runOutsideTaskActionContext } from '../maker-ipc/taskActionAuthorization.js';
import { listPluginEngineViewsForAdmission, pluginEngineSettingsOf } from '../maker-ipc/pluginEnginesIpc.js';
import { admitPluginEngineSwitchTarget } from '../maker-ipc/pluginEngineSessionAdmission.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { MakerScheduleRunner } from './runner.desktop';
import { captureScheduledOwnerGuard } from '../maker-ipc/scheduledSessionBootstrap.js';
import { readAutoReviewHistoryPage } from '../localDb/ipc/messages.js';
import { touchUserSendInDb } from '../localDb/ipc/sessions.js';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { ScriptScheduleRunner } from './script-runner.desktop';
import { SchedulerScriptCapabilityBroker } from './script-capability-broker.desktop';
import { DesktopNotifier } from './notifier.desktop';
import { sendFeishuSessionNotification } from '../im/feishu/notificationOrigin';
import { wecomNotificationPublisher } from '../wecomGroupNotification';
import { isTeammateProjectElsewhere, withTeammateHomeGuard } from './teammateHomeGuard.js';
import { ownTeammateProjectPrimaryModel, ownTeammateProjectState } from './ownTeammateProject.js';
import { readEffectiveBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { resolveTeammateScheduleModel } from './teammateScheduleModel.js';
import { withQuietRunArchive } from './quietRunArchive.js';
import {
  archiveQuietScheduledTarget,
  archiveQuietSilentTask,
  deleteUnusedScheduledTask,
  setInflightScheduledRunProbe,
} from './quietRunArchive.desktop.js';
import { createLogger } from '../logger';
import { isGithubPrTriggerUrl, schedulePrTriggers, type Schedule, type ScheduleRunner } from '@cindy/maker-scheduler';
import { pluginAutomationAccount } from '../device-link/pluginAutomationHost.desktop.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { getScheduleWebhookHost, startScheduleWebhooks, stopScheduleWebhooks } from './webhook/runtime.js';

import { createSchedulerHost, type SchedulerHostStartDeps } from './index.js';
import { QUIT_RESWEEP_BUDGET_MS } from './resident-supervisor.js';
import { createSleepSchedulerGate, didSystemSuspendSince } from '../sleepAware.js';
import { forwardOrcaFollowUpEvent } from './orcaFollowUpEvent.desktop.js';
import type { OnPreRunHookReport } from './pre-run-hook-report.js';

export interface StartSchedulerDeps extends SchedulerHostStartDeps {
  getMainWindow: () => BrowserWindow | null;
  feishuIm: FeishuIM;
}

const posixScopeLauncher = (() => {
  if (process.platform === 'win32') return undefined;
  const appRoot = app.isPackaged ? process.resourcesPath : app.getAppPath();
  if (typeof appRoot !== 'string' || appRoot.length === 0) return undefined;
  return app.isPackaged
    ? path.join(appRoot, 'posix-scope-launcher', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher')
    : path.join(appRoot, 'native', 'posix-scope-launcher', 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher');
})();
configurePreRunPosixLauncher(posixScopeLauncher);

const quietRunLog = createLogger('scheduler-host');
const sleepAwareLog = createLogger('sleep-aware');

function runDesktopSchedulerInBackground<T>(work: () => T): T {
  return withoutScheduleReplyOrigin(() =>
    runOutsideTaskActionContext(() =>
      runOutsideDeviceLinkInvokeContext(work)));
}

let residentSupervisor: ResidentSupervisor | null = null;
function isSchedulePrWebhookHealthy(schedule: Schedule): boolean {
  const triggers = schedulePrTriggers(schedule).filter((rule) => isGithubPrTriggerUrl(rule.url));
  if (triggers.length === 0) return false;
  const webhookHost = getScheduleWebhookHost();
  if (!webhookHost) return false;
  return triggers.every((rule) => webhookHost.githubEventsHealthy(rule.url));
}

const desktop = createSchedulerHost<StartSchedulerDeps>({
  modelGroupExists: groupId => hasModelGroup(groupId),
  createStorage: getDb => new DrizzleScheduleStorage(getDb),
  createRunners(deps, storage) {
    const onPreRunHookReport: OnPreRunHookReport = async (schedule, ctx, report) => {
      const targetSessionId = schedule.targetSessionId;
      if (!targetSessionId) return;
      const readBoundSession = async () => {
        const current = await storage.get(schedule.id);
        return current?.targetSessionId === targetSessionId &&
          current?.preRunHook?.command === schedule.preRunHook?.command
          ? targetSessionId : undefined;
      };
      const fireIsCurrent = () => {
        try {
          ctx.assertFireContext?.();
          return !ctx.signal.aborted && ctx.canDispatch?.() !== false;
        } catch {
          return false;
        }
      };
      await forwardOrcaFollowUpEvent(schedule.id, report, readBoundSession, fireIsCurrent, dispatchInterAgentMessage);
    };
    const notifier = new DesktopNotifier({
      shouldSendFeishuOwnerNotification: shouldSendScheduleOwnerNotification,
      hasUnrecoveredMatchingFailure: (run) => storage.hasUnrecoveredMatchingFailure(run),
      sendFeishuSessionNotification: async (sessionId, text) => {
        await sendFeishuSessionNotification(deps.feishuIm, sessionId, text);
      },
      getMainWindow: deps.getMainWindow,
      feishuIm: deps.feishuIm,
      logger: deps.logger,
      shouldNotifyDesktop: getDesktopNotificationsEnabled,
      isRunAlertShownElsewhere: (run) =>
        getAgentIslandService()?.ownsTaskAlert(run.status === 'failed' ? 'error' : 'done') === true,
      wecomGroupPublisher: { publishMarkdown: text => wecomNotificationPublisher.publishMarkdown(text) },
    });
    const promptRunner = new MakerScheduleRunner({
      replyRequest: scheduledReplyRequest,
      projectForNewTask,
      modelGroupStart: modelGroupSessionStart,
      resolveBoundModelGroup: (request) =>
        resolveDesktopBoundScheduleModelGroup(request, (sessionId, permanentTarget) =>
          readSessionPermanentModelGroupSelection(sessionId, permanentTarget)),
      commitBoundModelGroupDecision: (decisionId) => commitDesktopBoundScheduleModelGroupDecision(decisionId),
      remoteSourceName: findDesktopModelGroupLocationName,
      recoverBoundModelGroup: (...args) => recoverScheduledBoundModelGroup(...args),
      maker: deps.maker,
      bootstrapSession: bootstrapScheduledSession,
      getDb: deps.getDb,
      notifier,
      logger: deps.logger,
      diagnosePreRunHookFailure: deps.diagnosePreRunHookFailure,
      resolvePluginSkillProjection: deps.resolvePluginSkillProjection,
      isPrWebhookHealthy: isSchedulePrWebhookHealthy,
      onPreRunHookReport,
      beforeDispatchUserTurn: deps.beforeDispatchUserTurn,
      readAutoReviewHistory: async (sessionId) => {
        await drainPersistQueue();
        return readAutoReviewHistoryPage(sessionId);
      },
      onUndispatchedUserTurn: deps.onUndispatchedUserTurn,
      resolveInheritedModel: schedule => resolveTeammateScheduleModel(schedule, {
        follows: (dir, id): Promise<boolean> => desktop.getProjectAutomationLoader().followsTeammateModel(dir, id),
        isOwnProject: async dir => (await ownTeammateProjectState(dir)) !== null,
        primaryModel: dir => ownTeammateProjectPrimaryModel(dir, readEffectiveBotModelChain),
      }),
      resolveBillingFallback: resolveScheduledBillingFallback,
      findUsageLimitWait: findSchedulerUsageLimitWait,
      acquirePendingAgentSwitch: (sessionId, signal, selection, scheduledModelOverride, assertModelCurrent) =>
        acquirePendingAgentSwitchForDirectSend(
          sessionId, signal, selection, scheduledModelOverride, { scheduled: true, assertModelCurrent },
        ),
      applyQueuedModelSelection: (sessionId, selection, signal, assertModelCurrent) =>
        applyScheduledModelSelectionUnderLock(sessionId, selection, signal, assertModelCurrent),
      prepareModelPreferences: prepareScheduledModelPreferencesUnderLock,
      onModelDispatched: recordDispatchedModel,
      applyPiModelSelectionUnderLock: applyPiImModelSelectionUnderLock,
      resolveModelSelection: (selection, location) => {
        if (selection.agentKind === 'acp') {
          throw new Error('Plugin engines are not resolved through the built-in catalog');
        }
        const route = { ...selection, agentKind: selection.agentKind, agentDeviceId: selection.agentDeviceId === undefined ? location?.agentDeviceId : selection.agentDeviceId };
        return resolveScheduledModelSelectionLive(route, async (agentDeviceId) => [
          (await readRemoteProviderRoute({ ...route, agentDeviceId })).provider,
        ]);
      },
      onSessionCreated: broadcastSessionCreated,
      checkModelRoute: verdictForModelRoute,
      isAgentOnOtherDevice: async (sessionId) => {
        const [row] = await getDbClient()
          .drizzle.select({ agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        return !!row?.agentDeviceId && !row.remoteHostId;
      },
      resolveRouteCopyCapabilities,
      resolveDefaultModelRoute: resolveDefaultScheduleRoute,
      admitPluginEngine: async (route) => {
        const target = { providerId: route.providerId, model: route.model, effort: route.effort, carriedFastMode: route.carriedFastMode, permissionMode: route.permissionMode };
        const deviceId = route.agentDeviceId?.trim() || null;
        if (deviceId) {
          return admitPluginEngineSwitchTarget(target, await readRemotePluginEngines(deviceId, { forAdmission: true }));
        }
        return admitPluginEngineSwitchTarget(target, await listPluginEngineViewsForAdmission(target.providerId, target.model), readModelDisableOverrides(),
          pluginEngineSettingsOf);
      },
      schedulerQueue: {
        getLastUserActionAt: getSessionLastUserActionAt,
        ensureQueueRestored: ensureSchedulerQueueRestored,
        isSessionBusy: isSchedulerTargetSessionBusy,
        hasPendingInput: hasPendingSchedulerTargetInput,
        hasQueuedPrompt: hasQueuedSchedulerPrompt,
        enqueuePrompt: enqueueSchedulerPrompt,
        removeQueuedPrompt: removeQueuedSchedulerPrompt,
        isPromptTracked: isSchedulerPromptTracked,
        releasePrompt: releaseQueuedSchedulerPrompt,
        isAutoResumePending: isSchedulerAutoResumePending,
        isSharedReconnectPending: isSchedulerSharedReconnectPending,
        onAutoResumeFailed: onSchedulerAutoResumeFailed,
        cancelAutoResume: cancelSchedulerAutoResume,
      },
    });
    const ownerId = getCurrentDbClientUserId();
    if (!ownerId) throw new Error('Scheduler resident state requires an active database owner');
    const assertResidentOwner = captureScheduledOwnerGuard();
    const scriptStateDir = ownerScopedPath(getUserDataDir(), ownerId, 'automation-state');
    const leaseStore = new DrizzleResidentLeaseStore(deps.getDb);
    const showAutomationNotification = (title: string, body: string): void => {
      if (!Notification.isSupported() || !getDesktopNotificationsEnabled()) return;
      new Notification({ title, body }).show();
    };
    const broker = new SchedulerScriptCapabilityBroker({
      residentLeaseStore: leaseStore,
      notifyUser: ({ schedule, title, body }) => showAutomationNotification(`${schedule.name} · ${title}`, body),
      projectForNewTask,
      resolveDefaultModelRoute: resolveDefaultScheduleRoute,
      scriptStateStoreFactory: () => new ScriptStateStore(scriptStateDir),
    });
    const supervisor = new ResidentSupervisor({
      async admitGeneration(schedule, signal) {
        const assertOwner = () => {
          signal.throwIfAborted();
          assertResidentOwner();
          if (getCurrentDbClientUserId() !== ownerId) throw new Error('Scheduled session owner changed');
        };
        assertOwner();
        const skip = (resultText: string) => ({ sessionId: '', skipped: true, resultText });
        if (isTeammateProjectElsewhere(schedule.workingDir, companionHomes.snapshot().demotedBotIds)) {
          return skip('Skipped: this buddy runs on another computer now');
        }
        const state = await ownTeammateProjectState(schedule.workingDir);
        assertOwner();
        if (state === 'stopped' || state === 'deleted') return skip('Skipped: this buddy is not active');
        if (schedule.primaryHostKey) {
          if ((schedule.modelAgentDeviceId ?? schedule.agentDeviceId) || (schedule.targetSessionId && !schedule.persistentSession)) {
            return skip('This automation needs its selected execution computer.');
          }
          const choice = await pluginAutomationAccount(schedule.primaryHostKey).read(signal);
          assertOwner();
          if (!choice.selected || !choice.isPrimary) return skip('This automation needs its selected execution computer.');
        }
        const blocked = await scriptRunner.admitResidentExecutor(schedule, { signal });
        assertOwner();
        return blocked;
      },
      createExecutor: options => new ResidentScriptExecutor({ ...options, posixScopeLauncher, windowsProcessJobAddon: app.isPackaged
        ? path.join(process.resourcesPath, 'windows-process-job', 'cindy-windows-process-job.node')
        : path.join(app.getAppPath(), 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node') }),
      leaseStore,
      isPassive: () => !app.isPackaged && process.env.XDT_SCHEDULER_PASSIVE === '1',
      logger: deps.logger,
      callCapability: ({ schedule, generation, runId, method, params }) => broker.call(
        { method, params },
        new Set(schedule.scriptConfig?.capabilities ?? []),
        { schedule, runId, generation },
      ),
      finalizeCapabilityCalls: runId => broker.finalizeActiveCalls(runId),
      expireSchedule: (schedule) => {
        const scheduler = getSchedulerIfInitialized();
        return scheduler ? scheduler.update(schedule.id, { expireAt: Date.now() }).then(() => undefined) : undefined;
      },
      notify: ({ schedule, reason }) => showAutomationNotification(schedule.name, reason),
    });
    residentSupervisor = supervisor;
    const scriptRunner = new ScriptScheduleRunner({
      posixScopeLauncher,
      windowsProcessJobAddon: app.isPackaged
        ? path.join(process.resourcesPath, 'windows-process-job', 'cindy-windows-process-job.node')
        : path.join(app.getAppPath(), 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node'),
      residentSupervisor: supervisor,
      broker,
      logger: deps.logger,
      notifier,
      getDb: deps.getDb,
      diagnosePreRunHookFailure: deps.diagnosePreRunHookFailure,
      resolvePluginSkillProjection: deps.resolvePluginSkillProjection,
      isPrWebhookHealthy: isSchedulePrWebhookHealthy,
      onPreRunHookReport,
    });
    return { notifier, promptRunner, scriptRunner };
  },
  captureFireContext: captureScheduledOwnerGuard,
  runInBackground: (work) => runDesktopSchedulerInBackground(work),
  automationAccount: pluginAutomationAccount,
  wrapRunner: (runner): ScheduleRunner => withQuietRunArchive(
    withTeammateHomeGuard(runner, () => companionHomes.snapshot().demotedBotIds, ownTeammateProjectState),
    {
      isRunSilenced: (runId): boolean => getSchedulerIfInitialized()?.isRunSilenced(runId) ?? false,
      isRunQuietFailure: (runId): boolean => getSchedulerIfInitialized()?.isRunQuietFailure(runId) ?? false,
      archiveIfUntouched: (...args) => archiveQuietScheduledTarget(...args),
      archivePerRoundIfUntouched: (...args) => archiveQuietSilentTask(...args),
      deleteUnusedIfUntouched: (...args) => deleteUnusedScheduledTask(...args),
      warn: (message, meta) => quietRunLog.warn(message, meta),
    },
  ),
  getTeammateProjectState: ownTeammateProjectState,
  touchUserSendInDb: (...args) => touchUserSendInDb(...args),
  canTick: createSleepSchedulerGate({
    probeConnectivity: () => checkHostOutboundConnectivity(),
    isSystemReportedOffline: () => !net.isOnline(),
    log: (message, fields) => sleepAwareLog.info(message, fields),
  }),
  didSystemSuspendSince: (sinceMs) => didSystemSuspendSince(sinceMs),
  isPassive: () => !app.isPackaged && process.env.XDT_SCHEDULER_PASSIVE === '1',
  ensureResidentExecutor: input => residentSupervisor!.ensure(input),
  releaseResidentExecutor: input => residentSupervisor!.release(input),
  refreshResidentSchedule: schedule => residentSupervisor?.refreshSchedule(schedule),
  dialogueWorkspaceRoots: () => dialogueWorkspaceRoots(),
  beforeAutomaticTimers: (active, deps) => warnMissingHookNode(active, deps.getMainWindow(), companionHomes.snapshot().demotedBotIds),
  onStarted(scheduler, deps, passive) {
    startRewoundSchedulerPromptCleanup({ logger: deps.logger });
    if (!passive) {
      void residentSupervisor?.sweepOrphans().catch(error => deps.logger.warn?.('[scheduler-host] resident orphan sweep failed (non-fatal)', { error: String(error) }));
    }
    if (!passive) void runDesktopSchedulerInBackground(() => startScheduleWebhooks(scheduler, deps.logger)).catch(error =>
      deps.logger.warn?.(`[scheduler-host] schedule webhooks failed to start (non-fatal): ${String(error)}`));
  },
  async beforeReset() {
    await residentSupervisor?.shutdown(QUIT_RESWEEP_BUDGET_MS);
    stopRewoundSchedulerPromptCleanup();
    await stopScheduleWebhooks();
  },
});

export const startScheduler = desktop.startScheduler;
export const resumeInterruptedScheduleRun = desktop.resumeInterruptedScheduleRun;
export const getSchedulerIfInitialized = desktop.getSchedulerIfInitialized;
export const canPrecheckBusyPrWatch = desktop.canPrecheckBusyPrWatch;
export const getScheduler = desktop.getScheduler;
export const getScheduleStorage = desktop.getScheduleStorage;
export const getScheduleStorageIfInitialized = desktop.getScheduleStorageIfInitialized;
export const getProjectAutomationLoader = desktop.getProjectAutomationLoader;
export const resetScheduler = desktop.resetScheduler;

export async function shutdownResidentExecutors(budgetMs = QUIT_RESWEEP_BUDGET_MS): Promise<void> {
  await residentSupervisor?.shutdown(budgetMs);
}

export function noteResidentScriptTerminated(pid: number): void {
  residentSupervisor?.noteExternalTermination(pid);
}
setInflightScheduledRunProbe(
  (sessionId, excludeRunId) => getSchedulerIfInitialized()?.hasInflightRunForSession(sessionId, excludeRunId) ?? false,
);
