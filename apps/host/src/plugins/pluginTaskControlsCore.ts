import { connectedProvidersForAgent, isModelVisible } from '@cindy/model-providers';
import { eq } from 'drizzle-orm';
import {
  isGhostCardModelRouteAvailable,
  isPluginModelPickerRouteAvailable,
} from '../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { clampPluginTaskPermissionMode, readPluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../../desktop/src/main/localDb/archiveBusyGuard.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { builtinAgentKindOrNull } from '../../../desktop/src/main/maker-host/engineKind.js';
import type { createSessionControlService } from '../../../desktop/src/main/maker-ipc/sessionControlService.js';
import { openPluginTask } from '../../../desktop/src/main/maker-ipc/pluginTaskCore.js';
import {
  applyPluginTaskModelRoute,
  resolvePluginTaskReadRoute,
  type PluginTaskModelRouteWriterDeps,
  type PluginTaskRuntimeProfileSnapshot,
  type PluginTaskSessionRouteRow,
} from '../../../desktop/src/main/maker-ipc/pluginTaskModelRoute.js';
import { createPluginTaskService, PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import { peekModelGroupSessionBinding } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginTaskRequest, PluginTaskRoute, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { readHostModelVisibility } from '../ipc-bindings/model-visibility.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import {
  pluginTaskDefaultsOf,
  readHostPluginTaskModelPreference,
  resolveHostPluginTaskDefaultRoute,
  type HostPluginTaskDefaultRoutePorts,
} from './pluginTaskDefaultRouteCore.js';

type SessionControl = ReturnType<typeof createSessionControlService>;
type ModelRouteSources = ReturnType<RuntimePluginHostPorts['modelRouteSources']>;
type SetModelRequest = Extract<PluginTaskRequest, { kind: 'setModel' }>;
type BuiltinRuntimeChange = Parameters<PluginTaskModelRouteWriterDeps['setBuiltinSessionRuntime']>[0];

export interface HostPluginTaskRuntimeControl {
  getSessionRuntime: SessionControl['getSessionRuntime'];
  setSessionRuntime(params: Omit<BuiltinRuntimeChange, 'patch'> & { patch: Partial<BuiltinRuntimeChange['patch']> }):
    ReturnType<PluginTaskModelRouteWriterDeps['setBuiltinSessionRuntime']>;
  readPendingSwitch: PluginTaskModelRouteWriterDeps['readPendingSwitch'];
  applyPendingSwitch(taskId: string): Promise<void>;
  readRuntimeProfiles(sessionId: string): Promise<PluginTaskRuntimeProfileSnapshot | null>;
}

export interface HostPluginTaskControlPorts {
  archive?(taskId: string, assertAllowed: () => void): Promise<void>;
  restore?(taskId: string, assertAllowed: () => void): Promise<void>;
  runtime?: HostPluginTaskRuntimeControl;
}

export interface HostPluginTaskWindow {
  available(): boolean;
  focus(sessionId: string): Promise<boolean>;
}

export interface HostPluginTaskModelOption {
  id: string;
  route: Pick<PluginTaskRoute, 'agentKind' | 'model' | 'providerId' | 'effort' | 'fastMode'>;
  efforts: readonly string[];
  supportsFastMode: boolean;
}

export interface HostPluginTaskControlInput {
  pluginId: string;
  client: DbClient;
  check(): void;
  readSession(id: string): Promise<PluginTaskView | null>;
}

const LOCAL_AGENTS = ['claude-code', 'codex', 'pi'] as const;
const LOCAL_TASK_AGENTS = new Set(['cc', 'codex', 'pi']);

function unsupported(): never {
  throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'This task operation is unavailable on this Host');
}

export async function readHostPluginTaskRoute(
  taskId: string,
  row: PluginTaskSessionRouteRow,
  control: Pick<HostPluginTaskRuntimeControl, 'readPendingSwitch' | 'readRuntimeProfiles'> | undefined,
  check: () => void,
): Promise<PluginTaskRoute> {
  if (!control) return resolvePluginTaskReadRoute({ row, runtime: null, pendingSwitch: undefined }).resolvedConfig;
  const runtime = await control.readRuntimeProfiles(taskId);
  check();
  return resolvePluginTaskReadRoute({ row, runtime, pendingSwitch: control.readPendingSwitch(taskId) }).resolvedConfig;
}

