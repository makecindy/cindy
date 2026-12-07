import { projectForNewTask } from '../mcp-integrations/projectManagementCore.js';
import * as path from 'node:path';
import { ResidentStateStore } from './resident-state-store.js';
import { DrizzleResidentLeaseStore } from './resident-lease-store.js';
import { ResidentSupervisor } from './resident-supervisor.js';
import { setResidentSupervisorForIpc } from './resident-control.js';
import { t } from '../i18n.desktop.js';
import { modelGroupSessionStart } from '../model-groups/sessionStart.desktop.js';
import { app, Notification } from 'electron';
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
import type { ScheduleRunner } from '@cindy/maker-scheduler';
import { pluginAutomationAccount } from '../device-link/pluginAutomationHost.desktop.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { startScheduleWebhooks, stopScheduleWebhooks } from './webhook/runtime.js';

import { createSchedulerHost, type SchedulerHostStartDeps } from './index.js';
import { QUIT_RESWEEP_BUDGET_MS } from '../quit-budget.js';

export interface StartSchedulerDeps extends SchedulerHostStartDeps {
  getMainWindow: () => BrowserWindow | null;
  feishuIm: FeishuIM;
}

const quietRunLog = createLogger('scheduler-host');

let residentSupervisor: ResidentSupervisor | null = null;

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
      residentStateStoreFactory: () => new ResidentStateStore(path.join(app.getPath('userData'), 'automation-state')),
    });
    const supervisor = new ResidentSupervisor({
      leaseStore,
      // 被动实例只服务本进程手动 Run now，清扫会把正式实例的健康租约当孤儿。
      isPassive: () => !app.isPackaged && process.env.XDT_SCHEDULER_PASSIVE === '1',
      logger: deps.logger,
      callCapability: ({ schedule, generation, runId, method, params }) => broker.call(
        { method, params },
        new Set(schedule.scriptConfig?.capabilities ?? []),
        { schedule, runId, generation },
      ),
      finalizeCapabilityCalls: runId => broker.finalizeActiveCalls(runId),
      expireSchedule: (schedule) => {
        // 复用既有「到期」出口：写过去时刻的截止时间，引擎下一轮 tick 正常过期。
        const scheduler = getSchedulerIfInitialized();
        return scheduler ? scheduler.update(schedule.id, { expireAt: Date.now() }).then(() => undefined) : undefined;
      },
      notify: ({ schedule, reason }) => showAutomationNotification(
        `${schedule.name} · ${t('scheduler.resident.notificationTitle')}`,
        reason ? `${t('scheduler.resident.notificationBody')}\n${reason}` : t('scheduler.resident.notificationBody'),
      ),
    });
    residentSupervisor = supervisor;
    setResidentSupervisorForIpc(supervisor);
    const scriptRunner = new ScriptScheduleRunner({
      residentSupervisor: supervisor,
      broker,
      logger: deps.logger,
      notifier,
      getDb: deps.getDb,
      diagnosePreRunHookFailure: deps.diagnosePreRunHookFailure,
      resolvePluginSkillProjection: deps.resolvePluginSkillProjection,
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
  ensureResidentExecutor: input => residentSupervisor!.ensure(input),
  releaseResidentExecutor: input => residentSupervisor!.release(input),
  dialogueWorkspaceRoots: () => dialogueWorkspaceRoots(),
  beforeAutomaticTimers: (active, deps) => warnMissingHookNode(active, deps.getMainWindow(), companionHomes.snapshot().demotedBotIds),
  onStarted(scheduler, deps, passive) {
    startRewoundSchedulerPromptCleanup({ logger: deps.logger });
    // 被动实例不持有任何执行体，清扫只会误杀正式实例正在续写租约的健康执行体。
    if (!passive) {
      void residentSupervisor?.sweepOrphans().catch(error => deps.logger.warn?.('[scheduler-host] resident orphan sweep failed (non-fatal)', { error: String(error) }));
    }
    if (!passive) void startScheduleWebhooks(scheduler, deps.logger).catch(error =>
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
export const getScheduler = desktop.getScheduler;
export const getScheduleStorage = desktop.getScheduleStorage;
export const getScheduleStorageIfInitialized = desktop.getScheduleStorageIfInitialized;
export const getProjectAutomationLoader = desktop.getProjectAutomationLoader;
export const resetScheduler = desktop.resetScheduler;

/** 退出流程调用：停止接收新事件并在既有退出预算内收尾所有执行体。 */
export async function shutdownResidentExecutors(budgetMs = QUIT_RESWEEP_BUDGET_MS): Promise<void> {
  await residentSupervisor?.shutdown(budgetMs);
}
