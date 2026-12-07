import { projectForNewTask } from '../mcp-integrations/projectManagementCore.js';
import { modelGroupSessionStart } from '../model-groups/sessionStart.desktop.js';
import { app } from 'electron';
import { warnMissingHookNode } from './missing-hook-node.desktop.js';
import './pre-run-hook.desktop.js';
import type { BrowserWindow } from 'electron';
import { eq } from 'drizzle-orm';

import type { FeishuIM } from '@cindy/im';

import { dialogueWorkspaceRoots } from '../localDb/dialogueWorkspace';
import { sessions } from '../localDb/schema.js';
import { getDbClient } from '../localDb/client/current';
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
  acquirePendingAgentSwitchForDirectSend,
  recoverScheduledBoundModelGroup,
  prepareScheduledModelPreferencesUnderLock,
  resolveScheduledBillingFallback,
  recordDispatchedModel,
  broadcastSessionCreated,
  bootstrapScheduledSession,
  cancelSchedulerAutoResume,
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
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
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
import { wecomGroupNotificationService } from '../wecomGroupNotification';
import { withTeammateHomeGuard } from './teammateHomeGuard.js';
import { ownTeammateProjectPrimaryModel, ownTeammateProjectState } from './ownTeammateProject.js';
import { readEffectiveBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { resolveTeammateScheduleModel } from './teammateScheduleModel.js';
import { withQuietRunArchive } from './quietRunArchive.js';
import {
  archiveQuietScheduledTarget,
  deleteUnusedScheduledTask,
  readScheduledTargetArchivedAt,
  readScheduledTargetStatus,
} from './quietRunArchive.desktop.js';
import { createLogger } from '../logger';
import { isGithubPrTriggerUrl, schedulePrTriggers, type Schedule, type ScheduleRunner } from '@cindy/maker-scheduler';
import { pluginAutomationAccount } from '../device-link/pluginAutomationHost.desktop.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { getScheduleWebhookHost, startScheduleWebhooks, stopScheduleWebhooks } from './webhook/runtime.js';

import { createSchedulerHost, type SchedulerHostStartDeps } from './index.js';

export interface StartSchedulerDeps extends SchedulerHostStartDeps {
  getMainWindow: () => BrowserWindow | null;
  feishuIm: FeishuIM;
}

const quietRunLog = createLogger('scheduler-host');

function isSchedulePrWebhookHealthy(schedule: Schedule): boolean {
  const triggers = schedulePrTriggers(schedule).filter((rule) => isGithubPrTriggerUrl(rule.url));
  if (triggers.length === 0) return false;
  const webhookHost = getScheduleWebhookHost();
  if (!webhookHost) return false;
  return triggers.every((rule) => webhookHost.githubEventsHealthy(rule.url));
}

const desktop = createSchedulerHost<StartSchedulerDeps>({
  createStorage: getDb => new DrizzleScheduleStorage(getDb),
  createRunners(deps, storage) {
    const notifier = new DesktopNotifier({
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
      wecomGroupPublisher: wecomGroupNotificationService,
    });
    const promptRunner = new MakerScheduleRunner({
      projectForNewTask,
      // 设了模式的定时任务新建任务时按模式选来源(model-groups.md §6.3)，选路记账由任务层做。
      modelGroupStart: modelGroupSessionStart,
      recoverBoundModelGroup: (...args) => recoverScheduledBoundModelGroup(...args),
      maker: deps.maker,
      bootstrapSession: bootstrapScheduledSession,
      getDb: deps.getDb,
      notifier,
      logger: deps.logger,
      diagnosePreRunHookFailure: deps.diagnosePreRunHookFailure,
      resolvePluginSkillProjection: deps.resolvePluginSkillProjection,
      isPrWebhookHealthy: isSchedulePrWebhookHealthy,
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
      // 停用轴裁决:每次 fire 前判保存路由是否已被用户停用(见 runner deps 注释)。
      checkModelRoute: verdictForModelRoute,
      // Agent 在另一台电脑运行的任务按那台的目录裁决，本机停用轴不适用(读失败按本机任务处理)。
      isAgentOnOtherDevice: async (sessionId) => {
        const [row] = await getDbClient()
          .drizzle.select({ agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        return !!row?.agentDeviceId && !row.remoteHostId;
      },
      // 隐式改道后按落地拷贝 reconcile effort/Fast(见 runner deps 注释,R27)。
      resolveRouteCopyCapabilities,
      resolveDefaultModelRoute: resolveDefaultScheduleRoute,
      // 插件引擎(docs/plans/acp-plugin-bridge.md)：按本机或目标电脑此刻提供的引擎准入，规则与新建/切换任务相同。
      admitPluginEngine: async (route) => {
        const target = { providerId: route.providerId, model: route.model, effort: route.effort };
        const deviceId = route.agentDeviceId?.trim() || null;
        if (deviceId) {
          return admitPluginEngineSwitchTarget(target, await readRemotePluginEngines(deviceId));
        }
        return admitPluginEngineSwitchTarget(target, listPluginEngineViews(), readModelDisableOverrides());
      },
      // 心跳撞忙排队桥:实现挂在 maker-ipc/register.ts 的 coordinator 装配处
      // 先恢复快照再判忙闲；holder 未就绪时恢复返回 false，由 runner 顺延。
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
    const scriptRunner = new ScriptScheduleRunner({
      broker: new SchedulerScriptCapabilityBroker({
        projectForNewTask,
        resolveDefaultModelRoute: resolveDefaultScheduleRoute,
      }),
      logger: deps.logger,
      notifier,
      getDb: deps.getDb,
      diagnosePreRunHookFailure: deps.diagnosePreRunHookFailure,
      resolvePluginSkillProjection: deps.resolvePluginSkillProjection,
      isPrWebhookHealthy: isSchedulePrWebhookHealthy,
    });
    return { notifier, promptRunner, scriptRunner };
  },
  // A teammate's project automations run only on its main computer (handed away: skipped here).
  captureFireContext: captureScheduledOwnerGuard,
  automationAccount: pluginAutomationAccount,
  // Quiet rounds return an archived target to archived (archive-pauses-automations.md).
  wrapRunner: (runner): ScheduleRunner => withQuietRunArchive(
    withTeammateHomeGuard(runner, () => companionHomes.snapshot().demotedBotIds, ownTeammateProjectState),
    {
      targetStatus: readScheduledTargetStatus,
      targetArchivedAt: readScheduledTargetArchivedAt,
      isRunSilenced: (runId): boolean => getSchedulerIfInitialized()?.isRunSilenced(runId) ?? false,
      isRunQuietFailure: (runId): boolean => getSchedulerIfInitialized()?.isRunQuietFailure(runId) ?? false,
      archiveIfUntouched: archiveQuietScheduledTarget,
      deleteUnusedIfUntouched: deleteUnusedScheduledTask,
      warn: (message, meta) => quietRunLog.warn(message, meta),
    },
  ),
  getTeammateProjectState: ownTeammateProjectState,
  touchUserSendInDb: (...args) => touchUserSendInDb(...args),
  isPassive: () => !app.isPackaged && process.env.XDT_SCHEDULER_PASSIVE === '1',
  dialogueWorkspaceRoots: () => dialogueWorkspaceRoots(),
  beforeAutomaticTimers: (active, deps) => warnMissingHookNode(active, deps.getMainWindow(), companionHomes.snapshot().demotedBotIds),
  onStarted(scheduler, deps, passive) {
    startRewoundSchedulerPromptCleanup({ logger: deps.logger });
    if (!passive) void startScheduleWebhooks(scheduler, deps.logger).catch(error =>
      deps.logger.warn?.(`[scheduler-host] schedule webhooks failed to start (non-fatal): ${String(error)}`));
  },
  async beforeReset() {
    stopRewoundSchedulerPromptCleanup();
    await stopScheduleWebhooks();
  },
});

export const startScheduler = desktop.startScheduler;
export const resumeInterruptedScheduleRun = desktop.resumeInterruptedScheduleRun;
export const getSchedulerIfInitialized = desktop.getSchedulerIfInitialized;
export const getScheduler = desktop.getScheduler;
export const getScheduleStorage = desktop.getScheduleStorage;
export const getScheduleStorageIfInitialized = desktop.getScheduleStorageIfInitialized;
export const getProjectAutomationLoader = desktop.getProjectAutomationLoader;
export const resetScheduler = desktop.resetScheduler;
