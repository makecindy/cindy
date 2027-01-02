import { isDeepStrictEqual } from 'node:util';
import type { Session } from '@cindy/maker-core';
import { clampPluginTaskPermissionMode, readPluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { hasPluginTaskApproval } from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import {
  createPluginTaskService, isPluginTaskPermissionAllowed, PluginTaskError, pluginTaskPermissionCeilingError,
} from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import {
  isPluginTaskPermissionMode, type PluginTaskPermissionMode, type PluginTaskRoute, type PluginTaskView,
} from '../../../desktop/src/shared/pluginTasks.js';
import {
  preparePluginTaskCreation, type HostPluginTaskExecutionPorts, type TaskCreation,
} from './pluginTaskCreationCore.js';
import { pluginTaskDefaultsOf } from './pluginTaskDefaultRouteCore.js';
import type { HostPluginWorktreePlace } from './pluginTargetWorktreeCore.js';

export interface HostPluginTargetProjects {
  assertCreatePermission(pluginId: string, permissionMode: PluginTaskPermissionMode, guard: () => void): void;
  create(input: {
    pluginId: string;
    project: string;
    taskId: string;
    title: string;
    route: PluginTaskRoute | undefined;
    autoTitle?: boolean;
    permissionMode?: PluginTaskPermissionMode;
    place?: HostPluginWorktreePlace;
  }, guard: () => void): Promise<void>;
  assertDispatch(pluginId: string, taskId: string, guard: () => void): Promise<void>;
  scheduleAutoTitle(pluginId: string, taskId: string, text: string): void;
  supportsDefaultRoute?(): boolean;
}

type TaskSession = PluginTaskView & { hidden: boolean };

function unsupported(): never {
  throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'This task operation is unavailable on this Host');
}

export function createHostPluginTargetProjects(deps: {
  getGhost(id: string): InstalledGhost | null;
  execution(): HostPluginTaskExecutionPorts | undefined;
  captureTaskDb(guard: () => void): { client: DbClient; check: () => void };
  serializeWrite<T>(run: () => Promise<T>): Promise<T>;
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  readSession(client: DbClient, taskId: string, check: () => void): Promise<TaskSession | null>;
  readLiveSession(taskId: string): Pick<Session, 'instanceId' | 'stablePlanModeState'> | undefined;
}): HostPluginTargetProjects {
  const assertTaskApproval = (pluginId: string) => {
    if (!hasPluginTaskApproval(deps.getGhost(pluginId))) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task capability is unavailable');
    }
  };
  const taskDefaults = (pluginId: string) =>
    pluginTaskDefaultsOf(deps.getGhost(pluginId), readPluginTaskConfig(pluginId, { allowMigrate: false }));
  return {
    supportsDefaultRoute: () => Boolean(deps.execution()?.defaultRoute),
    assertCreatePermission(pluginId, permissionMode, guard) {
      guard();
      assertTaskApproval(pluginId);
      if (!isPluginTaskPermissionMode(permissionMode)) {
        throw new PluginTaskError('INVALID_REQUEST', 'Unsupported task creation permission');
      }
      const defaults = taskDefaults(pluginId);
      if (defaults && !isPluginTaskPermissionAllowed(permissionMode, clampPluginTaskPermissionMode(defaults.permissionMode))) {
        throw pluginTaskPermissionCeilingError(permissionMode);
      }
    },
    async create(input, guard) {
      const execution = deps.execution();
      if (!execution) throw new PluginTaskError('HOST_NOT_READY', 'Plugin task execution is unavailable', true);
      const { client, check } = deps.captureTaskDb(() => {
        guard();
        assertTaskApproval(input.pluginId);
        if (execution !== deps.execution()) throw new PluginTaskError('PERMISSION_DENIED', 'Task runtime changed');
      });
      const request: TaskCreation = {
        type: 'tasks-request', kind: 'create', requestKey: `target-project:${input.taskId}`,
        ...(input.autoTitle ? { autoTitle: true } : { title: input.title }),
        ...(input.route ? { route: input.route } : {}),
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      };
      const run = preparePluginTaskCreation({
        pluginId: input.pluginId, request, client, check, execution,
        modelRouteSources: deps.modelRouteSources,
        readSession: id => deps.readSession(client, id, check),
        getGhost: deps.getGhost,
        target: { taskId: input.taskId, workingDir: input.project, ...input.place },
      });
      const created = await deps.serializeWrite(run);
      check();
      if (created.taskId !== input.taskId) unsupported();
    },
    async assertDispatch(pluginId, taskId, guard) {
      const { client, check } = deps.captureTaskDb(guard);
      const read = () => readPluginTaskConfig(pluginId, { allowMigrate: false });
      const config = read();
      const projected = taskDefaults(pluginId);
      const current = () => {
        check();
        assertTaskApproval(pluginId);
        if (!isDeepStrictEqual(read(), config) || !isDeepStrictEqual(taskDefaults(pluginId), projected)) {
          throw new PluginTaskError('PERMISSION_DENIED', 'Task policy changed');
        }
      };
      current();
      const service = createPluginTaskService({
        store: createPluginTaskStore(client),
        assertCurrent: current,
        assertAuthorized(id) {
          current();
          if (id !== pluginId) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin changed');
        },
        readPermissionMode: () => (projected ? clampPluginTaskPermissionMode(projected.permissionMode) : undefined),
        readModelPreference: () => projected ?? {},
        async readSession(id) {
          const view = await deps.readSession(client, id, current);
          current();
          if (view && (view.hidden || view.resolvedConfig.agentDeviceId || view.resolvedConfig.agentKind === 'acp')) unsupported();
          return view;
        },
        readLiveSession: deps.readLiveSession,
        resolveRoute: unsupported,
        createSession: unsupported,
        dispatch: unsupported,
        inspect: unsupported,
        cancel: unsupported,
      });
      await service.assertDispatch(pluginId, taskId);
      current();
    },
    scheduleAutoTitle(pluginId, taskId, text) {
      const execution = deps.execution();
      const schedule = execution?.scheduleAutoTitle;
      if (!schedule) return;
      let captured: { client: DbClient; check: () => void };
      try {
        captured = deps.captureTaskDb(() => {
          assertTaskApproval(pluginId);
          if (deps.execution() !== execution) throw new PluginTaskError('PERMISSION_DENIED', 'Task runtime changed');
        });
      } catch { return; }
      const { client, check } = captured;
      void deps.readSession(client, taskId, check).then(view => {
        check();
        if (view?.status === 'active') schedule(taskId, text, check);
      }).catch(() => undefined);
    },
  };
}