export function isLocalTaskRoute(route: PluginTaskRoute | 'plugin-default' | undefined): route is PluginTaskRoute {
  return typeof route === 'object' && !!route.providerId && !route.modelGroup && !route.agentDeviceId && route.agentKind !== 'acp';
}

export async function verifyLocalTaskRoute(
  route: PluginTaskRoute | undefined, sources: RuntimePluginHostPorts['modelRouteSources'], check: () => void,
): Promise<PluginTaskRoute> {
  if (!isLocalTaskRoute(route)) unsupported();
  check();
  const available = await isGhostCardModelRouteAvailable(route, sources());
  check();
  if (!available) throw new PluginTaskError('ROUTE_UNAVAILABLE', 'The selected model is unavailable');
  return route;
}

export function createHostTaskControlService(input: HostPluginTaskControlInput, deps: Partial<Parameters<typeof createPluginTaskService>[0]>) {
  const { pluginId, client, check } = input;
  return createPluginTaskService({
    store: createPluginTaskStore(client),
    assertCurrent: check,
    assertAuthorized(id) {
      check();
      if (id !== pluginId) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin changed');
    },
    readPermissionMode: () => clampPluginTaskPermissionMode(readPluginTaskConfig(pluginId, { allowMigrate: false }).permissionMode),
    readModelPreference: () => readPluginTaskConfig(pluginId, { allowMigrate: false }),
    resolveRoute: unsupported,
    readSession: input.readSession,
    readLiveSession: unsupported,
    createSession: unsupported,
    dispatch: unsupported,
    inspect: unsupported,
    cancel: unsupported,
    ...deps,
  });
}

export function hostTaskRuntimeWriter(
  control: HostPluginTaskRuntimeControl,
  readTaskRow: PluginTaskModelRouteWriterDeps['readTaskRow'],
): PluginTaskModelRouteWriterDeps {
  return {
    async readTaskRow(id) {
      const row = await readTaskRow(id);
      if (row && (row.agentDeviceId || !LOCAL_TASK_AGENTS.has(row.agentKind))) unsupported();
      return row;
    },
    readPendingSwitch: id => control.readPendingSwitch(id),
    performAgentSwitch: unsupported,
    applySamePluginEngineModel: unsupported,
    commitPermissionMode: unsupported,
    setBuiltinPermissionMode: ({ permissionMode, ...params }) => control.setSessionRuntime({ ...params, patch: { permissionMode } }),
    applyPendingSwitchIfIdle: id => control.applyPendingSwitch(id),
    async getBuiltinSessionRuntime(id) {
      const result = await control.getSessionRuntime({ targetSessionId: id });
      if (!result.ok) return result;
      const { effectiveProfile, ...runtime } = result.runtime;
      const agentKind = builtinAgentKindOrNull(effectiveProfile.agentKind);
      return agentKind
        ? { ok: true, runtime: { ...runtime, effectiveProfile: { ...effectiveProfile, agentKind } } }
        : { ok: false, message: 'This task now runs on a plugin engine.' };
    },
    setBuiltinSessionRuntime: params => control.setSessionRuntime(params),
  };
}

export function hostTaskRouteWriter(control: HostPluginTaskRuntimeControl, client: DbClient, check: () => void) {
  return hostTaskRuntimeWriter(control, async id => {
    check();
    const [row] = await client.drizzle.select({
      agentKind: sessions.agentKind, providerId: sessions.providerId, agentDeviceId: sessions.agentDeviceId,
    }).from(sessions).where(eq(sessions.id, id)).limit(1);
    check();
    return row ?? null;
  });
}

export function hostTaskRestore(update: Parameters<typeof hostTaskArchive>[0]): NonNullable<HostPluginTaskControlPorts['restore']> {
  return async (taskId, assertAllowed) => { await update(taskId, { status: 'active' }, undefined, assertAllowed); };
}

export function hostTaskArchive(
  update: (sessionId: string, patch: Record<string, unknown>, options: undefined, assertAllowed: () => void) => Promise<unknown>,
): NonNullable<HostPluginTaskControlPorts['archive']> {
  return async (taskId, assertAllowed) => {
    try {
      await update(taskId, { status: 'archived' }, undefined, assertAllowed);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'PRECONDITION_FAILED'
        && error instanceof Error && error.message.includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE)) {
        throw new PluginTaskError('TASK_BUSY', 'The task is still working');
      }
      throw error;
    }
  };
}

