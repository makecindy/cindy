import type { ProviderView } from '@cindy/model-providers';
import type { SchedulerMcpDeps } from '@cindy/mcps';
import type { Schedule, SchedulerEvent } from '@cindy/maker-scheduler';
import { createSchedulerHost, type SchedulerHostStartDeps } from '../../../desktop/src/main/scheduler-host/index.js';
import { MakerScheduleRunner, type SchedulerRunnerRuntime } from '../../../desktop/src/main/scheduler-host/runner.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import { projectForNewTask } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { createScheduleOperations, rewrapSchedulerError, subscribeSchedulerEvents } from '../../../desktop/src/main/maker-ipc/scheduleOperations.js';
import { resolveScheduledModelSelection } from '../../../desktop/src/main/maker-ipc/scheduledModelSelection.js';
import { captureScheduledOwnerGuard } from '../../../desktop/src/main/maker-ipc/scheduledSessionBootstrap.js';
import { shouldApplyExclusiveProviderRerouteLive, verdictForModelRouteWithProviders } from '../../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import { getNewTaskDraftSelection } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { readScheduleRouteCopyCapabilities, resolveDefaultScheduleRouteFromProviders } from '../../../desktop/src/main/maker-host/schedulerModelRoute.js';
import { createImText } from '../../../desktop/src/main/im/shared/imTextCore.js';
import { createTurnRetryNotices } from '../../../desktop/src/main/im/shared/turnRetryNoticeCore.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { dialogueWorkspaceRoots } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { getSessionFsSnapshot } from '../../../desktop/src/main/localDb/sessionFsSnapshot.js';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { holdError, type ProfileHold } from './profile-hold.js';

type TaskPorts = Pick<SchedulerRunnerRuntime,
  'createMessage' | 'rewindPersistedUserMessageAfterClear' | 'touchUserSendInDb' | 'wireSessionToIpc'
  | 'isSessionInTurn' | 'noteSilentStopUserSend' | 'onSilentStopSettled' | 'agentHandoffPending'>;

export interface HostSchedulerPorts extends TaskPorts {
  profileHold(): ProfileHold | null;
  listProviders(): Promise<ProviderView[]>;
  bootstrapSession: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['bootstrapSession']>;
  onSessionCreated(sessionId: string): void;
  broadcastSessionPatched: ConstructorParameters<typeof DrizzleScheduleStorage>[1];
  publish(event: SchedulerEvent): void;
  logger: SchedulerHostStartDeps['logger'];
}

const unsupported = (feature: string): never =>
  throwIpcError('UNSUPPORTED_CAPABILITY', `This Host does not yet support ${feature} in scheduled tasks.`);

function assertBasicSchedule(schedule: Schedule): void {
  if (schedule.executionMode === 'script' || schedule.scriptConfig) unsupported('script execution');
  if (schedule.targetSessionId || schedule.persistentSession) unsupported('existing task targets');
  if (schedule.agentDeviceId || schedule.modelAgentDeviceId) unsupported('Agents on other devices');
  if (schedule.agentKind === 'acp' || schedule.modelAgentKind === 'acp') unsupported('plugin engines');
  if (schedule.modelGroup) unsupported('model groups');
  if (schedule.useWorktree) unsupported('worktree creation');
  if (schedule.preRunHook || schedule.preRunPlugin || schedule.primaryHostKey) unsupported('pre-run hooks or plugin-owned tasks');
  if (schedule.prTrigger || schedule.webhookTrigger || schedule.source === 'project' || schedule.source === 'bot')
    unsupported('event triggers or project and teammate automations');
  if (schedule.notify?.feishu || schedule.notify?.wecomGroup) unsupported('IM notifications');
}

