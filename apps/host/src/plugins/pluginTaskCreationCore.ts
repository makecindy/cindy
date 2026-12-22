import type { PermissionSource } from './pluginTaskPermissionCore.js';
import type { PluginTaskQueue } from '../agent/pluginTaskQueueCore.js';
import type { HostPluginTaskLifecycleHooks } from '../agent/coordinator-deps.js';
import { isDeepStrictEqual } from 'node:util';
import { isGhostCardModelRouteAvailable } from '../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { clampPluginTaskPermissionMode, readPluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { openSession } from '../../../desktop/src/main/localDb/sessionOpening.js';
import {
  createPluginTaskService, PluginTaskError, type PluginTaskReceipt,
} from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore, insertPluginTaskAndSession } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import type { PluginTaskRequest, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';

export type TaskCreation = Extract<PluginTaskRequest, { kind: 'create' }>;

export interface HostPluginTaskExecutionPorts {
  capture(): (newSessionId?: string) => void;
  taskPermissions?: PermissionSource;
  tasks?: {
    idle(id: string): boolean;
    drain(id: string): Promise<void>;
    queue(): PluginTaskQueue;
    bind(hooks: HostPluginTaskLifecycleHooks): () => void;
    onSilentStopSettled?(id: string, settled: (sessionId: string, reason: string) => void): () => void;
  };
  sessionCreated(id: string): void;
  sessionPatched?(id: string, patch: Record<string, unknown>): void;
}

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
}) {
  const { pluginId, request, client, execution } = input;
  const route = request.route;
  if (!route || !route.providerId || route.modelGroup || route.agentDeviceId || route.agentKind === 'acp'
    || request.autoTitle || (request.callId && !input.opened) || request.imProject !== undefined || request.imOverride !== undefined
    || request.permissionMode !== undefined) unsupported();

  const checkExecution = execution.capture();
  const read = () => readPluginTaskConfig(pluginId, { allowMigrate: false });
  input.check();
  checkExecution();
  const config = read();
  if (config.workingDir && !request.isolatedWorkspace) unsupported();
  const permissionMode = clampPluginTaskPermissionMode(config.permissionMode);
  const check = (newId?: string) => {
    input.check();
    checkExecution(newId);
    if (!isDeepStrictEqual(read(), config)) {
      throw new PluginTaskError('PERMISSION_DENIED', 'Plugin configuration changed');
    }
  };
  const verifyRoute = async () => {
    check();
    const available = await isGhostCardModelRouteAvailable(route, input.modelRouteSources());
    check();
    if (!available) throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Plugin task route changed');
    return route;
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
      readPermissionMode: () => permissionMode,
      readModelPreference: () => config,
      resolveRoute: verifyRoute,
      readSession: input.readSession,
      readLiveSession: unsupported,
      dispatch: unsupported,
      inspect: unsupported,
      cancel: unsupported,
      async createSession(id, taskId, title, selection, _isolated, _requested, started) {
        const receipt = staged;
        if (!receipt || id !== pluginId || receipt.id !== taskId) unsupported();
        const assertCurrent = () => check(taskId);
        assertCurrent();
        await openSession({
          id: taskId,
          source: 'plugin',
          body: { ...selection, title, permissionMode, workspaceKind: 'dialogue', projectDir: null },
          ...(request.hidden ? { hiddenAt: receipt.createdAt } : {}),
          ignoreLocalDraftDefaults: true,
          onPersistenceStarted: started,
          assertCurrent,
          assertWritable: assertCurrent,
        }, async (row, assertOwner) => {
          await verifyRoute();
          if (row.id !== taskId || row.source !== 'plugin' || row.agentDeviceId || row.remoteHostId
            || row.agentKind !== route.agentKind || row.providerId !== route.providerId || row.model !== route.model
            || row.effort !== route.effort || row.fastMode !== route.fastMode || row.permissionMode !== permissionMode) {
            throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Session admission changed the requested route');
          }
          await insertPluginTaskAndSession(client, receipt, row, assertOwner);
          input.opened?.(receipt, row.createdAt);
        });
        check();
        if (!request.hidden) execution.sessionCreated(taskId);
      },
    });
    const result = await service.create(pluginId, request);
    check();
    return result;
  };
}
