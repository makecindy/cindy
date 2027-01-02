import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { runRegisteredProject } from './import-project-dispatch.js';
import { readAtResourceRootGrants } from '../../../desktop/src/main/projectDirectoryStore.js';
import { currentTemplateWrite, type TemplateAuthority } from '../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.js';
import { listRegisteredProjectPaths } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { requireString } from '../../../desktop/src/main/utils/ipcValidate.js';
import { localFeishuDeliveryStatus, scheduledFeishuTarget } from '../../../desktop/src/main/scheduler-host/feishuDelivery.js';
import {
  authorizeSavedCindyGroupSchedule,
  beginScheduledCindyGroupDelivery,
  scheduledCindyGroupTarget,
} from '../../../desktop/src/main/scheduler-host/cindyGroupDelivery.js';
import type { GroupChatAgentService } from '../../../desktop/src/main/maker-ipc/chatServerAgentTools.js';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { formatScheduleUnsupportedMessage } from '@cindy/maker-shared/schedule-errors';
import type { SchedulerMcpDeps } from '@cindy/mcps';
import { BUILTIN_TEMPLATES, isGithubPrTriggerUrl, resolveResidentConfig, schedulePrTriggers, type CreateScheduleInput, type Schedule, type Scheduler, type ScheduleRunner, type SchedulerEvent } from '@cindy/maker-scheduler';
import { createSchedulerHost, type SchedulerHostStartDeps } from '../../../desktop/src/main/scheduler-host/index.js';
import { MakerScheduleRunner, ScheduledFireDeferredError, type SchedulerRunnerRuntime } from '../../../desktop/src/main/scheduler-host/runner.js';
import { ResidentSupervisor } from '../../../desktop/src/main/scheduler-host/resident-supervisor.js';
import { ResidentScriptExecutor } from '../../../desktop/src/main/scheduler-host/resident-script-runner.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { DrizzleResidentLeaseStore } from '../../../desktop/src/main/scheduler-host/resident-lease-store.js';
import { hostRefusesScriptCapabilities } from './hostScriptCapabilitiesCore.js';
import { ScriptScheduleRunner, type ScriptCapabilityBroker } from '../../../desktop/src/main/scheduler-host/script-runner.js';
import { assertPreRunHookCommandSyntax, configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { stabilizeHookCommand, type PluginSkillProjectionRemapTarget } from '../../../desktop/src/main/scheduler-host/hookCommandCore.js';
import { isManagedScheduledTarget, createScheduledTargetRestorer } from '../../../desktop/src/main/scheduler-host/restore-target.js';
import { withQuietRunArchive } from '../../../desktop/src/main/scheduler-host/quietRunArchive.js';
import { shouldKeepSilentDispatchOpen } from '../../../desktop/src/main/scheduler-host/quietRunArchiveCore.js';
import type { PluginAutomationAccountFactory } from '../../../desktop/src/main/device-link/pluginAutomationHostCore.js';
import { ownTeammateProjectPrimaryModel, ownTeammateProjectState, readOwnTeammateProject } from '../../../desktop/src/main/scheduler-host/ownTeammateProject.js';
import { resolveTeammateScheduleModel } from '../../../desktop/src/main/scheduler-host/teammateScheduleModel.js';
import { withTeammateHomeGuard, type TeammateProjectHomeCheck } from '../../../desktop/src/main/scheduler-host/teammateHomeGuard.js';
import { FeishuScheduleStorage as DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/feishuScheduleStorage.js';
import { projectForNewTask } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { createFromScheduleTemplate, createSchedule, createScheduleGroupDeliveryWindowOperations, createScheduleOperations, rewrapSchedulerError, settleMovedSchedule, subscribeSchedulerEvents, type ScheduleServices } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { getSessionRuntimeStartOverride, resolveSessionRuntimeAxes } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import { resolveScheduledModelSelection, type ScheduledModelSelection } from '../../../desktop/src/main/maker-ipc/scheduledModelSelection.js';
import type { ScheduledGroupRecovery } from '../../../desktop/src/main/model-groups/applyTurnRouting.js';
import type { ModelGroupSessionStart, ModelGroupStartRoute } from '../../../desktop/src/main/model-groups/sessionStart.js';
import { buildAiModelGroupDiscovery } from '../../../desktop/src/main/model-groups/aiDiscovery.js';
import { getModelGroupStartBridge } from '../../../desktop/src/main/model-groups/startBridge.js';
import { readModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.js';
import { resolveRemoteProviderRoute } from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { readHostModelVisibility } from '../ipc-bindings/model-visibility.js';
import { visibleDiscoveryProviders, deviceAvailableModelCatalog } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import { captureScheduledOwnerGuard } from '../../../desktop/src/main/maker-ipc/scheduledSessionBootstrap.js';
import { readTeammateProjectMode } from '../../../desktop/src/main/maker-ipc/botWorkspaceRuntime.js';
import { shouldApplyExclusiveProviderRerouteLive, verdictForModelRouteWithProviders } from '../../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import { readScheduleRouteCopyCapabilities, resolveDefaultScheduleRouteFromProviders } from '../../../desktop/src/main/maker-host/schedulerModelRouteCore.js';
import { createImText } from '../../../desktop/src/main/im/shared/imTextCore.js';
import { createTurnRetryNotices } from '../../../desktop/src/main/im/shared/turnRetryNoticeCore.js';
import type { createHostRuntimeSelection } from './runtime-selection.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { dialogueWorkspaceRoots } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { getSessionFsSnapshot } from '../../../desktop/src/main/localDb/sessionFsSnapshot.js';
import { readUpdateRelaunchScheduleBusy } from '../../../desktop/src/main/updateRelaunchSafety.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readTaskMoveStateSafely, taskMoveInputMessage } from '../../../desktop/src/main/task-migration/moveFence.js';
import { holdError, type ProfileHold } from './profile-hold.js';
import {
  assertScheduleFileCleanupAdmitted,
  assertScheduleWriteAdmitted,
  currentScheduleSignal,
  guardDrizzleWriteSession,
  noteScheduleMutationAccepted,
  noteScheduledRunPersisted,
  runOutsideScheduleCallContext,
  runWithScheduleWriteGuard,
  createScheduleBackgroundInterval,
  throwIfScheduleCallAborted,
  waitForSchedulerReady,
} from './scheduler-call-context.js';
import { deviceName } from '../../../desktop/src/main/device-link/deviceName.js';
import { runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getHostNewTaskDraftSelection } from './remote-draft-preferences.js';
import { createHostQuietRunArchive } from './scheduler-quiet-archive.js';
import { acquireSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { buildHostScheduleHookEnv } from './scheduler-environment.js';
import { resolveScheduledWorkingDir, releaseCancelledScheduledWorktree } from './scheduler-worktree.js';
import type { HostWorkingDirectoryRecoveryPorts } from './working-directory.js';
import { hostScheduleGap, hostScheduleGapMessage, hostScheduleGapText, type HostScheduleShape } from './hostScheduleGapCore.js';
import { createHostScheduleNotifier, type HostScheduleNotificationPorts, type HostScheduleNotifier } from './hostScheduleNotifierCore.js';
import { createSchedulePluginCheck, SchedulePluginNotReadyError, type SchedulePluginCheckPorts } from './schedulePluginCheckCore.js';

import type { createHostScheduleAgentLocation } from './scheduler-agent-location.js';

type ApplyPiModelSelection = NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['applyPiModelSelectionUnderLock']>;

type TaskPorts = Pick<SchedulerRunnerRuntime,
  'createMessage' | 'rewindPersistedUserMessageAfterClear' | 'touchUserSendInDb' | 'wireSessionToIpc'
  | 'isSessionInTurn' | 'noteSilentStopUserSend' | 'onSilentStopSettled' | 'agentHandoffPending'>;

export interface HostSchedulerPorts extends TaskPorts {
  maintenance?: { readonly closed: boolean };
  profileHold(): ProfileHold | null;
  profileHoldGeneration?(): number;
  workingDirectory: HostWorkingDirectoryRecoveryPorts;
  agentLocation?: ReturnType<typeof createHostScheduleAgentLocation>;
  automationAccount?: PluginAutomationAccountFactory;
  pluginCheck?: SchedulePluginCheckPorts & { resolve(pluginId: string): string };
  listProviders(): Promise<ProviderView[]>;
  agents(): readonly AgentKind[];
  bootstrapSession: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['bootstrapSession']>;
  onSessionCreated(sessionId: string): void;
  broadcastSessionPatched: ConstructorParameters<typeof DrizzleScheduleStorage>[1];
  publish(event: SchedulerEvent): void;
  logger: SchedulerHostStartDeps['logger'];
  quietArchive: Omit<Parameters<typeof createHostQuietRunArchive>[0], 'assertOwner' | 'hasInflightScheduledRun'>;
  schedulerQueue(): NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['schedulerQueue']>;
  modelGroupStart: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['modelGroupStart']>
    & Partial<Pick<ModelGroupSessionStart, 'attach'>>;
  resolveBoundModelGroup: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['resolveBoundModelGroup']>;
  commitBoundModelGroupDecision: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['commitBoundModelGroupDecision']>;
  remoteSourceName: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['remoteSourceName']>;
  applyPiModelSelectionUnderLock(assertWritable: () => void, ...args: Parameters<ApplyPiModelSelection>): ReturnType<ApplyPiModelSelection>;
  readAutoReviewHistory: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['readAutoReviewHistory']>;
  boundModel?(): Pick<ReturnType<typeof createHostRuntimeSelection>, 'useScheduledModel' | 'prepareScheduledModelPreferences'>;
  prepareBoundTaskForSend?(sessionId: string, options: {
    signal?: AbortSignal; modelOverride: boolean; assertCurrent(): void;
  }): Promise<void>;
  recoverBoundModelGroup?(sessionId: string, recovery: ScheduledGroupRecovery, options: {
    signal?: AbortSignal; assertCurrent(): void;
  }): Promise<boolean>;
  scriptBroker: ScriptCapabilityBroker | ((leaseStore: DrizzleResidentLeaseStore) => ScriptCapabilityBroker);
  restoreArchivedSessionForSend: Parameters<typeof createScheduledTargetRestorer>[0]['restoreArchivedSessionForSend'];
  getManagedWorktreeReadinessForSession: Parameters<typeof createScheduledTargetRestorer>[0]['getManagedWorktreeReadinessForSession'];
  ensureAttachedWorktreeReadyForSession: Parameters<typeof createScheduledTargetRestorer>[0]['ensureAttachedWorktreeReadyForSession'];
  teammateProjects?: {
    readModelChain: Parameters<typeof ownTeammateProjectPrimaryModel>[1];
    captureHome(botId: string): Promise<{ assertCurrent(): void } | 'elsewhere' | null>;
  };
  provisionDedicatedSession?: SchedulerMcpDeps['provisionDedicatedSession'];
  pluginEventSources?: SchedulerMcpDeps['pluginEventSources'];
  webhookStatus?: SchedulerMcpDeps['webhookStatus'];
  readyWaitMs?: number;
  resolvePluginSkillProjection?: () => PluginSkillProjectionRemapTarget | undefined;
  getGroupChatService?: () => GroupChatAgentService | null | undefined;
  listScheduleGroupRooms?: Parameters<typeof createScheduleGroupDeliveryWindowOperations>[0]['listRooms'];
  notifications?: () => HostScheduleNotificationPorts;
  githubEventsHealthy?(url: string): boolean;
}

const unsupportedScheduleMessage = (feature: string) => `This Host does not yet support ${feature} in scheduled tasks.`;
const unsupported = (feature: string): never =>
  throwIpcError('UNSUPPORTED_CAPABILITY', unsupportedScheduleMessage(feature));
const supportsScheduleDesktopNotification = false;

function assertPublicScheduleSource(input: unknown, updating: boolean) {
  if (!input || typeof input !== 'object') return;
  if (Object.hasOwn(input, 'projectConfigId') ||
    (Object.hasOwn(input, 'source') && (updating || (input as Partial<Schedule>).source !== 'user'))) {
    throwIpcError('INVALID_PARAMS', 'Use the buddy project to edit its automation definitions');
  }
}

function scheduleUnavailableMessage(schedule: Pick<CreateScheduleInput, 'agentDeviceId' | 'modelAgentDeviceId' |
  'agentKind' | 'modelAgentKind' | 'targetSessionId' | 'persistentSession' | 'scriptConfig' |
  'preRunPlugin' | 'primaryHostKey' | 'prTrigger' | 'webhookTrigger' | 'notify'> & Pick<Schedule, 'source'>, supportsAgentLocation: boolean,
  supportsPrimaryHost: boolean): string | undefined {
  if ((schedule.agentDeviceId || schedule.modelAgentDeviceId) && (!supportsAgentLocation || (schedule.source ?? 'user') !== 'user'))
    return formatScheduleUnsupportedMessage('agent-location');
  if (schedule.agentKind === 'acp' || schedule.modelAgentKind === 'acp') return unsupportedScheduleMessage('plugin engines');
  if ((schedule.targetSessionId || schedule.persistentSession) && schedule.modelAgentKind)
    return formatScheduleUnsupportedMessage('bound-model-selection');
  if (hostRefusesScriptCapabilities(schedule.scriptConfig?.capabilities))
    return unsupportedScheduleMessage('Desktop-only script capabilities');
  if (schedule.preRunPlugin || (schedule.primaryHostKey && (!supportsPrimaryHost || (schedule.source ?? 'user') !== 'user')))
    return unsupportedScheduleMessage('plugin-owned tasks');
  if (schedule.prTrigger || (schedule.webhookTrigger && schedule.webhookTrigger.source?.preset !== 'plugin') || schedule.source === 'bot')
    return unsupportedScheduleMessage('event triggers or teammate routines');
  if (schedule.source !== 'project' && schedule.notify?.desktop) return formatScheduleUnsupportedMessage('desktop-notifications');
  if (schedule.notify?.feishu || schedule.notify?.wecomGroup) return unsupportedScheduleMessage('notifications');
}

configurePreRunWindowsJobAddon(hostRuntimeLayout().windowsProcessJobAddon ?? undefined);
configurePreRunPosixLauncher(hostRuntimeLayout().posixScopeLauncher ?? undefined);
export function createHostScheduler(ports: HostSchedulerPorts) {
  let stopping = true;
  let residentSupervisor: ResidentSupervisor | null = null;
  let createResidentSupervisor: (() => ResidentSupervisor) | null = null;
  const startedListeners = new Set<() => void>();
  const projects = ports.teammateProjects;
  const importingCompanionAutomation = new AsyncLocalStorage<boolean>();
  const fireProviders = new AsyncLocalStorage<{ signal: AbortSignal; views?: Promise<ProviderView[]> }>();
  const listProvidersForFire = () => {
    const scope = fireProviders.getStore();
    if (!scope) return ports.listProviders();
    return scope.views ??= ports.listProviders();
  };
  let isRunSilenced = (_runId: string): boolean => false;
  let isRunQuietFailure = (_runId: string): boolean => false;
  let hasInflightRunForSession = (_sessionId: string, _excludeRunId?: string): boolean => false;
  let activeNotifier: HostScheduleNotifier | null = null;
  class ProfileHeldBeforeSession extends ScheduledFireDeferredError {}
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const { terminalErrorText } = createTurnRetryNotices(
    createImText(i18n.t, i18n.tCount),
    () => i18n.getResolvedMainLocale(),
  );
  const assertActive = () => {
    if (stopping) throwIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready');
    const held = ports.profileHold();
    if (held) throw holdError(held);
  };
  const gapOf = (schedule: HostScheduleShape) =>
    hostScheduleGap(schedule, { agentLocation: !!ports.agentLocation, primaryHost: !!ports.automationAccount });
  function assertSupportedSchedule(schedule: HostScheduleShape) {
    const gap = gapOf(schedule);
    if (gap) throwIpcError('INVALID_PARAMS', hostScheduleGapMessage(gap, i18n.t));
  }
  async function resolveModelSelection(selection: ScheduledModelSelection, location?: { agentDeviceId: string; validateAxes?: true }) {
    const { agentKind, model, providerId } = selection;
    if (agentKind === 'acp') return unsupported('plugin engines');
    const agentDeviceId = selection.agentDeviceId === undefined ? location?.agentDeviceId : selection.agentDeviceId;
    if (agentDeviceId && !ports.agentLocation) return unsupported('agent location');
    if (agentDeviceId && location?.validateAxes) {
      const route = { agentDeviceId, agentKind, model, providerId };
      const catalog = await ports.agentLocation!.readRuntimeCatalog(agentDeviceId, agentKind, model, providerId);
      const current = resolveRemoteProviderRoute(route, catalog);
      const axes = resolveSessionRuntimeAxes({
        model: current.model, effort: selection.effort, fastMode: selection.fastMode,
        effortExplicit: true, fastExplicit: true,
      });
      if (!axes.ok) throwIpcError('INVALID_PARAMS', `The execution computer does not support this model's ${axes.reason === 'effort-unavailable' ? 'effort' : 'Fast setting'}`);
      return { ...selection, agentDeviceId, providerId: current.provider.id, effort: axes.effort, fastMode: axes.fastMode };
    }
    const views = agentDeviceId
      ? [await ports.agentLocation!.readProvider({ agentDeviceId, agentKind, model, providerId })]
      : await listProvidersForFire();
    return resolveScheduledModelSelection({ ...selection, agentKind, agentDeviceId }, views);
  }
  async function captureTeammateProjectHome(workingDir: string): Promise<TeammateProjectHomeCheck> {
    const assertOwner = captureScheduledOwnerGuard();
    const project = await readOwnTeammateProject(workingDir);
    assertOwner();
    if (project?.state !== 'active' || !await readTeammateProjectMode(project.botId)) return 'inactive';
    assertOwner();
    const home = await projects?.captureHome(project.botId);
    assertOwner();
    if (!home || home === 'elsewhere') return home ?? null;
    const canDispatch = () => {
      try {
        assertOwner();
        home.assertCurrent();
        return !stopping;
      } catch {
        return false;
      }
    };
    return {
      canDispatch,
      async confirmDispatch() {
        if (!canDispatch()) return false;
        const latest = await readOwnTeammateProject(workingDir);
        return latest?.state === 'active' && latest.botId === project.botId
          && await readTeammateProjectMode(project.botId) && canDispatch();
      },
    };
  }
  function guardTeammateProject(runner: ScheduleRunner): ScheduleRunner {
    if (!projects) return runner;
    const guarded = withTeammateHomeGuard(runner, () => [], ownTeammateProjectState, captureTeammateProjectHome);
    return {
      ...guarded,
      fire(schedule, ctx) {
        if (schedule.source !== 'project') return runner.fire(schedule, ctx);
        const local = schedule.notify.desktop
          ? { ...schedule, notify: { ...schedule.notify, desktop: false } }
          : schedule;
        if (isTeammateProjectPath(schedule.workingDir)) return guarded.fire(local, ctx);
        return runRegisteredProject(host.getSchedulerIfInitialized(), runner, local, ctx) ?? runner.fire(local, ctx);
      },
    };
  }
  const host = createSchedulerHost({
    createStorage(db) {
      const assertOwner = captureScheduledOwnerGuard();
      const storage = new DrizzleScheduleStorage(
        () => guardDrizzleWriteSession(db(), () => { assertScheduleWriteAdmitted(); currentTemplateWrite()?.(); }),
        (...args) => {
          try { assertOwner(); } catch { return; }
          ports.broadcastSessionPatched(...args);
        },
        undefined,
        assertScheduleWriteAdmitted,
        () => {
          assertOwner();
          assertScheduleFileCleanupAdmitted();
          currentTemplateWrite()?.();
          const held = ports.profileHold();
          if (held) throw holdError(held);
        },
      );
      const insertRun = storage.insertRun.bind(storage);
      storage.insertRun = async run => {
        const stored = await insertRun(run);
        noteScheduledRunPersisted();
        return stored;
      };
      return storage;
    },
    assertMutationAdmitted() {
      assertScheduleWriteAdmitted();
    },
    noteMutationCommitted() {
      noteScheduleMutationAccepted();
    },
    createRunners(deps, storage) {
      const assertOwner = captureScheduledOwnerGuard();
      const assertFireWritable = () => {
        assertOwner();
        if (ports.profileHold()) throw new ProfileHeldBeforeSession();
      };
      const guardRecoveryWrite = (
        run: (assertWritable: () => void) => Promise<boolean>,
      ): Promise<boolean> => {
        const initialHoldGen = ports.profileHoldGeneration?.();
        const assertRecoveryWritable = () => {
          assertFireWritable();
          if (initialHoldGen !== undefined && ports.profileHoldGeneration?.() !== initialHoldGen) {
            throw new ProfileHeldBeforeSession();
          }
        };
        assertRecoveryWritable();
        return run(assertRecoveryWritable);
      };
      const restoreScheduledTarget = createScheduledTargetRestorer({
        getSessionRowSnapshotStrict,
        restoreArchivedSessionForSend: ports.restoreArchivedSessionForSend,
        getManagedWorktreeReadinessForSession: (sessionId, workingDir) =>
          ports.getManagedWorktreeReadinessForSession(sessionId, workingDir),
        ensureAttachedWorktreeReadyForSession: (sessionId, workingDir) =>
          ports.ensureAttachedWorktreeReadyForSession(sessionId, workingDir),
        statWorkingDirectory: dir => ports.workingDirectory.statDirectory(dir),
        isCindyMakeWorktreePath: dir => ports.workingDirectory.isCindyMakeWorktreePath(dir),
        isWorkingDirectoryFallback: (sessionId, workingDir) =>
          ports.workingDirectory.isWorkingDirectoryFallback(sessionId, workingDir),
        recoverUnrestoredWorktree: (sessionId, workingDir) =>
          guardRecoveryWrite(assertWritable =>
            ports.workingDirectory.recoverUnrestoredWorktree(sessionId, workingDir, { assertWritable })),
        recoverMissingWorkingDir: (sessionId, workingDir) =>
          guardRecoveryWrite(assertWritable =>
            ports.workingDirectory.recoverMissingWorkingDir(sessionId, workingDir, { assertWritable })),
      });
      const notifier = createHostScheduleNotifier({
        ports: () => ports.notifications?.(),
        assertWritable: assertFireWritable,
        holdGeneration: ports.profileHoldGeneration,
        hasUnrecoveredMatchingFailure: run => storage.hasUnrecoveredMatchingFailure(run),
        logger: ports.logger,
      });
      activeNotifier = notifier;
      const isPrWebhookHealthy = (schedule: Schedule) => {
        const urls = schedulePrTriggers(schedule).map(rule => rule.url).filter(isGithubPrTriggerUrl);
        return urls.length > 0 && urls.every(url => ports.githubEventsHealthy?.(url) === true);
      };
      const useBoundModel: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['applyQueuedModelSelection']> =
        (sessionId, selection, signal, assertModelCurrent) => {
          const check = () => { assertFireWritable(); signal?.throwIfAborted(); assertModelCurrent?.(); };
          check();
          if (!ports.boundModel) throw new Error('Scheduled model selection is not available');
          return ports.boundModel().useScheduledModel(sessionId, selection, { signal, check });
        };
      const leaseStore = new DrizzleResidentLeaseStore(deps.getDb);
      const broker = typeof ports.scriptBroker === 'function' ? ports.scriptBroker(leaseStore) : ports.scriptBroker;
      const scriptRunner = new ScriptScheduleRunner({
        ...deps, isPrWebhookHealthy, broker, residentSupervisor: { deliver: (schedule, ctx) => residentSupervisor!.deliver(schedule, ctx) }, notifier, hookEnv: buildHostScheduleHookEnv,
        windowsProcessJobAddon: hostRuntimeLayout().windowsProcessJobAddon ?? undefined,
        posixScopeLauncher: hostRuntimeLayout().posixScopeLauncher ?? undefined,
      }, { isManagedScheduledTarget, restoreScheduledTarget });
      createResidentSupervisor = () => new ResidentSupervisor({
        async admitGeneration(schedule, signal) {
          assertFireWritable();
          signal.throwIfAborted();
          assertActive();
          assertSupportedSchedule(schedule);
          const skip = (resultText: string) => ({ sessionId: '', skipped: true, resultText });
          if (schedule.primaryHostKey) return skip('This automation needs its selected execution computer.');
          if (schedule.source === 'project') {
            if (!projects || !schedule.workingDir) return skip('Skipped: this is not an active buddy project');
            const home = await captureTeammateProjectHome(schedule.workingDir);
            assertFireWritable();
            if (home === 'elsewhere') return skip('Skipped: this buddy runs on another computer now');
            if (home === 'inactive') return skip('Skipped: this is not an active buddy project');
            if (!home?.canDispatch() || !await home.confirmDispatch()) {
              return { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'buddy-home-unconfirmed' };
            }
          }
          assertFireWritable();
          signal.throwIfAborted();
          const blocked = await scriptRunner.admitResidentExecutor(schedule, { signal });
          assertFireWritable();
          signal.throwIfAborted();
          return blocked;
        },
        createExecutor: options => new ResidentScriptExecutor({ ...options, windowsProcessJobAddon: hostRuntimeLayout().windowsProcessJobAddon ?? undefined,
          posixScopeLauncher: hostRuntimeLayout().posixScopeLauncher ?? undefined }),
        leaseStore,
        logger: deps.logger,
        isPassive: () => stopping || !!ports.profileHold(),
        callCapability: ({ schedule, generation, runId, method, params }) => {
          assertFireWritable();
          return broker.call({ method, params }, new Set(schedule.scriptConfig?.capabilities ?? []), { schedule, generation, runId });
        },
        finalizeCapabilityCalls: runId => broker.finalizeActiveCalls?.(runId),
        expireSchedule: async schedule => {
          assertFireWritable();
          await host.getScheduler().update(schedule.id, { expireAt: Date.now() });
        },
      });
      residentSupervisor = createResidentSupervisor();
      return {
        notifier,
        promptRunner: new MakerScheduleRunner({
          ...deps,
          isPrWebhookHealthy,
          hookEnv: buildHostScheduleHookEnv,
          modelGroupStart: ports.modelGroupStart,
          resolveBoundModelGroup: (request) => ports.resolveBoundModelGroup(request),
          commitBoundModelGroupDecision: (decisionId) => ports.commitBoundModelGroupDecision(decisionId),
          remoteSourceName: (agentDeviceId) => ports.remoteSourceName(agentDeviceId),
          ...(ports.recoverBoundModelGroup ? {
            recoverBoundModelGroup: (sessionId: string, recovery: ScheduledGroupRecovery, signal?: AbortSignal) => {
              assertFireWritable();
              return ports.recoverBoundModelGroup!(sessionId, recovery, { signal, assertCurrent: assertFireWritable });
            },
          } : {}),
          async applyPiModelSelectionUnderLock(...args) {
            assertFireWritable();
            const result = await ports.applyPiModelSelectionUnderLock(assertFireWritable, ...args);
            assertFireWritable();
            return result;
          },
          readAutoReviewHistory: ports.readAutoReviewHistory,
          ...(ports.boundModel ? {
            applyQueuedModelSelection: useBoundModel,
            async prepareModelPreferences(sessionId: string, override: boolean, modelGroupId: string | null = null) {
              assertFireWritable();
              await ports.boundModel!().prepareScheduledModelPreferences(sessionId, override, modelGroupId, assertFireWritable);
            },
          } : {}),
          async acquirePendingAgentSwitch(sessionId, signal, selection, scheduledModelOverride, assertModelCurrent) {
            assertFireWritable();
            const release = await acquireSendToSessionLock(sessionId, undefined, () => 'scheduler:bound-send', signal);
            try {
              assertFireWritable();
              await ports.prepareBoundTaskForSend?.(sessionId, {
                signal, modelOverride: !!selection || scheduledModelOverride === true, assertCurrent: assertFireWritable,
              });
              assertFireWritable();
              return selection
                ? { release, selection: await useBoundModel(sessionId, selection, signal, assertModelCurrent) } : release;
            } catch (error) {
              release();
              throw error;
            }
          },
          get schedulerQueue() { return ports.schedulerQueue(); },
          notifier,
          projectForNewTask,
          ...(projects ? {
            async resolveInheritedModel(schedule: Schedule) {
              const inherited = await resolveTeammateScheduleModel(schedule, {
                follows: (dir, id): Promise<boolean> => host.getProjectAutomationLoader().followsTeammateModel(dir, id),
                isOwnProject: async dir => (await ownTeammateProjectState(dir)) === 'active',
                primaryModel: dir => ownTeammateProjectPrimaryModel(dir, projects.readModelChain),
              });
              if (inherited) assertSupportedSchedule({ ...schedule, ...inherited });
              return inherited;
            },
          } : {}),
          bootstrapSession: async (options, signal, assertRunOwner, inheritDesktopPrompt) => {
            if (ports.profileHold()) throw new ProfileHeldBeforeSession();
            const raw = options as typeof options & { modelGroupStart?: unknown };
            const modelGroupStart = typeof raw.modelGroupStart === 'string' && raw.modelGroupStart
              ? raw.modelGroupStart
              : undefined;
            if (Object.hasOwn(raw, 'modelGroupStart')) delete raw.modelGroupStart;
            const session = await (inheritDesktopPrompt === undefined
              ? ports.bootstrapSession(options, signal, assertRunOwner)
              : ports.bootstrapSession(options, signal, assertRunOwner, inheritDesktopPrompt));
            if (modelGroupStart && ports.modelGroupStart.attach && !ports.profileHold()) {
              signal?.throwIfAborted();
              assertRunOwner?.();
              assertOwner();
              const agentKind = options.agentKind === 'claude-code' ? 'cc' : options.agentKind;
              const fallbackRoute: ModelGroupStartRoute | undefined = options.providerId && options.model
                && (agentKind === 'cc' || agentKind === 'codex' || agentKind === 'pi' || agentKind === 'acp')
                ? {
                    agentKind,
                    model: options.model,
                    providerId: options.providerId,
                    agentDeviceId: options.agentDeviceId ?? null,
                  }
                : undefined;
              ports.modelGroupStart.attach(session.id, modelGroupStart, fallbackRoute);
            }
            return session;
          },
          async beforeDispatchUserTurn(id, signal) {
            assertOwner();
            assertActive();
            await deps.beforeDispatchUserTurn?.(id, signal);
          },
          resolveModelSelection,
          validateRemoteScheduleAxes: true,
          async isAgentOnOtherDevice(sessionId) {
            const row = await getSessionRowSnapshot(sessionId);
            assertOwner();
            return !!row?.agentDeviceId && !row.remoteHostId;
          },
          checkModelRoute: (...args) => verdictForModelRouteWithProviders(listProvidersForFire, ...args),
          async resolveDefaultModelRoute(agent, provider, model) {
            const views = await listProvidersForFire();
            const explicitModel = model?.trim();
            const draft = explicitModel ? null : await getHostNewTaskDraftSelection(agent);
            assertOwner();
            const candidates = explicitModel ? views : visibleDiscoveryProviders(views, readHostModelVisibility);
            return resolveDefaultScheduleRouteFromProviders(candidates, () => draft, agent, provider, model);
          },
          async resolveRouteCopyCapabilities(agent, provider, model) {
            const views = await listProvidersForFire().catch(() => null);
            return views && readScheduleRouteCopyCapabilities(views, agent, provider, model);
          },
          onSessionCreated: ports.onSessionCreated,
        }, {
          scheduledFeishuTarget, feishuDeliveryUnavailable: () => i18n.t('scheduler.feishuDelivery.CONNECTION'),
          async beginFeishuDelivery(plan, id, signal, load, kind) {
            const { beginScheduledFeishuDelivery } = await import('../../../desktop/src/main/scheduler-host/feishuDelivery.js');
            assertFireWritable();
            const saved = await load();
            assertFireWritable();
            if (!saved) return;
            return beginScheduledFeishuDelivery({ ...plan, notify: { ...plan.notify, desktop: saved.notify.desktop } },
              id, signal, load, kind, assertFireWritable);
          },
          cindyGroupDeliveryUnavailable: () => i18n.t('scheduler.groupDelivery.CONNECTION'),
          scheduledCindyGroupTarget: async plan =>
            (await scheduledCindyGroupTarget(plan, () => ports.getGroupChatService?.())) !== null,
          async beginCindyGroupDelivery(plan, id, signal, load) {
            assertFireWritable();
            const saved = await load();
            assertFireWritable();
            if (!saved) return;
            const delivery = await beginScheduledCindyGroupDelivery(
              { ...plan, notify: { ...plan.notify, desktop: saved.notify.desktop } },
              id,
              signal,
              load,
              () => ports.getGroupChatService?.(),
              assertFireWritable,
            );
            return {
              hasTarget: delivery.targetRoute !== null,
              finish: delivery.finish,
              advanceHostScheduleUpdate: delivery.advanceHostScheduleUpdate,
            };
          },
          didSystemSuspendSince: () => undefined,
          terminalErrorText,
          billingWaitMessage: () => i18n.t('scheduler.billingWait'),
          remotePiNotFoundHint: () => i18n.t('scheduler.remotePiNotFoundHint'),
          describeAgentDevice: deviceId => deviceId ? null : deviceName(),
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
          getLocalCodexRuntime: sessionId => getSessionRuntimeStartOverride(sessionId, 'codex'),
          getSessionFsSnapshot,
          wireSessionToIpc: ports.wireSessionToIpc,
          isSessionInTurn: ports.isSessionInTurn,
          noteSilentStopUserSend: ports.noteSilentStopUserSend,
          onSilentStopSettled: ports.onSilentStopSettled,
          agentHandoffPending: ports.agentHandoffPending,
          resolveWorkingDir: resolveScheduledWorkingDir,
          releaseWorktree: releaseCancelledScheduledWorktree,
          isManagedScheduledTarget,
          restoreScheduledTarget,
          resolveRecoveredWorkingDir: (sessionId, workingDir) =>
            ports.workingDirectory.resolveRecoveredWorkingDir(sessionId, workingDir),
          peekWorkingDirectoryRecoveryNote: (sessionId, workingDir) =>
            ports.workingDirectory.peekWorkingDirectoryRecoveryNote(sessionId, workingDir),
          consumeWorkingDirectoryRecoveryNote: (sessionId, note) =>
            ports.workingDirectory.consumeWorkingDirectoryRecoveryNote(sessionId, note),
          taskMoveBlock: (sessionId) => {
            const moved = readTaskMoveStateSafely(sessionId);
            return moved ? { state: moved.state, message: taskMoveInputMessage(moved) } : null;
          },
        }),
        scriptRunner,
      };
    },
    isPassive: () => false,
    ensureResidentExecutor: input => {
      assertActive();
      return residentSupervisor!.ensure(input);
    },
    releaseResidentExecutor: input => residentSupervisor!.release(input),
    refreshResidentSchedule: schedule => residentSupervisor?.refreshSchedule(schedule),
    createBackgroundInterval: createScheduleBackgroundInterval,
    runInBackground: work =>
      runOutsideScheduleCallContext(() =>
        importingCompanionAutomation.exit(() =>
          fireProviders.exit(() =>
            runOutsideDeviceLinkInvokeContext(work)))),
    canTick: () => !stopping && !ports.profileHold() && !ports.maintenance?.closed,
    didSystemSuspendSince: () => undefined,
    wrapRunner: runner => {
      const assertOwner = captureScheduledOwnerGuard();
      const guarded = guardTeammateProject(runner);
      const quietArchiveBase = {
        ...ports.quietArchive,
        shouldKeepOpen: undefined,
        assertOwner,
        isProfileHeld: () => Boolean(ports.profileHold()),
        hasInflightScheduledRun: (id: string, excludeRunId?: string) => hasInflightRunForSession(id, excludeRunId),
        afterDeleteUnused: async (id: string) => {
          await releaseCancelledScheduledWorktree(id).catch(error => {
            ports.logger.warn?.('[scheduler-host] release unused scheduled worktree failed (non-fatal)', {
              sessionId: id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
          await ports.quietArchive.afterDeleteUnused?.(id);
        },
      };
      const targetArchive = createHostQuietRunArchive(quietArchiveBase);
      const perRoundArchive = createHostQuietRunArchive({
        ...quietArchiveBase,
        shouldKeepOpen: ports.quietArchive.shouldKeepOpen ?? shouldKeepSilentDispatchOpen,
      });
      return withQuietRunArchive({
        ...guarded,
        async fire(schedule, ctx) {
          return fireProviders.run({ signal: ctx.signal }, async () => {
            if (ports.maintenance?.closed) return { sessionId: '', deferred: true, deferRetryMs: 15_000, deferReason: 'maintenance' };
            if (ports.profileHold()) return { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'profile-held' };
            const gap = gapOf(schedule);
            if (gap) throw new Error(hostScheduleGapText(gap, i18n.t));
            try { return await guarded.fire(schedule, ctx); }
            catch (error) {
              if (error instanceof SchedulePluginNotReadyError && !ports.profileHold()) {
                const resultText = i18n.t('logic.errors.schedulePluginNotReady');
                if (schedule.preRunPlugin?.onFailure === 'skip') return { sessionId: '', skipped: true, resultText };
                throw new Error(resultText);
              }
              if (error instanceof ProfileHeldBeforeSession || error instanceof SchedulePluginNotReadyError) {
                return { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'profile-held' };
              }
              throw error;
            }
          });
        },
      }, {
        archiveIfUntouched: (...args) => targetArchive.archiveIfUntouched(...args),
        archivePerRoundIfUntouched: (...args) => perRoundArchive.archiveIfUntouched(...args),
        deleteUnusedIfUntouched: (...args) => targetArchive.deleteUnusedIfUntouched(...args),
        isRunSilenced: runId => isRunSilenced(runId),
        isRunQuietFailure: runId => isRunQuietFailure(runId),
        warn: (message, meta) => ports.logger.warn?.(message, meta),
      });
    },
    wrapInterruptedRunner: guardTeammateProject,
    ...(ports.automationAccount ? { automationAccount: ports.automationAccount } : {}),
    canManageAutomaticSchedule: schedule => schedule.source !== 'bot' && (schedule.source !== 'project' || !!projects),
    assertScheduleAvailable(schedule, operation) {
      if (fireProviders.getStore()) {
        if (stopping) throwIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready');
        if (ports.profileHold()) throw new ProfileHeldBeforeSession();
      } else {
        assertActive();
        if (!projects && schedule.source === 'project' && importingCompanionAutomation.getStore() === true) return;
      }
      if (!projects && schedule.source === 'project')
        throwIpcError('INVALID_PARAMS', unsupportedScheduleMessage('project automations'));
      if (operation === 'create' && schedule.source !== 'project' && schedule.notify.desktop)
        throwIpcError('INVALID_PARAMS', formatScheduleUnsupportedMessage('desktop-notifications'));
      if (operation !== 'resume') assertSupportedSchedule(schedule);
    },
    captureFireContext() {
      const assertOwner = captureScheduledOwnerGuard();
      return () => {
        assertOwner();
        if (stopping) throwIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready');
      };
    },
    dialogueWorkspaceRoots: () => dialogueWorkspaceRoots(),
    projectAutomations: 'explicit',
    ...(projects ? {
      getTeammateProjectState: ownTeammateProjectState,
      supportsProjectDesktopNotification: supportsScheduleDesktopNotification,
      async validateProjectSchedule(schedule, config) {
        const assertOwner = captureScheduledOwnerGuard();
        const project = await readOwnTeammateProject(schedule.workingDir);
        if (!project?.botId || !await readTeammateProjectMode(project.botId))
          throwIpcError('INVALID_PARAMS', 'Project automation requires a local V2 buddy project');
        assertOwner();
        assertActive();
        assertSupportedSchedule(schedule);
        const inherited = await resolveTeammateScheduleModel(schedule, {
          follows: async () => config.followTeammateModel === true,
          isOwnProject: async () => true,
          primaryModel: dir => ownTeammateProjectPrimaryModel(dir, projects.readModelChain),
        });
        assertOwner();
        assertActive();
        if (inherited) assertSupportedSchedule({ ...schedule, ...inherited });
      },
    } : {}),
    touchUserSendInDb: ports.touchUserSendInDb,
    onStarted(scheduler) {
      const assertOwner = captureScheduledOwnerGuard();
      subscribeSchedulerEvents(scheduler, event => {
        try { assertOwner(); } catch { return; }
        if (!stopping) ports.publish(event);
      });
      void residentSupervisor?.sweepOrphans().catch(error => ports.logger.warn?.('[scheduler-host] resident orphan sweep failed', { error: String(error) }));
      ports.publish({ type: 'ready' });
      for (const listener of [...startedListeners]) {
        try { listener(); } catch { }
      }
    },
    async beforeReset() {
      activeNotifier = null;
      await residentSupervisor?.shutdown(2_000);
    },
  });
  isRunSilenced = runId => host.getSchedulerIfInitialized()?.isRunSilenced(runId) ?? false;
  isRunQuietFailure = runId => host.getSchedulerIfInitialized()?.isRunQuietFailure(runId) ?? false;
  hasInflightRunForSession = (sessionId, excludeRunId) =>
    host.getSchedulerIfInitialized()?.hasInflightRunForSession(sessionId, excludeRunId) ?? false;

  function getScheduler() {
    const scheduler = host.getScheduler();
    assertActive();
    return scheduler;
  }

  const listModels: NonNullable<SchedulerMcpDeps['listModels']> = async ({ agent, agentDeviceId }) => {
    getScheduler();
    const assertOwner = captureScheduledOwnerGuard();
    if (agentDeviceId) {
      if (!ports.agentLocation) {
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'This Host schedules tasks on itself.' };
      }
      try {
        const models = agent === 'acp' ? { pluginEngines: [] } : await ports.agentLocation.listModels(agentDeviceId, agent);
        assertOwner();
        assertActive();
        return { ok: true, agentDeviceId, ...models };
      } catch (error) {
        if (!isIpcError(error)) throw error;
        return { ok: false, errorCode: error.code, message: error.message };
      }
    }
    const [views, locations] = await Promise.all([
      ports.listProviders(),
      agent === 'acp' ? undefined : ports.agentLocation?.locations().catch(() => undefined),
    ]);
    assertOwner();
    assertActive();
    await getModelGroupStartBridge()?.refresh?.().catch(() => undefined);
    assertOwner();
    assertActive();
    const routeDiscovery = buildAiModelGroupDiscovery(readModelGroupsConfig(), { providers: views });
    const routesPayload = {
      ...(routeDiscovery.customRoutes.length > 0 ? { customRoutes: routeDiscovery.customRoutes } : {}),
      ...(routeDiscovery.mergedProviderRoutes.length > 0 ? { mergedProviderRoutes: routeDiscovery.mergedProviderRoutes } : {}),
    };
    if (agent === 'acp') return { ok: true, agentDeviceId: null, pluginEngines: [], ...routesPayload };
    return { ok: true, agentDeviceId: null, locations, ...deviceAvailableModelCatalog(visibleDiscoveryProviders(views, readHostModelVisibility), ports.agents(), agent), ...routesPayload };
  };

  const hookScript = {
    resolveSessionWorkDir: async (sessionId: string) => (await getSessionRowSnapshot(sessionId))?.workingDir ?? undefined,
    stabilizeCommand: async ({ command, workingDir }: { command: string; workingDir?: string }) => {
      await assertPreRunHookCommandSyntax(command);
      return stabilizeHookCommand(
        command,
        workingDir,
        undefined,
        undefined,
        ports.resolvePluginSkillProjection?.(),
      );
    },
  };
  const createWithScheduler = (enforceHold: boolean) =>
    async <T>(operation: (services: ScheduleServices) => Promise<T>): Promise<T> => {
      const assertOwner = captureScheduledOwnerGuard();
      try {
        const scheduler = await waitForSchedulerReady({
          isStopping: () => stopping,
          current: () => host.getSchedulerIfInitialized(),
          waitMs: ports.readyWaitMs ?? 30_000,
          assertOwner,
        });
        if (enforceHold) {
          const held = ports.profileHold();
          if (held) throw holdError(held);
        }
        assertOwner();
        throwIfScheduleCallAborted();
        const result = await runWithScheduleWriteGuard({
          assertOwner,
          assertHold: () => {
            if (!enforceHold) return;
            const held = ports.profileHold();
            if (held) throw holdError(held);
          },
        }, () => operation({
          scheduler,
          storage: host.getScheduleStorage(),
          broadcast: event => {
            assertOwner();
            if (!stopping) ports.publish(event);
          },
        }));
        assertOwner();
        return result;
      } catch (error) {
        if (currentScheduleSignal()?.aborted) throw error;
        rewrapSchedulerError(error);
      }
    };
  const sharedOperations = createScheduleOperations({
    withScheduler: createWithScheduler(true),
    isRemoteInvoke: () => true,
    captureRequestGuard: captureScheduledOwnerGuard,
    hookPathDeps: hookScript,
    broadcast: ports.publish,
    warn: message => ports.logger.warn?.(message),
  });
  const localOperationsFor = (enforceHold: boolean) => {
    const withScheduler = createWithScheduler(enforceHold);
    const getService = () => ports.getGroupChatService?.();
    const local = createScheduleOperations({
      withScheduler,
      isRemoteInvoke: () => false,
      captureRequestGuard: captureScheduledOwnerGuard,
      hookPathDeps: hookScript,
      broadcast: ports.publish,
      warn: message => ports.logger.warn?.(message),
      onGroupDeliverySaved: enforceHold
        ? async plan => { await authorizeSavedCindyGroupSchedule(plan, 'desktop', getService, assertScheduleFileCleanupAdmitted); }
        : undefined,
    });
    const groupDeliveryUi = createScheduleGroupDeliveryWindowOperations({
      withScheduler, getService,
      listRooms: ports.listScheduleGroupRooms ?? (async () => []),
      broadcast: ports.publish,
      assertWritable: assertScheduleFileCleanupAdmitted,
    });
    return {
      ...local,
      ...groupDeliveryUi,
      'maker:schedule:feishu-delivery': (id: unknown, registerReplyCheck: unknown) => withScheduler(async ({ scheduler }) => {
        const schedule = await scheduler.get(requireString(id, 'id'));
        return schedule ? localFeishuDeliveryStatus(schedule, check => {
          if (typeof registerReplyCheck === 'function') registerReplyCheck(check);
        }) : null;
      }),
      'maker:schedule:list-templates': () => withScheduler(async () => [...BUILTIN_TEMPLATES]),
      'maker:schedule:create': async (input: unknown) => {
        const schedule = input as Partial<CreateScheduleInput> & Pick<Schedule, 'source'> | null;
        if (!schedule || typeof schedule !== 'object' || schedule.source === 'project' || !schedule.notify?.desktop)
          return local['maker:schedule:create'](input);
        return local['maker:schedule:create']({
          ...schedule, notify: { ...schedule.notify, desktop: supportsScheduleDesktopNotification },
        });
      },
    };
  };
  const localOperations = localOperationsFor(false);
  const localWriteOperations = localOperationsFor(true);
  const operations = {
    ...sharedOperations,
    'maker:schedule:create': async (input: unknown) => {
      assertPublicScheduleSource(input, false);
      return sharedOperations['maker:schedule:create'](input);
    },
    'maker:schedule:update': async (id: unknown, patch: unknown, expected?: unknown) => {
      assertPublicScheduleSource(patch, true);
      return sharedOperations['maker:schedule:update'](id, patch, expected);
    },
  };

  const taskMoveWrite = createWithScheduler(true);
  const taskMoveBindings = {
    async restore(input: CreateScheduleInput, move: Parameters<Scheduler['restoreMovedSchedule']>[1], check: () => void) {
      check();
      const notify = input.notify?.desktop ? { ...input.notify, desktop: supportsScheduleDesktopNotification } : input.notify;
      const saved = await createSchedule({
        withScheduler: taskMoveWrite, isRemoteInvoke: () => false, captureRequestGuard: () => check, hookPathDeps: hookScript,
      }, { ...input, notify }, move);
      check();
      return saved;
    },
    async settle(id: string, decide: (current: Schedule | null) => 'delete' | 'pause' | 'keep', check: () => void) {
      check();
      const settled = await settleMovedSchedule(taskMoveWrite, {
        broadcast: ports.publish, warn: message => ports.logger.warn?.(message),
      }, id, current => { check(); return decide(current); });
      check();
      return settled;
    },
  };

  return {
    operations,
    taskMoveBindings,
    prFollow: { storage: host.getScheduleStorageIfInitialized, canPrecheckBusyPrWatch: host.canPrecheckBusyPrWatch },
    skipWebhookBacklog: (scheduleId: string) => createWithScheduler(true)(async ({ storage, broadcast }) => {
      const id = 'webhook-backlog:' + scheduleId;
      if (await storage.updateRun(id, {})) return;
      const now = Date.now();
      await storage.insertRun({
        id, scheduleId, firedAt: now, finishedAt: now, readAt: now, status: 'skipped', triggerSource: 'webhook',
        resultText: i18n.t('scheduler.webhook.skippedBacklog'),
      });
      broadcast?.({ type: 'skipped', scheduleId, runId: id, sessionId: '' });
    }),
    createFromTemplate(raw: unknown, authority: TemplateAuthority) {
      const scheduler = host.getSchedulerIfInitialized();
      const hold = ports.profileHoldGeneration?.();
      const check = () => {
        authority.check();
        assertActive();
        if (!scheduler || scheduler !== host.getSchedulerIfInitialized() || ports.profileHoldGeneration?.() !== hold)
          throwIpcError('PRECONDITION_FAILED', 'Scheduler authority changed');
      };
      return createFromScheduleTemplate(raw, { check, deliver: authority.deliver },
        {
          projects: listRegisteredProjectPaths, session: getSessionRowSnapshotStrict,
          projectIdentity: dir => readAtResourceRootGrants([dir]).find(grant => !grant.attachmentScope)?.root,
        }, createWithScheduler(true), supportsScheduleDesktopNotification);
    },
    localOperations,
    localWriteOperations,
    supportsProjectAutomation(): boolean {
      return !!projects && !stopping && !ports.profileHold() && host.getSchedulerIfInitialized() !== null;
    },
    deleteCompanionProjectSchedules(...args: Parameters<ReturnType<typeof host.getProjectAutomationLoader>['deleteProjectSchedules']>) {
      assertActive();
      return host.getProjectAutomationLoader().deleteProjectSchedules(...args);
    },
    migrateCompanionProjectSchedules(...args: Parameters<ReturnType<typeof host.getProjectAutomationLoader>['migrateProjectSchedules']>) {
      assertActive();
      return host.getProjectAutomationLoader().migrateProjectSchedules(...args);
    },
    async assertCompanionProjectSchedulesMovable(dir: string) {
      assertActive();
      const key = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
      for (const schedule of await host.getScheduleStorage().list()) {
        if (!schedule.workingDir || key(schedule.workingDir) !== key(dir)) continue;
        if (!projects && schedule.source === 'project')
          throwIpcError('INVALID_PARAMS', unsupportedScheduleMessage('project automations'));
        assertSupportedSchedule(schedule);
      }
      assertActive();
    },
    companionAutomationLoader() {
      const loader = host.getProjectAutomationLoader();
      return {
        loadProjectSchedules: loader.loadProjectSchedules.bind(loader),
        upsertSchedule: (...args: Parameters<typeof loader.upsertSchedule>) =>
          importingCompanionAutomation.run(true, () => loader.upsertSchedule(...args)),
        removeSchedule: (...args: Parameters<typeof loader.removeSchedule>) =>
          importingCompanionAutomation.run(true, () => loader.removeSchedule(...args)),
      };
    },
    companionAutomationScheduler() {
      const scheduler = getScheduler();
      return {
        list: scheduler.list.bind(scheduler),
        pause: (id: string) => importingCompanionAutomation.run(true, () => scheduler.pause(id)),
        resume: (id: string) => importingCompanionAutomation.run(true, () => scheduler.resume(id)),
      };
    },
    getSchedulerIfInitialized() {
      if (stopping || ports.profileHold()) return null;
      return host.getSchedulerIfInitialized();
    },
    mcp: {
      getScheduler, listModels, supportsScheduleDesktopNotification, hookScript,
      ...(ports.provisionDedicatedSession ? { provisionDedicatedSession: ports.provisionDedicatedSession } : {}),
      ...(ports.pluginEventSources ? { pluginEventSources: ports.pluginEventSources } : {}),
      ...(ports.webhookStatus ? { webhookStatus: ports.webhookStatus } : {}),
    } satisfies
      Pick<SchedulerMcpDeps, 'getScheduler' | 'listModels' | 'supportsScheduleDesktopNotification' | 'hookScript' | 'provisionDedicatedSession' | 'pluginEventSources' | 'webhookStatus'>,
    resumeInterruptedScheduleRun(sessionId: string, enqueuePrompt: Parameters<typeof host.resumeInterruptedScheduleRun>[1]) {
      if (stopping || !host.getSchedulerIfInitialized()) return null;
      assertActive();
      return host.resumeInterruptedScheduleRun(sessionId, enqueuePrompt);
    },
    async start(deps: Omit<SchedulerHostStartDeps, 'logger'>) {
      if (stopping && residentSupervisor) await host.resetScheduler({ interrupted: true });
      stopping = false;
      try {
        return await host.startScheduler({
          resolvePluginSkillProjection: ports.resolvePluginSkillProjection,
          ...(ports.pluginCheck ? {
            screenControlPoint: createSchedulePluginCheck(ports.pluginCheck, () => fireProviders.getStore()?.signal),
            resolvePreRunPlugin: ports.pluginCheck.resolve,
          } : {}),
          ...deps,
          logger: ports.logger,
        });
      } catch (error) {
        stopping = true;
        throw error;
      }
    },
    async holdResidents() {
      await residentSupervisor?.shutdown(2_000);
    },
    async resumeResidents() {
      const scheduler = host.getSchedulerIfInitialized();
      const previous = residentSupervisor;
      if (!scheduler || !previous || !createResidentSupervisor || stopping || ports.profileHold()) return;
      await previous.shutdown(2_000);
      if (residentSupervisor !== previous || stopping || ports.profileHold()) return;
      const supervisor = createResidentSupervisor();
      residentSupervisor = supervisor;
      const schedules = await scheduler.list();
      if (residentSupervisor !== supervisor || stopping || ports.profileHold()) return;
      await Promise.all(schedules.filter(schedule => schedule.status === 'active' && schedule.lifecycle === 'resident' &&
        (schedule.source !== 'project' || !!projects) && !scheduleUnavailableMessage(schedule, !!ports.agentLocation, !!ports.automationAccount))
        .map(async schedule => {
          if (residentSupervisor !== supervisor || stopping || ports.profileHold()) return;
          await supervisor.ensure({ schedule, config: resolveResidentConfig(schedule.residentConfig), signal: new AbortController().signal })
            .catch(error => ports.logger.warn?.('[scheduler-host] resident resume failed', { error: String(error) }));
        }));
    },
    flushPendingNotifications() {
      if (stopping || ports.profileHold() || !activeNotifier) return Promise.resolve();
      return activeNotifier.flushPending();
    },
    beginStop() { stopping = true; },
    onStarted(listener: () => void) {
      startedListeners.add(listener);
      return () => { startedListeners.delete(listener); };
    },
    maintenanceActiveCount: () => host.getSchedulerIfInitialized()?.listInflightRunIds().length ?? null,
    hasInflightRunForSession: (sessionId: string, excludeRunId?: string) =>
      hasInflightRunForSession(sessionId, excludeRunId),
    hasRunningRuns(): Promise<boolean> {
      return readUpdateRelaunchScheduleBusy(host.getScheduleStorageIfInitialized());
    },
    async stop() {
      stopping = true;
      await host.resetScheduler({ interrupted: true });
      residentSupervisor = null;
      createResidentSupervisor = null;
    },
    capabilities() {
      const ready = !stopping && host.getSchedulerIfInitialized() !== null;
      return {
        supportsRemoteScheduleDirectoryCheck: ready,
        supportsScheduleModelSelection: ready,
        supportsScheduleAgentDeviceSelection: ready && !!ports.agentLocation,
        supportsScheduleLocalModelSelection: ready,
        supportsScheduleModelGroup: ready,
        supportsScheduleGroupDelivery: ready,
        supportsSchedulePluginEventTrigger: ready,
        supportsScheduleWebhookMaxRuns: ready,
        supportsScheduleDesktopNotification,
      };
    },
  };
}
