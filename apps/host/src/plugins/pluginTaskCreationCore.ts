import type { PermissionSource } from './pluginTaskPermissionCore.js';
import type { HostPluginTaskTeamPorts } from './pluginTaskTeamCore.js';
import type { PluginTaskQueue } from '../agent/pluginTaskQueueCore.js';
import type { HostPluginTaskLifecycleHooks } from '../agent/coordinator-deps.js';
import { isDeepStrictEqual } from 'node:util';
import { isGhostCardModelRouteAvailable } from '../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { clampPluginTaskPermissionMode, readPluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { touchRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { openSession } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { projectForNewTask } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { resolvePluginWorkerDirectory } from '../../../desktop/src/main/maker-ipc/pluginWorkerDirectory.js';
import {
  createPluginTaskService, isPluginTaskPermissionAllowed, PluginTaskError, type PluginTaskReceipt,
} from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore, insertPluginTaskAndSession } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginTaskRequest, PluginTaskRoute, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { withWorktreeResourceLock } from '../../../desktop/src/main/worktree/resourceLock.js';
import type { HostPluginImProjects } from './pluginImProjectsCore.js';
import { isLocalTaskRoute } from './pluginTaskControlsCore.js';
import type { HostPluginWorktreePorts } from './pluginTargetWorktreeCore.js';
import {
  pluginTaskDefaultsOf, resolveHostPluginTaskDefaultRoute, type HostPluginTaskDefaultRoutePorts,
} from './pluginTaskDefaultRouteCore.js';

export type TaskCreation = Extract<PluginTaskRequest, { kind: 'create' }>;

export interface PluginTaskProjectTarget {
  taskId: string;
  workingDir: string;
  projectDir?: string;
  worktreePath?: string;
}

export interface HostPluginTaskExecutionPorts {
  capture(): (newSessionId?: string) => void;
  taskPermissions?: PermissionSource;
  team?: HostPluginTaskTeamPorts & { available?(): boolean };
  tasks?: {
    idle(id: string): boolean;
    readyForInput(id: string): boolean;
    drain(id: string): Promise<void>;
    queue(): PluginTaskQueue;
    bind(hooks: HostPluginTaskLifecycleHooks): () => void;
    onSilentStopSettled?(id: string, settled: (sessionId: string, reason: string) => void): () => void;
  };
  sessionCreated(id: string, hidden?: boolean): void;
  sessionPatched?(id: string, patch: Record<string, unknown>): void;
  defaultRoute?: HostPluginTaskDefaultRoutePorts;
  worktrees?: HostPluginWorktreePorts;
  scheduleAutoTitle?(taskId: string, text: string, assertCurrent: () => void): void;
}

const ROUTE_KEYS = ['agentKind', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId'] as const;

function unsupported(): never {
  throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'This task operation is unavailable on this Host');
}

