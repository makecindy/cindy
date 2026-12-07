import { scheduledFeishuTarget } from '../../../desktop/src/main/scheduler-host/feishuDelivery.js';
import {
  authorizeSavedCindyGroupSchedule,
  beginScheduledCindyGroupDelivery,
  scheduledCindyGroupTarget,
} from '../../../desktop/src/main/scheduler-host/cindyGroupDelivery.js';
import type { GroupChatAgentService } from '../../../desktop/src/main/maker-ipc/chatServerAgentTools.js';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import { formatScheduleUnsupportedMessage } from '@cindy/maker-shared/schedule-errors';
import type { SchedulerMcpDeps } from '@cindy/mcps';
import type { CreateScheduleInput, Schedule, ScheduleRunner, SchedulerEvent } from '@cindy/maker-scheduler';
import { createSchedulerHost, type SchedulerHostStartDeps } from '../../../desktop/src/main/scheduler-host/index.js';
import { MakerScheduleRunner, ScheduledFireDeferredError, type SchedulerRunnerRuntime } from '../../../desktop/src/main/scheduler-host/runner.js';
import { ScriptScheduleRunner, type ScriptCapabilityBroker } from '../../../desktop/src/main/scheduler-host/script-runner.js';
import { assertPreRunHookCommandSyntax } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { stabilizeHookCommand, type PluginSkillProjectionRemapTarget } from '../../../desktop/src/main/scheduler-host/hookCommandCore.js';
import { isManagedScheduledTarget, createScheduledTargetRestorer } from '../../../desktop/src/main/scheduler-host/restore-target.js';
import { withQuietRunArchive } from '../../../desktop/src/main/scheduler-host/quietRunArchive.js';
import { ownTeammateProjectPrimaryModel, ownTeammateProjectState, readOwnTeammateProject } from '../../../desktop/src/main/scheduler-host/ownTeammateProject.js';
import { resolveTeammateScheduleModel } from '../../../desktop/src/main/scheduler-host/teammateScheduleModel.js';
import { withTeammateHomeGuard, type TeammateProjectHomeCheck } from '../../../desktop/src/main/scheduler-host/teammateHomeGuard.js';
import { FeishuScheduleStorage as DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/feishuScheduleStorage.js';
import { projectForNewTask } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { createScheduleGroupDeliveryWindowOperations, createScheduleOperations, rewrapSchedulerError, subscribeSchedulerEvents, type ScheduleServices } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { resolveSessionRuntimeAxes } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import { resolveScheduledModelSelection, type ScheduledModelSelection } from '../../../desktop/src/main/maker-ipc/scheduledModelSelection.js';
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
  runWithScheduleWriteGuard,
  createScheduleBackgroundInterval,
  throwIfScheduleCallAborted,
  waitForSchedulerReady,
} from './scheduler-call-context.js';
import { getHostNewTaskDraftSelection } from './remote-draft-preferences.js';
import { createHostQuietRunArchive } from './scheduler-quiet-archive.js';
import { acquireSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { buildHostScheduleHookEnv } from './scheduler-environment.js';
import { resolveScheduledWorkingDir, releaseCancelledScheduledWorktree } from './scheduler-worktree.js';

import type { createHostScheduleAgentLocation } from './scheduler-agent-location.js';

type ApplyPiModelSelection = NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['applyPiModelSelectionUnderLock']>;

type TaskPorts = Pick<SchedulerRunnerRuntime,
  'createMessage' | 'rewindPersistedUserMessageAfterClear' | 'touchUserSendInDb' | 'wireSessionToIpc'
  | 'isSessionInTurn' | 'noteSilentStopUserSend' | 'onSilentStopSettled' | 'agentHandoffPending'>;

export interface HostSchedulerPorts extends TaskPorts {
  profileHold(): ProfileHold | null;
  agentLocation?: ReturnType<typeof createHostScheduleAgentLocation>;
  listProviders(): Promise<ProviderView[]>;
  agents(): readonly AgentKind[];
  bootstrapSession: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['bootstrapSession']>;
  onSessionCreated(sessionId: string): void;
  broadcastSessionPatched: ConstructorParameters<typeof DrizzleScheduleStorage>[1];
  publish(event: SchedulerEvent): void;
  logger: SchedulerHostStartDeps['logger'];
  quietArchive: Omit<Parameters<typeof createHostQuietRunArchive>[0], 'assertOwner'>;
  schedulerQueue(): NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['schedulerQueue']>;
  modelGroupStart: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['modelGroupStart']>;
  applyPiModelSelectionUnderLock(assertWritable: () => void, ...args: Parameters<ApplyPiModelSelection>): ReturnType<ApplyPiModelSelection>;
  readAutoReviewHistory: NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['readAutoReviewHistory']>;
  prepareBoundTaskForSend?(sessionId: string, options: {
    signal?: AbortSignal; modelOverride: boolean; assertCurrent(): void;
  }): Promise<void>;
  recoverBoundModelGroup?(sessionId: string, modelGroupId: string, options: {
    signal?: AbortSignal; assertCurrent(): void;
  }): Promise<boolean>;
  scriptBroker: ScriptCapabilityBroker;
  restoreArchivedSessionForSend: Parameters<typeof createScheduledTargetRestorer>[0]['restoreArchivedSessionForSend'];
  /** Project scheduling is available only with the companion owner and model ports. */
  teammateProjects?: {
    readModelChain: Parameters<typeof ownTeammateProjectPrimaryModel>[1];
    captureHome(botId: string): Promise<{ assertCurrent(): void } | 'elsewhere' | null>;
  };
  /** Optional dedicated-session provisioning callback for `schedule_create({ dedicatedSession })`. */
  provisionDedicatedSession?: SchedulerMcpDeps['provisionDedicatedSession'];
  /** Tests use a short bound; the production controller waits at most 30 seconds. */
  readyWaitMs?: number;
  /** Active owner's plugin skill projection target (`<approvalStateRoot>/agent-skills/skills` + confirmed registry lookup). */
  resolvePluginSkillProjection?: () => PluginSkillProjectionRemapTarget | undefined;
  /** Group chat service for Cindy group scheduled delivery. */
  getGroupChatService?: () => GroupChatAgentService | null | undefined;
  listScheduleGroupRooms?: Parameters<typeof createScheduleGroupDeliveryWindowOperations>[0]['listRooms'];
}

const unsupportedScheduleMessage = (feature: string) => `This Host does not yet support ${feature} in scheduled tasks.`;
const unsupported = (feature: string): never =>
  throwIpcError('UNSUPPORTED_CAPABILITY', unsupportedScheduleMessage(feature));
// Older Desktop has no capability flag, so omission must retain its desktop default.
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
  'preRunPlugin' | 'primaryHostKey' | 'prTrigger' | 'webhookTrigger' | 'notify'> & Pick<Schedule, 'source'>, supportsAgentLocation: boolean): string | undefined {
  if ((schedule.agentDeviceId || schedule.modelAgentDeviceId) && (!supportsAgentLocation || (schedule.source ?? 'user') !== 'user'))
    return formatScheduleUnsupportedMessage('agent-location');
  if (schedule.agentKind === 'acp' || schedule.modelAgentKind === 'acp') return unsupportedScheduleMessage('plugin engines');
  // A persistent schedule will acquire a bound task on its first run. Reject
  // the temporary model scope up front, including before that binding exists.
  if ((schedule.targetSessionId || schedule.persistentSession) && schedule.modelAgentKind)
    return formatScheduleUnsupportedMessage('bound-model-selection');
  if (schedule.scriptConfig?.capabilities.some(capability =>
    capability === 'sessions.dispatch' || capability === 'settings.read' || capability === 'usage.read'))
    return unsupportedScheduleMessage('Desktop-only script capabilities');
  if (schedule.preRunPlugin || schedule.primaryHostKey) return unsupportedScheduleMessage('plugin-owned tasks');
  if (schedule.prTrigger || schedule.webhookTrigger || schedule.source === 'bot')
    return unsupportedScheduleMessage('event triggers or teammate routines');
  if (schedule.source !== 'project' && schedule.notify?.desktop) return formatScheduleUnsupportedMessage('desktop-notifications');
  if (schedule.notify?.feishu || schedule.notify?.wecomGroup) return unsupportedScheduleMessage('notifications');
}