/** The Node composition of the same scheduler, SQLite storage, runner and invoke handlers as Desktop. */
export function createHostScheduler(ports: HostSchedulerPorts) {
  let stopping = true;
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const { terminalErrorText } = createTurnRetryNotices(createImText(i18n.t, i18n.tCount));
  const assertActive = () => {
    if (stopping) throwIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready');
    const held = ports.profileHold();
    if (held) throw holdError(held);
  };
  const host = createSchedulerHost({
    createStorage(db) {
      const assertOwner = captureScheduledOwnerGuard();
      return new DrizzleScheduleStorage(db, (...args) => {
        try { assertOwner(); } catch { return; }
        ports.broadcastSessionPatched(...args);
      });
    },
    createRunners(deps) {
      const assertOwner = captureScheduledOwnerGuard();
      // Run history and Device Link events are emitted by the engine. System and IM
      // notification delivery is wired separately from the scheduler runtime.
      const notifier = { async notify() {} };
      return {
        notifier,
        promptRunner: new MakerScheduleRunner({
          ...deps,
          notifier,
          projectForNewTask,
          bootstrapSession: ports.bootstrapSession,
          async beforeDispatchUserTurn(id, signal) {
            assertOwner();
            assertActive();
            await deps.beforeDispatchUserTurn?.(id, signal);
          },
          resolveModelSelection: async selection => {
            const { agentKind } = selection;
            if (agentKind === 'acp') return unsupported('plugin engines');
            return resolveScheduledModelSelection({ ...selection, agentKind }, await ports.listProviders());
          },
          checkModelRoute: (...args) => verdictForModelRouteWithProviders(ports.listProviders, ...args),
          async resolveDefaultModelRoute(agent, provider, model) {
            const scope = activeOwnerScopeKey();
            return resolveDefaultScheduleRouteFromProviders(await ports.listProviders(),
              () => getNewTaskDraftSelection(scope, agent), agent, provider, model);
          },
          async resolveRouteCopyCapabilities(agent, provider, model) {
            const views = await ports.listProviders().catch(() => null);
            return views && readScheduleRouteCopyCapabilities(views, agent, provider, model);
          },
          onSessionCreated: ports.onSessionCreated,
        }, {
          terminalErrorText,
          billingWaitMessage: () => i18n.t('scheduler.billingWait'),
          shouldApplyExclusiveProviderRerouteLive,
          createMessage: (...args) => {
            assertOwner();
            assertActive();
            return ports.createMessage(...args);
          },
          rewindPersistedUserMessageAfterClear: (...args) => {
            assertOwner();
            return ports.rewindPersistedUserMessageAfterClear(...args);
          },
          touchUserSendInDb: (...args) => {
            assertOwner();
            return ports.touchUserSendInDb(...args);
          },
          getSessionRowSnapshot,
          getSessionFsSnapshot,
          wireSessionToIpc: ports.wireSessionToIpc,
          isSessionInTurn: ports.isSessionInTurn,
          noteSilentStopUserSend: ports.noteSilentStopUserSend,
          onSilentStopSettled: ports.onSilentStopSettled,
          agentHandoffPending: ports.agentHandoffPending,
          // Excluded by assertBasicSchedule before the shared runner sees the schedule.
          resolveWorkingDir: async () => unsupported('worktree creation'),
          releaseWorktree: async () => unsupported('worktree creation'),
          isManagedScheduledTarget: () => false,
          restoreScheduledTarget: async () => unsupported('existing task targets'),
        }),
        scriptRunner: { attachScheduler() {}, fire: async () => unsupported('script execution') },
      };
    },
    isPassive: () => false,
    canTick: () => !stopping && !ports.profileHold(),
    assertScheduleAvailable(schedule) {
      assertActive();
      assertBasicSchedule(schedule);
    },
    captureFireContext() {
      const assertOwner = captureScheduledOwnerGuard();
      return () => { assertOwner(); assertActive(); };
    },
    dialogueWorkspaceRoots: () => dialogueWorkspaceRoots(),
    projectAutomations: false,
    touchUserSendInDb: ports.touchUserSendInDb,
    onStarted(scheduler) {
      const assertOwner = captureScheduledOwnerGuard();
      subscribeSchedulerEvents(scheduler, event => {
        try { assertOwner(); } catch { return; }
        if (!stopping) ports.publish(event);
      });
      ports.publish({ type: 'ready' });
    },
    async beforeReset() {},
  });

  function getScheduler() {
    const scheduler = host.getScheduler();
    assertActive();
    return scheduler;
  }

  const operations = createScheduleOperations({
    async withScheduler(operation) {
      const assertOwner = captureScheduledOwnerGuard();
      try {
        const result = await operation({
          scheduler: getScheduler(),
          storage: host.getScheduleStorage(),
          broadcast: event => {
            assertOwner();
            if (!stopping) ports.publish(event);
          },
        });
        assertOwner();
        return result;
      } catch (error) {
        rewrapSchedulerError(error);
      }
    },
    isRemoteInvoke: () => true,
    captureRequestGuard: captureScheduledOwnerGuard,
    hookPathDeps: {
      resolveSessionWorkDir: async () => undefined,
      stabilizeCommand: async () => unsupported('pre-run hooks'),
    },
    broadcast: ports.publish,
    warn: message => ports.logger.warn?.(message),
  });

  return {
    operations,
    mcp: { getScheduler } satisfies Pick<SchedulerMcpDeps, 'getScheduler'>,
    start(deps: Omit<SchedulerHostStartDeps, 'logger'>) {
      stopping = false;
      return host.startScheduler({ ...deps, logger: ports.logger });
    },
    beginStop() { stopping = true; },
    async stop() {
      stopping = true;
      await host.resetScheduler({ interrupted: true });
    },
    ready: () => !stopping && host.getSchedulerIfInitialized() !== null,
  };
}
