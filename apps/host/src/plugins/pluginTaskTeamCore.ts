import type { Session } from '@cindy/maker-core';
import { and, eq } from 'drizzle-orm';
import { isGhostCardModelRouteAvailable } from '../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { isGhostPickedDir } from '../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { clampPluginTaskPermissionMode, readPluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { orcaTeams, orcaWorkers, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { isSessionContextWindowBudgetCustomized } from '../../../desktop/src/main/maker-host/session-context-budget-store.js';
import type { CollaborationSettings } from '../../../desktop/src/main/maker-host/collaborationSettingsCore.js';
import type { getOrcaWorkspaceInfoReadOnly } from '../../../desktop/src/main/maker-ipc/orcaDiagnostics.js';
import type { OrcaStartTeamResult } from '../../../desktop/src/main/maker-ipc/orcaLifecycleService.js';
import type { OrcaOkResult } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import { workerCapacitySnapshot } from '../../../desktop/src/main/maker-ipc/orcaWorkerCreationService.js';
import {
  assertPluginTaskWorkerAuthorized,
  assertPluginTeamPlanUnstarted,
  getPluginTaskTeam,
  readPluginWorkerCompletionFromDb,
} from '../../../desktop/src/main/maker-ipc/pluginTaskCore.js';
import {
  assertPluginTaskResult,
  createPluginTaskService,
  PluginTaskError,
} from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import { resolvePluginWorkerDirectory } from '../../../desktop/src/main/maker-ipc/pluginWorkerDirectory.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { OrcaWorkerPermissionMode } from '../../../desktop/src/shared/orca-worker-permission-mode.js';
import type { PluginTaskRequest, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import type { ModelPricingCatalog } from '../../../desktop/src/shared/regionalMoney.js';
import type { PluginTaskQueue } from '../agent/pluginTaskQueueCore.js';
import { pluginTaskDefaultsOf } from './pluginTaskDefaultRouteCore.js';

export interface HostPluginTaskTeamPorts {
  startPluginTeam(
    leadSessionId: string,
    workerPermissionMode?: OrcaWorkerPermissionMode,
    assertCurrent?: (activationStarted?: boolean) => Promise<void>,
  ): Promise<OrcaStartTeamResult>;
  archivePluginWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    beforeArchive: () => Promise<void>;
  }): Promise<OrcaOkResult>;
  readWorkspace(
    leadSessionId: string,
    options?: { includeArchived?: boolean },
  ): Promise<Awaited<ReturnType<typeof getOrcaWorkspaceInfoReadOnly>>>;
  getWorkerFlowStatus(sessionId: string): Promise<{
    isWorking: boolean;
    willQueue: boolean;
    queuedCount: number;
    queuePaused: boolean;
  }>;
  readCollaborationSettings(): CollaborationSettings | Promise<CollaborationSettings>;
  readGatewayPricing?(): Promise<ModelPricingCatalog | null>;
}

type StartTeamRequest = Extract<PluginTaskRequest, { kind: 'startTeam' }>;
type SetTeamPlanRequest = Extract<PluginTaskRequest, { kind: 'setTeamPlan' }>;
type GetTeamRequest = Extract<PluginTaskRequest, { kind: 'getTeam' }>;
type ReleaseWorkerRequest = Extract<PluginTaskRequest, { kind: 'releaseWorker' }>;

interface TeamOperationInput {
  pluginId: string;
  client: DbClient;
  check(): void;
  team: HostPluginTaskTeamPorts;
  getGhost(id: string): InstalledGhost | null;
  getSession(id: string): (Pick<Session, 'isTurnRunning' | 'instanceId' | 'stablePlanModeState'>
    & Partial<Pick<Session, 'stablePermissionModeState' | 'getTurnControlSnapshot'>>) | undefined;
  readSession(id: string): Promise<PluginTaskView | null>;
  readOwnedTask(taskId: string): Promise<PluginTaskView>;
}

function unsupported(): never {
  throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'This task operation is unavailable on this Host');
}

function defaultsOf(getGhost: (id: string) => InstalledGhost | null, pluginId: string) {
  return pluginTaskDefaultsOf(getGhost(pluginId), readPluginTaskConfig(pluginId, { allowMigrate: false }));
}