/** The Node composition of the same scheduler, SQLite storage, runner and invoke handlers as Desktop. */
export function createHostScheduler(ports: HostSchedulerPorts) {
  let stopping = true;
  const projects = ports.teammateProjects;
  const importingCompanionAutomation = new AsyncLocalStorage<boolean>();
  const fireProviders = new AsyncLocalStorage<{ views?: Promise<ProviderView[]> }>();
  const listProvidersForFire = () => {
    const scope = fireProviders.getStore();
    if (!scope) return ports.listProviders();
    return scope.views ??= ports.listProviders();
  };
  let isRunSilenced = (_runId: string): boolean => false;
  let isRunQuietFailure = (_runId: string): boolean => false;
  class ProfileHeldBeforeSession extends ScheduledFireDeferredError {}
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const { terminalErrorText } = createTurnRetryNotices(
    createImText(i18n.t, i18n.tCount),
    () => i18n.getResolvedMainLocale(),
  );
  const restoreScheduledTarget = createScheduledTargetRestorer({
    getSessionRowSnapshotStrict,
    restoreArchivedSessionForSend: ports.restoreArchivedSessionForSend,
    // The Host does not have Desktop's managed-worktree recovery. Existing
    // directories are usable; a missing managed worktree fails closed.
    async getManagedWorktreeReadinessForSession(_id, workingDir) {
      try { return (await fs.stat(workingDir)).isDirectory() ? 'ready' : 'retry'; }
      catch { return 'retry'; }
    },
  });
  const assertActive = () => {
    if (stopping) throwIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready');
    const held = ports.profileHold();
    if (held) throw holdError(held);
  };
  function assertSupportedSchedule(schedule: Parameters<typeof scheduleUnavailableMessage>[0]) {
    const message = scheduleUnavailableMessage(schedule, !!ports.agentLocation);
    if (message) throwIpcError('INVALID_PARAMS', message);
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
      fire(schedule, ctx) {
        if (schedule.source !== 'project') return runner.fire(schedule, ctx);
        // Rows saved by an older Host may still carry the portable desktop
        // flag. Mask delivery on that device even before the next reconcile.
        const local = schedule.notify.desktop
          ? { ...schedule, notify: { ...schedule.notify, desktop: false } }
          : schedule;
        return guarded.fire(local, ctx);
      },
    };
  }
  const host = createSchedulerHost({
    createStorage(db) {
      const assertOwner = captureScheduledOwnerGuard();
      // Request-scoped writes (Host IPC) re-check owner, disconnect and profile
      // hold at the real statement boundary. A fire whose run row is already
      // durable detaches from the request and follows main's lifecycle semantics.
      const storage = new DrizzleScheduleStorage(
        () => guardDrizzleWriteSession(db(), assertScheduleWriteAdmitted),
        (...args) => {
          try { assertOwner(); } catch { return; }
          ports.broadcastSessionPatched(...args);
        },
        undefined,
        assertScheduleWriteAdmitted,
        // The Feishu grant ledger is written beside the database, so the delete's
        // file cleanup rechecks owner, disconnect and hold even after the SQL row
        // is gone. A refused cleanup is finished by the bounded orphan sweep.
        () => {
          assertOwner();
          assertScheduleFileCleanupAdmitted();
          const held = ports.profileHold();
          if (held) throw holdError(held);
        },
      );
      // Durable acceptance: from here the run is a background lifecycle, so a
      // caller disconnect no longer cancels its remaining writes.
      const insertRun = storage.insertRun.bind(storage);
      storage.insertRun = async run => {
        const stored = await insertRun(run);
        noteScheduledRunPersisted();
        return stored;
      };
      return storage;
    },
    // Pause/delete check admission before writing anything; the paused decision is
    // persisted under the request's own guard before any run is cancelled.
    assertMutationAdmitted() {
      assertScheduleWriteAdmitted();
    },
    // Once that decision is durable, settling the cancelled runs belongs to the
    // plan: a disconnect or hold must not split the decision from the stop.
    noteMutationCommitted() {
      noteScheduleMutationAccepted();
    },
    createRunners(deps) {
      const assertOwner = captureScheduledOwnerGuard();
      const assertFireWritable = () => {
        assertOwner();
        if (ports.profileHold()) throw new ProfileHeldBeforeSession();
      };
      // Run history and Device Link events are emitted by the engine. System and IM
      // notification delivery is wired separately from the scheduler runtime.
      const notifier = { async notify() {} };
      return {
        notifier,
        promptRunner: new MakerScheduleRunner({
          ...deps,
          hookEnv: buildHostScheduleHookEnv,
          modelGroupStart: ports.modelGroupStart,
          ...(ports.recoverBoundModelGroup ? {
            recoverBoundModelGroup: (sessionId: string, modelGroupId: string, signal?: AbortSignal) => {
              assertFireWritable();
              return ports.recoverBoundModelGroup!(sessionId, modelGroupId, { signal, assertCurrent: assertFireWritable });
            },
          } : {}),
          async applyPiModelSelectionUnderLock(...args) {
            assertFireWritable();
            const result = await ports.applyPiModelSelectionUnderLock(assertFireWritable, ...args);
            assertFireWritable();
            return result;
          },
          readAutoReviewHistory: ports.readAutoReviewHistory,
          async acquirePendingAgentSwitch(sessionId, signal, selection, scheduledModelOverride) {
            if (selection) {
              throw new Error('Bound scheduled model selection must be rejected before saving');
            }
            assertFireWritable();
            const release = await acquireSendToSessionLock(sessionId, undefined, () => 'scheduler:bound-send', signal);
            try {
              assertFireWritable();
              await ports.prepareBoundTaskForSend?.(sessionId, {
                signal, modelOverride: scheduledModelOverride === true, assertCurrent: assertFireWritable,
              });
              assertFireWritable();
              return release;
            } catch (error) {
              release();
              throw error;
            }
          },
          // Profile release rebuilds the input runtime. A later fire must not
          // retain the coordinator or callback registry from before the hold.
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
          bootstrapSession: (...args) => {
            if (ports.profileHold()) throw new ProfileHeldBeforeSession();
            return ports.bootstrapSession(...args);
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
            const draft = model?.trim() ? null : await getHostNewTaskDraftSelection(agent);
            assertOwner();
            return resolveDefaultScheduleRouteFromProviders(views, () => draft, agent, provider, model);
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
            // This launcher masks desktop notifications during fire. Authorize against the persisted setting.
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
              advancePersistentBinding: delivery.advancePersistentBinding,
            };
          },
          terminalErrorText,
          billingWaitMessage: () => i18n.t('scheduler.billingWait'),
          remotePiNotFoundHint: () => i18n.t('scheduler.remotePiNotFoundHint'),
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
          resolveWorkingDir: resolveScheduledWorkingDir,
          releaseWorktree: releaseCancelledScheduledWorktree,
          isManagedScheduledTarget,
          restoreScheduledTarget,
          // A desktop's move fence outlives the desktop: the copy it moved away stays read-only here.
          taskMoveBlock: (sessionId) => {
            const moved = readTaskMoveStateSafely(sessionId);
            return moved ? { state: moved.state, message: taskMoveInputMessage(moved) } : null;
          },
        }),
        scriptRunner: new ScriptScheduleRunner({
          ...deps, broker: ports.scriptBroker, notifier, hookEnv: buildHostScheduleHookEnv,
        }, { isManagedScheduledTarget, restoreScheduledTarget }),
      };
    },
    isPassive: () => false,
    createBackgroundInterval: createScheduleBackgroundInterval,
    canTick: () => !stopping && !ports.profileHold(),
    wrapRunner: runner => {
      const assertOwner = captureScheduledOwnerGuard();
      const guarded = guardTeammateProject(runner);
      return withQuietRunArchive({
        async fire(schedule, ctx) {
          return fireProviders.run({}, async () => {
            if (ports.profileHold()) return { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'profile-held' };
            try { return await guarded.fire(schedule, ctx); }
            catch (error) {
              if (error instanceof ProfileHeldBeforeSession) {
                return { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'profile-held' };
              }
              throw error;
            }
          });
        },
      }, {
        ...createHostQuietRunArchive({
          ...ports.quietArchive,
          assertOwner,
          isProfileHeld: () => Boolean(ports.profileHold()),
          afterDeleteUnused: async id => {
            await releaseCancelledScheduledWorktree(id).catch(error => {
              ports.logger.warn?.('[scheduler-host] release unused scheduled worktree failed (non-fatal)', {
                sessionId: id,
                error: error instanceof Error ? error.message : String(error),
              });
            });
            await ports.quietArchive.afterDeleteUnused?.(id);
          },
        }),
        isRunSilenced: runId => isRunSilenced(runId),
        isRunQuietFailure: runId => isRunQuietFailure(runId),
        warn: (message, meta) => ports.logger.warn?.(message, meta),
      });
    },
    wrapInterruptedRunner: guardTeammateProject,
    canManageAutomaticSchedule: schedule => (schedule.source !== 'project' || !!projects) && !scheduleUnavailableMessage(schedule, !!ports.agentLocation),
    assertScheduleAvailable(schedule) {
      // The shared runner checks availability again after the claim, before
      // bootstrap. A hold at that edge must use the same deferred receipt as a
      // hold observed in bootstrap; CRUD still reports the ordinary hold error.
      if (fireProviders.getStore()) {
        if (stopping) throwIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready');
        if (ports.profileHold()) throw new ProfileHeldBeforeSession();
      } else {
        assertActive();
        if (!projects && schedule.source === 'project' && importingCompanionAutomation.getStore() === true) return;
      }
      // Existing controllers recognize INVALID_PARAMS as a denial before writing.
      if (!projects && schedule.source === 'project')
        throwIpcError('INVALID_PARAMS', unsupportedScheduleMessage('project automations'));
      assertSupportedSchedule(schedule);
    },
    captureFireContext() {
      const assertOwner = captureScheduledOwnerGuard();
      // A profile hold that appears after claim is deferred by the runner,
      // before a task exists. Throwing here would finalize this Once as failed.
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
      async validateScheduleModel(schedule) {
        if (schedule.source !== 'project' || !schedule.workingDir || !schedule.projectConfigId ||
          schedule.model?.trim() || (!schedule.targetSessionId && !schedule.persistentSession)) return;
        // Any inherited route would override the task's selection. Generic
        // edits must enforce the same limit as the project definition writer.
        const assertOwner = captureScheduledOwnerGuard();
        const inherits = await host.getProjectAutomationLoader()
          .followsTeammateModel(schedule.workingDir, schedule.projectConfigId);
        assertOwner();
        assertActive();
        if (inherits) throwIpcError('INVALID_PARAMS', formatScheduleUnsupportedMessage('bound-model-selection'));
      },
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
      ports.publish({ type: 'ready' });
    },
    async beforeReset() {},
  });
  isRunSilenced = runId => host.getSchedulerIfInitialized()?.isRunSilenced(runId) ?? false;
  isRunQuietFailure = runId => host.getSchedulerIfInitialized()?.isRunQuietFailure(runId) ?? false;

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
        // A caller can arrive while this owner's scheduler is starting or stopping.
        // Match Desktop's bounded readiness wait, then return a retryable code. The
        // wait aborts as soon as the IPC client disconnects, so a write cannot land
        // after its window is gone.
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
        // Every persist point inside the operation re-checks this guard, including
        // writes that happen after the operation's own awaits.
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
        // Keep the plain abort marker so the IPC route answers ABORTED (499).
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
  // Local trusted desktop windows (Host IPC route): same operations, Desktop's local
  // semantics. Reads stay available (and write nothing) while a desktop holds the
  // profile; writes re-check the hold after the bounded readiness wait, right before
  // the operation can touch SQLite. Owner and readiness guards are identical to the
  // remote path, which keeps its own assertPublicScheduleSource rule.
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
        ? plan => authorizeSavedCindyGroupSchedule(plan, 'desktop', getService, assertScheduleFileCleanupAdmitted)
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
      // The window's automation form has no desktop-notification control and
      // always sends its Desktop default. Save the routes this Host delivers,
      // as project rows do, instead of refusing the whole automation.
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

  return {
    operations,
    localOperations,
    localWriteOperations,
    supportsProjectAutomation(): boolean {
      return !!projects && !stopping && !ports.profileHold() && host.getSchedulerIfInitialized() !== null;
    },
    deleteCompanionProjectSchedules(...args: Parameters<ReturnType<typeof host.getProjectAutomationLoader>['deleteProjectSchedules']>) {
      assertActive();
      return host.getProjectAutomationLoader().deleteProjectSchedules(...args);
    },
    companionAutomationLoader() {
      const loader = host.getProjectAutomationLoader();
      return {
        loadProjectSchedules: loader.loadProjectSchedules.bind(loader),
        // Preserve moved teammate project definitions and pause state. The regular
        // Host scheduler's admission still governs running and RPC edits.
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
    mcp: {
      getScheduler, listModels, supportsScheduleDesktopNotification, hookScript,
      ...(ports.provisionDedicatedSession ? { provisionDedicatedSession: ports.provisionDedicatedSession } : {}),
    } satisfies
      Pick<SchedulerMcpDeps, 'getScheduler' | 'listModels' | 'supportsScheduleDesktopNotification' | 'hookScript' | 'provisionDedicatedSession'>,
    resumeInterruptedScheduleRun(sessionId: string, enqueuePrompt: Parameters<typeof host.resumeInterruptedScheduleRun>[1]) {
      if (stopping || !host.getSchedulerIfInitialized()) return null;
      assertActive();
      return host.resumeInterruptedScheduleRun(sessionId, enqueuePrompt);
    },
    start(deps: Omit<SchedulerHostStartDeps, 'logger'>) {
      stopping = false;
      return host.startScheduler({
        resolvePluginSkillProjection: ports.resolvePluginSkillProjection,
        ...deps,
        logger: ports.logger,
      });
    },
    beginStop() { stopping = true; },
    hasRunningRuns(): Promise<boolean> {
      return readUpdateRelaunchScheduleBusy(host.getScheduleStorageIfInitialized());
    },
    async stop() {
      stopping = true;
      await host.resetScheduler({ interrupted: true });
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
        supportsScheduleDesktopNotification,
      };
    },
  };
}