export async function listHostPluginTaskModels(sources: ModelRouteSources, check: () => void) {
  const views = await sources.localViews();
  check();
  const agents = sources.localAgents();
  const models: HostPluginTaskModelOption[] = [];
  for (const provider of views) {
    if (provider.modelDiscoveryFailure) continue;
    for (const agent of LOCAL_AGENTS) {
      if (!connectedProvidersForAgent([provider], agent).length) continue;
      for (const model of provider.models[agent] ?? []) {
        if (!isModelVisible(readHostModelVisibility(agent, provider.id, model.id), model.defaultEnabled)) continue;
        const route = {
          agentKind: agent === 'claude-code' ? 'cc' as const : agent,
          providerId: provider.id,
          model: model.id,
          effort: model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '',
          fastMode: false,
        };
        if (!isPluginModelPickerRouteAvailable(route, views, agents)) continue;
        models.push({
          id: JSON.stringify([agent === 'claude-code' ? 'claude' : agent, provider.id, model.id]),
          route,
          efforts: model.efforts,
          supportsFastMode: model.supportsFastMode === true,
        });
      }
    }
  }
  return { models };
}

export function preparePluginTaskModelChange(input: HostPluginTaskControlInput & {
  request: SetModelRequest;
  control: HostPluginTaskRuntimeControl;
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  defaultRoute?: HostPluginTaskDefaultRoutePorts;
  getGhost?(id: string): InstalledGhost | null;
}) {
  const { pluginId, request, check, defaultRoute, getGhost } = input;
  const followDefault = request.route === 'plugin-default';
  if (followDefault ? !defaultRoute : !isLocalTaskRoute(request.route)) unsupported();
  const readDefaults = () => {
    const config = readPluginTaskConfig(pluginId, { allowMigrate: false });
    return getGhost ? pluginTaskDefaultsOf(getGhost(pluginId), config) : config;
  };
  const writer = hostTaskRouteWriter(input.control, input.client, check);
  const service = createHostTaskControlService(input, {
    readModelPreference: () => readHostPluginTaskModelPreference(readDefaults(), defaultRoute),
    readModelGroupId: taskId => {
      const selection = peekModelGroupSessionBinding(taskId)?.selection;
      return selection?.type === 'route' ? selection.id : undefined;
    },
    resolveRoute: async (_id, route) => {
      if (route !== undefined) return verifyLocalTaskRoute(route, input.modelRouteSources, check);
      if (!defaultRoute) unsupported();
      check();
      const resolved = await resolveHostPluginTaskDefaultRoute(readDefaults(), defaultRoute, check);
      return verifyLocalTaskRoute(resolved, input.modelRouteSources, check);
    },
    setModel: (taskId, route, assertUnchanged) => applyPluginTaskModelRoute(writer, taskId, route, async () => {
      check();
      await assertUnchanged();
      check();
    }),
  });
  return async () => {
    check();
    const result = await service.setModel(pluginId, request);
    check();
    return result;
  };
}

export function preparePluginTaskArchive(input: HostPluginTaskControlInput & {
  taskId: string;
  archive: NonNullable<HostPluginTaskControlPorts['archive']>;
  tasks: NonNullable<HostPluginTaskExecutionPorts['tasks']>;
}) {
  const { pluginId, taskId, check, tasks } = input;
  const service = createHostTaskControlService(input, {
    inspect: id => tasks.queue().inspect(id),
    isBusy: id => !tasks.idle(id),
    archive: input.archive,
  });
  return async () => {
    check();
    const result = await service.archive(pluginId, { taskId });
    check();
    return result;
  };
}

export async function openHostPluginTask(input: {
  pluginId: string;
  taskId: string;
  check(): void;
  getTask(pluginId: string, taskId: string): Promise<PluginTaskView>;
  window: HostPluginTaskWindow;
}) {
  let focused: Promise<boolean> | undefined;
  const opened = await openPluginTask(input.pluginId, { taskId: input.taskId }, {
    getCurrentDbClientSnapshot,
    getTask: input.getTask,
    assertCallerCurrent: input.check,
    presentMobileTask: () => false,
    hasDesktopWindow: () => input.window.available(),
    openDesktopTask(taskId) {
      focused = input.window.focus(taskId);
    },
  });
  if (!focused || !await focused) throw new PluginTaskError('HOST_NOT_READY', 'Main window is unavailable', true);
  return opened;
}