function teamPlanService(
  input: Pick<TeamOperationInput, 'pluginId' | 'client' | 'check' | 'getGhost' | 'readSession'> & {
    modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
    queue: PluginTaskQueue;
    drain(taskId: string): Promise<void>;
  },
) {
  const { pluginId, client, check } = input;
  return createPluginTaskService({
    store: createPluginTaskStore(client),
    assertCurrent: check,
    assertAuthorized(id) {
      check();
      if (id !== pluginId) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin changed');
    },
    readPermissionMode: () => clampPluginTaskPermissionMode(defaultsOf(input.getGhost, pluginId)?.permissionMode),
    readModelPreference: () => defaultsOf(input.getGhost, pluginId) ?? {},
    async resolveRoute(id, route) {
      check();
      if (id !== pluginId || !route?.providerId || route.modelGroup || route.agentDeviceId || route.agentKind === 'acp') {
        unsupported();
      }
      const valid = await isGhostCardModelRouteAvailable(route, input.modelRouteSources());
      check();
      if (!valid) throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Task route unavailable');
      return route;
    },
    assertTeamPlanUnstarted: taskId => assertPluginTeamPlanUnstarted(taskId, {
      client,
      assertCurrent: check,
      drainPersistQueue: input.drain,
    }),
    createSession: unsupported,
    readSession: input.readSession,
    readLiveSession: () => undefined,
    dispatch: unsupported,
    inspect: taskId => input.queue.inspect(taskId),
    cancel: unsupported,
  });
}

export async function startHostPluginTaskTeam(
  input: TeamOperationInput & { request: StartTeamRequest },
) {
  const { pluginId, request, check, team } = input;
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throw new PluginTaskError('HOST_NOT_READY', 'Task storage unavailable', true);
  check();
  const task = await input.readOwnedTask(request.taskId);
  const configuredDirectory = defaultsOf(input.getGhost, pluginId)?.workingDir;
  const admission = (view: PluginTaskView) =>
    JSON.stringify([view.resolvedConfig, view.permissionMode, view.planModeEnabled, view.workingDir]);
  const expectedAdmission = admission(task);
  const workerPermissionMode = request.workerPermissionMode;
  const assertCoordinator = (view: PluginTaskView) => {
    check();
    const defaults = defaultsOf(input.getGhost, pluginId);
    assertPluginTaskWorkerAuthorized({
      authorized: true,
      configuredPermissionMode: defaults ? clampPluginTaskPermissionMode(defaults.permissionMode) : undefined,
      task: view,
    });
    if (workerPermissionMode !== 'bypassPermissions') return;
    const live = input.getSession(view.taskId);
    if (view.permissionMode !== 'bypassPermissions'
      || (live && live.stablePermissionModeState?.mode !== 'bypassPermissions')) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Full access Workers need a Full access plugin coordinator');
    }
  };
  assertCoordinator(task);
  const result = await team.startPluginTeam(task.taskId, workerPermissionMode, async (activationStarted) => {
    check();
    if (snapshot !== getCurrentDbClientSnapshot()) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
    }
    const fresh = await input.readOwnedTask(request.taskId);
    if (snapshot !== getCurrentDbClientSnapshot()) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
    }
    assertCoordinator(fresh);
    if (configuredDirectory !== defaultsOf(input.getGhost, pluginId)?.workingDir) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Plugin directory authorization changed');
    }
    if ((!activationStarted && fresh.revision !== task.revision) || admission(fresh) !== expectedAdmission) {
      throw new PluginTaskError('STALE_REVISION', 'Task changed during team activation');
    }
  });
  check();
  assertPluginTaskResult(result, 'Collaboration could not be started');
  return result;
}

export async function setHostPluginTaskTeamPlan(
  input: TeamOperationInput & {
    request: SetTeamPlanRequest;
    modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
    queue: PluginTaskQueue;
    drain(taskId: string): Promise<void>;
  },
) {
  const { pluginId, request, check } = input;
  return withSendToSessionLock(request.taskId, async () => {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) throw new PluginTaskError('HOST_NOT_READY', 'Task storage unavailable', true);
    check();
    const task = await input.readOwnedTask(request.taskId);
    const cfg = defaultsOf(input.getGhost, pluginId);
    const assertCurrent = () => {
      check();
      if (snapshot !== getCurrentDbClientSnapshot()
        || cfg?.workingDir !== defaultsOf(input.getGhost, pluginId)?.workingDir) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Plugin directory authorization changed');
      }
    };
    const items = [];
    for (const item of request.plan.items) {
      const workingDir = await resolvePluginWorkerDirectory({
        requested: item.workingDir,
        leadDirectory: task.workingDir,
        configuredDirectory: cfg?.workingDir,
        isPickedDirectory: dir => isGhostPickedDir(pluginId, dir),
        assertCurrent,
      });
      items.push({ ...item, workingDir });
    }
    const current = await input.readOwnedTask(request.taskId);
    assertCurrent();
    if (current.revision !== task.revision) {
      throw new PluginTaskError('STALE_REVISION', 'Task changed during directory validation');
    }
    return teamPlanService({ ...input, check: assertCurrent }).setTeamPlan(pluginId, request.taskId, { ...request.plan, items });
  });
}

