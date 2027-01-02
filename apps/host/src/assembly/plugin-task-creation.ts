import { captureDomainAdmission } from './domain-admission.js';
import type { SharedWiringServices } from './wiring/services.js';
import type { WorktreesServices } from './wiring/worktrees.js';
import { createHostPluginWorktreePorts } from '../plugins/pluginTargetWorktreeCore.js';
import type { HostAssemblySources } from './context.js';
import { bindRetiredTaskWriter } from './plugin-task-writer.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostPluginTaskExecutionPorts } from '../plugins/pluginTaskCreationCore.js';
import type { HostOrca } from '../agent/orca.js';
import { createHostPluginTaskDefaultRoutePorts } from '../plugins/pluginTaskDefaultRouteCore.js';
import { getHostNewMakerDefaultsByVendor } from '../agent/remote-draft-preferences.js';
import type { HostAuxiliaryModels } from '../agent/auxiliary-models.js';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { getSelectedNewMakerRoute } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { buildLocalProviderRoutingContext } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';

type PluginTaskRuntime = Partial<Pick<Awaited<ReturnType<typeof createHostPluginRuntime>>,
  'profileDir' | 'getGhostReadOnly' | 'bindTaskExecutionPorts' | 'taskEvents'>>;

interface TaskCreationServices extends Partial<Pick<SharedWiringServices,
  'profileDir' | 'admission' | 'agentGraph' | 'targetedConfirmations' | 'eventHub' | 'listProviders' | 'currentGateway' | 'runtime'>>,
  Partial<Pick<WorktreesServices, 'getWorktreeLifecycle'>> {
  hostAuxiliaryModels?: Partial<Pick<HostAuxiliaryModels, 'chain' | 'reportPluginTaskAuxiliaryFallback'>>;
  hostAutoTitle?: HostAssemblySources['titlePrompt'] & {
    schedulePluginTaskTitle?(sessionId: string, text: string, agentKind: unknown): void;
  };
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  confirmTimeoutMs?: number;
  inputQueue: Record<string, (id: string) => unknown> & {
    profileHoldGeneration?(): number;
    pluginTaskQueue?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['queue'];
    bindPluginTaskLifecycle?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['bind'];
    onSilentStopSettled?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['onSilentStopSettled'];
  };
}

type PluginTeamOrca = Pick<HostOrca, 'startPluginTeam' | 'archivePluginWorker' | 'readPluginWorkspace' | 'getWorkerFlowStatus' | 'readSettings'>;