export function preparePluginTaskCreation(input: {
  pluginId: string;
  request: TaskCreation;
  opened?(receipt: PluginTaskReceipt, createdAt: number): void;
  client: DbClient;
  check(): void;
  execution: HostPluginTaskExecutionPorts;
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  readSession(id: string): Promise<PluginTaskView | null>;
  getGhost(id: string): InstalledGhost | null;
  target?: PluginTaskProjectTarget;
  imProjects?: HostPluginImProjects;
}) {
  const { pluginId, request, client, execution, target, imProjects } = input;
  const shared = request.imProject !== undefined;
  const requested = shared ? request.imOverride?.route : request.route;
  const defaultRoute = execution.defaultRoute;
  if ((requested ? !isLocalTaskRoute(requested) : !shared && (!defaultRoute || request.callId)) || (request.autoTitle && !execution.scheduleAutoTitle)
    || (request.callId && !input.opened) || (shared && (!imProjects || target)) || (!shared && request.imOverride !== undefined)
    || (target && (request.callId || request.hidden || request.isolatedWorkspace))) unsupported();

  const checkExecution = execution.capture();
  const read = () => readPluginTaskConfig(pluginId, { allowMigrate: false });
  input.check();
  checkExecution();
  const config = read();
  const defaults = pluginTaskDefaultsOf(input.getGhost(pluginId), config);
  const policy = () => pluginTaskDefaultsOf(input.getGhost(pluginId), read());
  const configuredPermission = () => clampPluginTaskPermissionMode(policy()?.permissionMode);
  const check = (newId?: string) => {
    input.check();
    checkExecution(newId);
    if (!isDeepStrictEqual(read(), config)) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Plugin configuration changed');
    }
    if (!isDeepStrictEqual(pluginTaskDefaultsOf(input.getGhost(pluginId), config), defaults)) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task preferences changed');
    }
  };
  const verifyRoute = async (route: PluginTaskRoute) => {
    check();
    const available = await isGhostCardModelRouteAvailable(route, input.modelRouteSources());
    check();
    if (!available) throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Plugin task route changed');
    return route;
  };
  const resolveRoute = async (route: PluginTaskRoute | undefined) => {
    check();
    if (route) return verifyRoute(route);
    if (!defaultRoute) unsupported();
    return verifyRoute(await resolveHostPluginTaskDefaultRoute(defaults, defaultRoute, check));
  };

  return async () => {
    check();
    let staged: PluginTaskReceipt | undefined;
    const service = createPluginTaskService({
      store: {
        ...createPluginTaskStore(client),
        async insert(receipt) {
          check();
          if (staged || receipt.pluginId !== pluginId || receipt.operation !== 'create'
            || receipt.requestKey !== request.requestKey || receipt.targetId !== '') unsupported();
          staged = receipt;
        },
        async discardUncreated(receipt) {
          if (receipt === staged) staged = undefined;
        },
      },
      assertCurrent: () => check(),
      assertAuthorized(id) {
        check();
        if (id !== pluginId) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin changed');
      },
      assertHiddenTasksAllowed: () => check(),
      readPermissionMode: () => (policy() ? configuredPermission() : undefined),
      readModelPreference: () => defaults ?? {},
      resolveRoute: (_id, route) => resolveRoute(route),
      ...(shared ? imProjects!.serviceDeps(() => check()) : {}),
      readSession: input.readSession,
      readLiveSession: unsupported,
      dispatch: unsupported,
      inspect: unsupported,
      cancel: unsupported,
      async createSession(id, taskId, title, selection, isolated, requestedRoute, started, _callId, _hidden, context, requestedPermission) {
        const receipt = staged;
        if (!receipt || id !== pluginId || receipt.id !== taskId
          || (shared ? context?.taskId !== taskId || context.projectDir || context.worktreePath
            : target ? context?.taskId !== target.taskId || context.workingDir !== target.workingDir
              || context.projectDir !== target.projectDir || context.worktreePath !== target.worktreePath : context)) unsupported();
        const assertCurrent = () => {
          check(taskId);
          context?.assertCurrent();
        };
        assertCurrent();
        const route = await resolveRoute(requestedRoute);
        if (ROUTE_KEYS.some(key => route[key] !== selection[key])) {
          throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Plugin task route changed');
        }
        const permissionMode = requestedPermission ?? configuredPermission();
        const assertPermission = () => {
          assertCurrent();
          if (policy() && !isPluginTaskPermissionAllowed(permissionMode, configuredPermission())) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Requested permission exceeds plugin dispatch policy');
          }
        };
        assertPermission();
        const directory = shared ? context?.workingDir : target ? target.workingDir : !isolated ? defaults?.workingDir : undefined;
        const workingDir = directory ? await resolvePluginWorkerDirectory({
          requested: directory, configuredDirectory: directory,
          isPickedDirectory: () => false, assertCurrent,
        }) : undefined;
        const projectDir = normalizeWorkingDirForStorage(workingDir) ?? (directory ? unsupported() : undefined);
        const membership = await projectForNewTask(projectDir, target?.projectDir);
        const worktreePath = target?.worktreePath ? projectDir : undefined;
        const { row: opened } = await openSession({
          id: taskId,
          source: 'plugin',
          body: { ...route, title, permissionMode, ...(projectDir ? { workingDir: projectDir } : {}), ...membership },
          ...(request.hidden ? { hiddenAt: receipt.createdAt } : {}),
          ignoreLocalDraftDefaults: true,
          onPersistenceStarted: started,
          assertCurrent,
          assertWritable: assertCurrent,
        }, async (row, assertOwner) => {
          await verifyRoute(route);
          assertPermission();
          if (row.id !== taskId || row.source !== 'plugin' || row.agentDeviceId || row.remoteHostId
            || row.agentKind !== route.agentKind || row.providerId !== route.providerId || row.model !== route.model
            || row.effort !== route.effort || row.fastMode !== route.fastMode || row.permissionMode !== permissionMode
            || (projectDir !== undefined && row.workingDir !== projectDir)
            || row.projectDir !== normalizeWorkingDirForStorage(membership.projectDir)
            || row.workspaceKind !== membership.workspaceKind) {
            throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Session admission changed the requested route');
          }
          const insert = () => insertPluginTaskAndSession(client, receipt, worktreePath ? { ...row, worktreePath } : row, assertOwner);
          await (worktreePath ? withWorktreeResourceLock(worktreePath, insert, undefined, assertOwner) : insert());
          input.opened?.(receipt, row.createdAt);
        });
        check();
        if ((target || shared) && opened.projectDir) {
          void touchRecentWorkdir(opened.projectDir, opened.createdAt, process.platform, client, assertCurrent).catch(() => false);
        }
        execution.sessionCreated(taskId, request.hidden);
      },
    });
    const result = await service.create(pluginId, request, target && { ...target, assertCurrent: () => check(target.taskId) });
    check();
    return result;
  };
}