export async function getHostPluginTaskTeam(
  input: TeamOperationInput & { request: GetTeamRequest; queue: PluginTaskQueue },
) {
  const { pluginId, request, check, team, queue } = input;
  const includeArchived = request.includeArchived === true;
  const inspected = new Map<string, Awaited<ReturnType<PluginTaskQueue['inspect']>>>();
  const collaborationSettings = await team.readCollaborationSettings();
  check();
  return getPluginTaskTeam(pluginId, request.taskId, {
    getCurrentDbClientSnapshot,
    async getTask(_id, taskId) {
      check();
      return input.readOwnedTask(taskId);
    },
    inputQueue: {
      async ensureQueueRestored(taskId) {
        check();
        const state = await queue.inspect(taskId);
        check();
        inspected.set(taskId, state);
      },
      isQueueRestored(taskId) {
        return inspected.has(taskId) || queue.observe(taskId) !== null;
      },
      getQueueControlSnapshot(taskId) {
        const state = queue.observe(taskId) ?? inspected.get(taskId);
        return { pendingQueue: state?.pending ?? [] };
      },
    },
    readWorkspace: async (taskId) => {
      check();
      const result = await team.readWorkspace(taskId, { includeArchived });
      check();
      return result;
    },
    readWorkerCompletion: (epoch, sessionId, status) =>
      readPluginWorkerCompletionFromDb({
        getCurrentDbClientSnapshot,
        getWorkerFlowStatus: id => team.getWorkerFlowStatus(id),
      }, epoch, sessionId, status),
    getSession: (taskId) => {
      const live = input.getSession(taskId);
      if (!live) return undefined;
      return {
        isTurnRunning: () => live.isTurnRunning(),
        getTurnControlSnapshot: () => live.getTurnControlSnapshot?.() ?? { pendingInteractionCount: 0 },
      };
    },
    readCapacity: occupiedSlots => workerCapacitySnapshot(collaborationSettings, occupiedSlots),
    readGatewayPricing: () => team.readGatewayPricing?.().catch(() => null) ?? null,
    hasCustomContextWindowBudget: isSessionContextWindowBudgetCustomized,
  });
}

export async function releaseHostPluginTaskWorker(
  input: TeamOperationInput & { request: ReleaseWorkerRequest },
) {
  const { request, check, team } = input;
  const snapshot = getCurrentDbClientSnapshot();
  check();
  await input.readOwnedTask(request.taskId);
  if (!snapshot) throw new PluginTaskError('HOST_NOT_READY', 'Task storage unavailable', true);
  const [record] = await snapshot.client.drizzle
    .select({ id: orcaWorkers.id, sessionId: orcaWorkers.sessionId })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
    .where(and(eq(orcaWorkers.id, request.workerId), eq(orcaTeams.leadSessionId, request.taskId)))
    .limit(1);
  if (snapshot !== getCurrentDbClientSnapshot()) {
    throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
  }
  await input.readOwnedTask(request.taskId);
  if (!record) throw new PluginTaskError('TASK_NOT_FOUND', 'Worker not found');
  const [row] = await snapshot.client.drizzle
    .select()
    .from(sessions)
    .where(eq(sessions.id, record.sessionId))
    .limit(1);
  if (!row || row.status === 'deleted') throw new PluginTaskError('TASK_NOT_FOUND', 'Worker not found');
  const validate = async () => {
    check();
    if (snapshot !== getCurrentDbClientSnapshot()) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
    }
    await input.readOwnedTask(request.taskId);
    const [worker] = await snapshot.client.drizzle
      .select({ status: orcaWorkers.status })
      .from(orcaWorkers)
      .where(eq(orcaWorkers.id, record.id))
      .limit(1);
    const { row: fresh, completedAt, failedAt } = await readPluginWorkerCompletionFromDb({
      getCurrentDbClientSnapshot,
      getWorkerFlowStatus: id => team.getWorkerFlowStatus(id),
    }, snapshot, record.sessionId, worker?.status ?? 'unknown');
    check();
    const terminalAt = completedAt ?? failedAt ?? null;
    if (!fresh || fresh.status === 'deleted' || terminalAt === null || terminalAt !== request.completedAt) {
      throw new PluginTaskError('STALE_REVISION', 'Worker has no matching terminal completion');
    }
  };
  if (row.status === 'archived') {
    await validate();
    return { ok: true as const, workerId: record.id };
  }
  const result = await team.archivePluginWorker({
    callerLeadSessionId: request.taskId,
    workerId: record.id,
    beforeArchive: validate,
  });
  check();
  assertPluginTaskResult(result, 'Worker could not be released');
  return result;
}