export function bindPluginTaskCreation(
  services: TaskCreationServices,
  input: {
    plugins(): PluginTaskRuntime | null;
    current(): boolean;
    sessionCreated(id: string): void;
    members?: { getOrca?(): PluginTeamOrca | null | undefined };
  },
) {
  const runtime = input.plugins();
  if (!runtime?.bindTaskExecutionPorts) return;
  const { inputQueue, taskWriteAdmission, admission, profileDir } = services;
  if (!admission || !profileDir || runtime.profileDir !== profileDir) return;
  let assertExclusive: () => void;
  try { assertExclusive = captureDomainAdmission(profileDir, admission); }
  catch { return; }
  if (typeof inputQueue?.isTurnRunning !== 'function' || typeof inputQueue.isTurnRecovering !== 'function'
    || typeof inputQueue.hasPendingQueuedWork !== 'function') return;
  const taskQueue = inputQueue.pluginTaskQueue;
  const bind = inputQueue.bindPluginTaskLifecycle;
  const plugin = runtime.getGhostReadOnly;
  const generation = inputQueue.profileHoldGeneration;
  const eventHub = services.eventHub;
  let original: typeof services.targetedConfirmations;
  const confirmations = () => {
    const controller = services.targetedConfirmations;
    if (!controller?.assertEndorsed || original && controller !== original) throw new Error('PERMISSION_DENIED');
    original = controller;
    return controller;
  };
  const graph = services.agentGraph;
  const taskPermissions = graph && plugin && eventHub && services.profileDir && typeof generation === 'function'
    ? bindRetiredTaskWriter({
        profileDir: services.profileDir,
        current: () => input.current() && input.plugins() === runtime && services.inputQueue === inputQueue
          && services.taskWriteAdmission === taskWriteAdmission && services.eventHub === eventHub
          && services.agentGraph === graph && (!original || original === services.targetedConfirmations)
          && inputQueue.profileHoldGeneration === generation,
        admission: () => services.admission ?? null,
        owner: () => services.taskWriteAdmission.readOwnerStamp(),
        profileHoldGeneration: () => generation.call(inputQueue),
        assertWritable: () => services.taskWriteAdmission.assertWritable(),
        ...(services.confirmTimeoutMs !== undefined ? { confirmTimeoutMs: services.confirmTimeoutMs } : {}),
        confirmations: {
          captureDocument: (...args) => confirmations().captureDocument(...args),
          confirmDocument: (...args) => confirmations().confirmDocument(...args),
          canSelectMainPromptDocument: () => typeof services.targetedConfirmations?.selectMainPromptDocument === 'function',
          selectMainPromptDocument: () => confirmations().selectMainPromptDocument?.() ?? null,
          assertEndorsed(registration) {
            const controller = original ?? confirmations();
            if (!controller.assertEndorsed) throw new Error('PERMISSION_DENIED');
            controller.assertEndorsed(registration);
          },
        },
        plugin: id => plugin(id),
        session: id => graph.maker.getSession(id) ?? undefined,
        watchStart: (id, invalidate) => graph.maker.on(event => {
          if (event.type === 'session:created' && event.session.id === id) invalidate();
        }),
        publish: (sessionId, permissionMode) => eventHub.publish({
          type: 'session_changed', action: 'update', sessionId, patch: { permissionMode },
          ownerStamp: services.taskWriteAdmission.readOwnerStamp(),
        }),
      })
    : undefined;
  const ownerChanged = () => new PluginTaskError('PERMISSION_DENIED', 'Plugin task owner changed');
  const liveGraph = () => {
    if (!services.agentGraph || services.agentGraph !== graph) throw ownerChanged();
    return services.agentGraph;
  };
  const { listProviders, currentGateway, hostAuxiliaryModels: auxiliary, hostAutoTitle: titles } = services;
  const providerRuntime = services.runtime;
  const defaultRoute = graph && listProviders && currentGateway && providerRuntime && auxiliary?.chain
    ? createHostPluginTaskDefaultRoutePorts({
        captureOwner: () => captureHostTaskWriteAdmission(taskWriteAdmission),
        async readNewTaskRoute() {
          const scope = activeOwnerScopeKey();
          await getHostNewMakerDefaultsByVendor();
          if (activeOwnerScopeKey() !== scope) throw ownerChanged();
          return getSelectedNewMakerRoute(scope);
        },
        readCurrentNewTaskRoute: () => getSelectedNewMakerRoute(activeOwnerScopeKey()),
        availableAgents: () => liveGraph().agents,
        availableModels: agent => liveGraph().maker.getCapabilities(agent).availableModels,
        readProviderRouting: async () => buildLocalProviderRoutingContext(
          (await listProviders({ gateway: currentGateway(), ownerId: providerRuntime.owner })).providers),
        hasCindyAiApiKey: () => currentGateway() !== null,
        auxiliaryModels: () => auxiliary.chain!.parsedAuxiliaryModelRefs(auxiliary.chain!.getEffectiveAuxiliaryModelRefs()),
        reportAuxiliaryFallback: route => auxiliary.reportPluginTaskAuxiliaryFallback?.(route),
      })
    : undefined;
  const readOrca = input.members?.getOrca;
  const requireOrca = (): PluginTeamOrca => {
    if (!input.current() || input.plugins() !== runtime) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task owner changed');
    }
    const orca = readOrca?.();
    if (!orca) throw new PluginTaskError('HOST_NOT_READY', 'Collaboration runtime is unavailable', true);
    return orca;
  };
  const team = readOrca ? {
    available: () => input.current() && input.plugins() === runtime && Boolean(readOrca()),
    startPluginTeam: (leadSessionId: string, workerPermissionMode?: Parameters<PluginTeamOrca['startPluginTeam']>[1], assertCurrent?: (activationStarted?: boolean) => Promise<void>) =>
      requireOrca().startPluginTeam(leadSessionId, workerPermissionMode, assertCurrent),
    archivePluginWorker: (params: Parameters<PluginTeamOrca['archivePluginWorker']>[0]) =>
      requireOrca().archivePluginWorker(params),
    readWorkspace: (leadSessionId: string, options?: { includeArchived?: boolean }) =>
      requireOrca().readPluginWorkspace(leadSessionId, options),
    getWorkerFlowStatus: (sessionId: string) =>
      requireOrca().getWorkerFlowStatus(sessionId),
    readCollaborationSettings: () =>
      requireOrca().readSettings(),
  } : undefined;
  runtime.bindTaskExecutionPorts({
    taskPermissions,
    ...(team ? { team } : {}),
    ...(services.getWorktreeLifecycle ? {
      worktrees: createHostPluginWorktreePorts(services.getWorktreeLifecycle, () => taskWriteAdmission.readOwnerStamp()),
    } : {}),
    ...(defaultRoute ? { defaultRoute } : {}),
    ...(graph && titles?.schedulePluginTaskTitle ? {
      scheduleAutoTitle(taskId: string, text: string, assertCurrent: () => void) {
        const admit = captureHostTaskWriteAdmission(taskWriteAdmission);
        void liveGraph().maker.getSessionMeta(taskId).then(meta => {
          admit();
          assertCurrent();
          if (meta) titles.schedulePluginTaskTitle!(taskId, text, meta.agentKind);
        }).catch(() => undefined);
      },
    } : {}),
    tasks: typeof taskQueue === 'function' && typeof bind === 'function' ? {
      queue: taskQueue, bind,
      idle: id => inputQueue.hasPendingQueuedWork(id) === false && inputQueue.isTurnRecovering(id) === false
        && inputQueue.isTurnRunning(id) === false,
      readyForInput: id => inputQueue.hasDispatchableQueuedWork?.(id) === false && inputQueue.isTurnRecovering(id) === false
        && inputQueue.isTurnRunning(id) === false,
      async drain(id) { await inputQueue.drainHistory(id); },
      ...(typeof inputQueue.onSilentStopSettled === 'function' ? {
        onSilentStopSettled: (id: string, settled: (sessionId: string, reason: string) => void) =>
          inputQueue.onSilentStopSettled!(id, settled),
      } : {}),
    } : undefined,
    capture() {
      const admit = captureHostTaskWriteAdmission(taskWriteAdmission);
      return newId => {
        try {
          assertExclusive();
          if (services.admission !== admission || services.profileDir !== profileDir || runtime.profileDir !== profileDir
            || !input.current() || input.plugins() !== runtime || services.inputQueue !== inputQueue
            || services.taskWriteAdmission !== taskWriteAdmission) throw new Error('Plugin runtime retired');
          admit();
        } catch {
          throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task owner changed');
        }
        if (newId && (inputQueue.isTurnRunning(newId) !== false || inputQueue.isTurnRecovering(newId) !== false
          || inputQueue.hasPendingQueuedWork(newId) !== false)) {
          throw new PluginTaskError('TASK_BUSY', 'Task has existing input', true);
        }
      };
    },
    sessionCreated(id, hidden) {
      runtime.taskEvents?.sessionCreated({ sessionId: id });
      if (!hidden) input.sessionCreated(id);
    },
    ...(eventHub ? {
      sessionPatched: (sessionId: string, patch: Record<string, unknown>) => eventHub.publish({
        type: 'session_changed', action: 'update', sessionId, patch,
        ownerStamp: services.taskWriteAdmission.readOwnerStamp(),
      }),
    } : {}),
  });
}
