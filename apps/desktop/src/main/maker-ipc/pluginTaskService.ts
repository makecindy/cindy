import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Session } from '@cindy/maker-core';
import {
  isPairedPluginImLane, isPairedPluginImSender, matchesPluginImTaskAdmission,
  type PluginImTaskAdmission, type PluginImTaskBinding, type PluginImTaskLane, type PluginImTaskRoute,
} from './pluginImTaskAdmissionCore.js';
import type { UpdatePluginPageTask } from '@cindy/plugin-protocol';
import { normalizeWorkingDirForComparison } from '../../shared/workingDir.js';
import { GHOST_ERRAND_PERMISSION_MODES, type GhostErrandPermissionMode } from '../../shared/ghost.js';
import type { PluginPageTaskView, PluginImProjectOverride, PluginTaskMessageRelay, PluginTaskPermissionMode, PluginTaskRoute, PluginTaskRun, PluginTaskView, PluginTeamPlan } from '../../shared/pluginTasks.js';
import { isPluginTaskPermissionMode, isPluginTeamPlanWithinBudget, PLUGIN_TASK_FOLLOW_UP_MS, PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS, PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS } from '../../shared/pluginTasks.js';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { readMessageSourcePluginRelay } from '@cindy/maker-shared/message-source';
import type { PluginMessageAttachment } from '../../shared/pluginAttachments.js';
import { withParsedPluginMessageAttachments, type PluginMessageItem } from '../cindy-media/pluginMessageAttachmentsCore.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import {
  isSameSessionExecution,
  queuedInputBelongsTo,
  type OwnedQueuedInput,
  type SessionExecutionIdentity,
} from './sessionExecutionOwnership.js';
import { PluginFollowUpLookupError } from './pluginFollowUpLookupError.js';
import { PluginTaskError } from './pluginTaskError.js';

export { PluginTaskError } from './pluginTaskError.js';

export interface PluginTaskReceipt {
  id: string;
  pluginId: string;
  operation: 'create' | 'createPage' | 'send' | 'target' | 'imPermission' | 'followUp';
  targetId: string;
  requestKey: string;
  fingerprint: string;
  payload: string;
  revision: number;
  createdAt: number;
}
function ownsTaskReceipt(receipt: PluginTaskReceipt | undefined, pluginId: string): boolean {
  if (!receipt || receipt.pluginId !== pluginId || receipt.operation !== 'create') return false;
  try {
    const payload = JSON.parse(receipt.payload);
    return !!payload && typeof payload === 'object' && !Array.isArray(payload)
      && payload.ownershipRevoked !== true;
  } catch { return false; }
}
export interface PluginTaskStore {
  get(id: string): Promise<PluginTaskReceipt | undefined>;
  find(
    pluginId: string,
    operation: string,
    targetId: string,
    requestKey: string,
  ): Promise<PluginTaskReceipt | undefined>;
  list(
    pluginId: string,
    operation: string,
    targetId: string | null,
    after: string,
    limit: number,
  ): Promise<PluginTaskReceipt[]>;
  forSession(taskId: string): Promise<PluginTaskReceipt[]>;
  findRemoteFollowUp(targetId: string, deliveryKey: string): Promise<Pick<PluginTaskReceipt, 'id' | 'pluginId'> | undefined>;
  followUpLinks?(openedTaskId: string): Promise<PluginTaskReceipt[]>;
  insert(row: PluginTaskReceipt): Promise<void>;
  discardUncreated(row: PluginTaskReceipt): Promise<void>;
  save(row: PluginTaskReceipt): Promise<void>;
  revokePlugin(pluginId: string): Promise<void>;
  relocatePlugin(from: string, to: string): Promise<void>;
}
export interface PluginPageBinding {
  viewId: string;
  name: string;
  sourceKey: string;
}

export function parsePluginPageBinding(payload: string): PluginPageBinding | null {
  try {
    const value = JSON.parse(payload);
    return value && typeof value.viewId === 'string' && typeof value.name === 'string' &&
      typeof value.sourceKey === 'string' ? { viewId: value.viewId, name: value.name, sourceKey: value.sourceKey } : null;
  } catch { return null; }
}

export function readPluginTaskPlanReceipt(payload: string): { teamPlan?: PluginTeamPlan; route?: PluginTaskRoute; [key: string]: unknown } {
  if (typeof payload !== 'string' || payload.length > PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS)
    throw new PluginTaskError('INVALID_REQUEST', 'Task receipt exceeds the supported size');
  const data = JSON.parse(payload);
  if (data.teamPlan !== undefined && !isPluginTeamPlanWithinBudget(data.teamPlan))
    throw new PluginTaskError('INVALID_REQUEST', 'Team plan exceeds the supported size');
  return data;
}

export function assertPluginTaskResult(result: { ok: boolean; errorCode?: string }, message: string): void {
  if (!result.ok) throw new PluginTaskError(result.errorCode || 'HOST_NOT_READY', message);
}
export function isPluginTaskPermissionAllowed(taskMode: unknown, configuredMode: unknown, planModeEnabled = false): boolean {
  const rank = (mode: unknown) => mode === 'plan' ? 0 : (mode === 'ask' || mode === 'default') ? 1 : mode === 'acceptEdits' ? 2 : mode === 'auto' ? 3 : mode === 'bypassPermissions' ? 4 : -1;
  const task = rank(taskMode);
  return !planModeEnabled && task >= 0 && task <= Math.max(0, rank(configuredMode));
}
const fail = (code: string, message: string): never => {
  throw new PluginTaskError(code, message);
};
const terminal = (run: PluginTaskRun) =>
  ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status);
type StoredPluginTaskRun = PluginTaskRun & {
  acceptedModelGroup?: string;
  imAdmission?: PluginImTaskAdmission;
  imLaneRevision?: number;
};
const publicRun = (run: StoredPluginTaskRun): PluginTaskRun => {
  if (run.acceptedModelGroup === undefined && run.imAdmission === undefined) return run;
  const { acceptedModelGroup: _modelGroup, imAdmission: _imAdmission, imLaneRevision: _imLaneRevision, ...rest } = run;
  return rest;
};
const ownsInput = (run: PluginTaskRun, value: string) =>
  value === run.inputMessageId || run.inputClientIds?.includes(value) === true;
const canRecoverRun = (run: StoredPluginTaskRun) =>
  run.status === 'running' && !!run.execution && !run.followUpOf && !run.imAdmission;
const interruptedInputMatches = (run: StoredPluginTaskRun, clientId: string | undefined) =>
  !!clientId && canRecoverRun(run) && (run.inputClientIds?.at(-1) ?? run.inputMessageId) === clientId;
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data, (_key, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value,
)).digest('hex');
export interface PluginTaskCreateContext {
  taskId: string;
  workingDir?: string;
  projectDir?: string;
  worktreePath?: string;
  assertCurrent(): void;
}
export interface PluginTaskProject {
  workingDir?: string;
  label?: string;
  route: PluginTaskRoute;
  permissionMode: GhostErrandPermissionMode;
  assertCurrent(): void;
  matches(task: PluginTaskView): boolean;
}
export function pluginTaskMatchesImProject(task: PluginTaskView, workingDir: string | undefined, directories: readonly string[]): boolean {
  if (!workingDir) return task.workspaceKind === 'dialogue';
  if (task.workspaceKind === 'dialogue') return false;
  const normalize = (directory: string | undefined) => {
    const grouped = normalizeWorkingDirForComparison(directory);
    return grouped ? path.posix.normalize(grouped) : null;
  };
  const target = normalize(task.workingDir);
  const root = directories.map(normalize)
    .filter((directory): directory is string => !!directory && !!target &&
      (target === directory || target.startsWith(directory.replace(/\/$/, '') + '/')))
    .sort((a, b) => b.length - a.length)[0];
  return root !== undefined && root === normalize(workingDir);
}
export interface PluginTaskServiceDeps {
  store: PluginTaskStore;
  assertCurrent(): void;
  assertAuthorized(pluginId: string): void;
  findImLane?(pluginId: string, route: PluginImTaskRoute): Promise<PluginImTaskLane | null | undefined>;
  assertImBinding?(pluginId: string, botId: string, generation?: string): PluginImTaskBinding;
  readPermissionMode(pluginId: string): unknown;
  readModelPreference(pluginId: string): Omit<Partial<PluginTaskRoute>, 'agentDeviceId'> & {
    agentDeviceId?: string | null;
    inheritedDefault?: string;
  };
  resolveRoute(pluginId: string, route?: PluginTaskRoute, callId?: string, purpose?: 'switch'): Promise<PluginTaskRoute>;
  readModelGroupId?(taskId: string): string | undefined;
  isModelGroupAutoSwitchEnabled?(groupId: string): Promise<boolean> | boolean;
  resolveImProjectPermission?(pluginId: string, project: string): Promise<Omit<PluginTaskProject, 'route'>>;
  resolveImProject?(pluginId: string, project: string, selectedRoute?: PluginTaskRoute): Promise<PluginTaskProject>;
  assertImProjectDispatch?(pluginId: string, project: string, task: PluginTaskView, granted?: GhostErrandPermissionMode): void;
  createSession(
    pluginId: string,
    taskId: string,
    title: string,
    route: PluginTaskRoute,
    isolatedWorkspace: boolean | undefined,
    requestedRoute: PluginTaskRoute | undefined,
    onPersistenceStarted: () => void,
    callId?: string,
    hidden?: boolean,
    targetContext?: PluginTaskCreateContext,
    permissionMode?: GhostErrandPermissionMode,
  ): Promise<void>;
  assertHiddenTasksAllowed?(pluginId: string): void;
  setHidden?(taskId: string, hidden: boolean, assertAllowed: () => void): Promise<void>;
  revealPluginTasks?(pluginId: string): Promise<void>;
  archive?(taskId: string, assertAllowed: () => void): Promise<void>;
  restoreArchived?(taskId: string, assertAllowed: () => Promise<void>, beforeWrite: () => void): Promise<boolean>;
  isBusy?(taskId: string): boolean;
  setModel?(taskId: string, route: PluginTaskRoute, assertCurrent: () => Promise<void>, permissionMode?: GhostErrandPermissionMode,
    options?: { detachModelGroup?: boolean }): Promise<{ status: string }>;
  readSession(taskId: string, imLane?: true): Promise<PluginTaskView | null>;
  resolvePage?(pluginId: string, viewId: string): PluginPageBinding;
  readPage?(taskId: string): Promise<Omit<PluginPageTaskView, 'viewId'> | null>;
  createPage?(receipt: PluginTaskReceipt, title: string, assertCurrent: () => void): Promise<void>;
  updatePage?(
    taskId: string, patch: Omit<UpdatePluginPageTask, 'taskId'>, assertCurrent: () => void,
    owner: PluginPageBinding & { pluginId: string },
  ): Promise<void>;
  clearPageActivity?(pluginId: string, sourceKey: string): Promise<void>;
  clearArchivedPageActivity?(archivePluginId: string): Promise<void>;
  readLiveSession(taskId: string): Pick<Session, 'instanceId' | 'stablePlanModeState'> | undefined;
  assertTeamPlanUnstarted?(taskId: string): Promise<void>;
  dispatch(
    pluginId: string,
    taskId: string,
    clientId: string,
    text: string,
    images?: PluginMessageItem[],
    context?: string,
    relay?: PluginTaskMessageRelay,
    contextItems?: PluginMessageItem[],
    imAdmission?: PluginImTaskAdmission,
  ): Promise<{ ok: boolean; message?: string }>;
  inspect(
    taskId: string,
  ): Promise<{
    execution: SessionExecutionIdentity | null;
    pending: readonly OwnedQueuedInput[];
    abandonment?: { canSettle(): boolean; readInputId(): Promise<string | undefined> };
  }>;
  readLivePreview?(taskId: string, pluginProgressInputId?: string): { execution: SessionExecutionIdentity | null; text: string | null };
  cancel(
    pluginId: string,
    taskId: string,
    inputClientIds: readonly string[],
    execution?: SessionExecutionIdentity,
    mode?: 'withdraw-failed',
    assertAllowed?: () => Promise<void>,
  ): Promise<'cancelled' | 'stopping' | 'stale'>;
  now?: () => number;
  id?: () => string;
  prepareInvocation?(pluginId: string, id: string, parentId?: string, operation?: string, sessionId?: string): string;
  acceptInvocation?(pluginId: string, id: string, operationId?: string): void;
  scheduleAutoTitle?(pluginId: string, taskId: string, text: string, placeholderText: string): void;
  readInputRelay?(taskId: string, inputClientIds: readonly string[]): Promise<PluginTaskMessageRelay | undefined>;
}

export interface PluginTaskFollowUp {
  runId: string;
  previousDelivery?: true;
  clientId: string;
  pluginId: string;
  relay?: PluginTaskMessageRelay;
}

export function createPluginTaskService(deps: PluginTaskServiceDeps) {
  const now = deps.now ?? Date.now;
  const id = deps.id ?? randomUUID;
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = tail.then(fn);
    tail = result.catch(() => undefined);
    return result;
  };
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => enqueue(() => {
    deps.assertCurrent();
    return fn();
  });
  let operations: Promise<unknown> = Promise.resolve();
  const completeOperation = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = fn();
    operations = Promise.all([operations, result.catch(() => undefined)]).then(() => undefined);
    return result;
  };
  const lifecycles = new Map<string, Promise<unknown>>();
  const lifecycle = <T>(pluginId: string, fn: () => Promise<T>): Promise<T> => {
    const result = (lifecycles.get(pluginId) ?? Promise.resolve()).then(fn);
    const pending = result.catch(() => undefined);
    lifecycles.set(pluginId, pending);
    void pending.then(() => { if (lifecycles.get(pluginId) === pending) lifecycles.delete(pluginId); });
    return result;
  };
  const assertHiddenTasksAllowed = (pluginId: string) => {
    if (!deps.assertHiddenTasksAllowed) fail('PERMISSION_DENIED', 'Background tasks are unavailable');
    deps.assertHiddenTasksAllowed!(pluginId);
  };
  const capturePlanGuard = (taskId: string, execution?: SessionExecutionIdentity) => {
    const live = deps.readLiveSession(taskId);
    const plan = live?.stablePlanModeState;
    const generation = plan?.generation;
    const assertCurrent = () => {
      const current = deps.readLiveSession(taskId);
      const state = current?.stablePlanModeState;
      if (current !== live || (execution && current?.instanceId !== execution.instanceId)
        || (live && (!plan || plan.enabled || !state || state.enabled || state.generation !== generation)))
        fail('PERMISSION_DENIED', 'Task Plan Mode is active, unknown or changing');
    };
    assertCurrent();
    return assertCurrent;
  };
  const isTaskPermissionAllowed = (pluginId: string, view: PluginTaskView) => {
    const configuredMode = deps.readPermissionMode(pluginId);
    const normalizedMode = view.permissionMode === 'default' ? 'ask' : view.permissionMode;
    return configuredMode === undefined
      ? !view.planModeEnabled && (GHOST_ERRAND_PERMISSION_MODES as readonly unknown[]).includes(normalizedMode)
      : isPluginTaskPermissionAllowed(view.permissionMode, configuredMode, view.planModeEnabled);
  };
  const updatingImProjects = new Set<string>();
  const findLane = async (pluginId: string, route: PluginImTaskRoute, taskId?: string) => {
    deps.assertAuthorized(pluginId);
    const binding = deps.assertImBinding?.(pluginId, route.botId);
    if (!binding || !deps.findImLane) return fail('PERMISSION_DENIED', 'IM connection is unavailable');
    const lane = await deps.findImLane(pluginId, route);
    deps.assertCurrent();
    deps.assertAuthorized(pluginId);
    const current = deps.assertImBinding?.(pluginId, route.botId, binding.generation);
    if (!lane || current?.id !== binding.id || lane.binding.id !== binding.id
      || lane.binding.generation !== binding.generation || lane.binding.pluginId !== pluginId
      || lane.binding.botId !== route.botId || lane.routeKey !== route.routeKey
      || (taskId !== undefined && lane.sessionId !== taskId)
      || (lane.target === 'canonical' && !isPairedPluginImLane(lane))) {
      return fail('PERMISSION_DENIED', 'IM lane is unavailable');
    }
    lane.assertCurrent?.();
    return lane;
  };
  const readDispatchAdmission = async (taskId: string, clientId: string, pluginId?: string) => {
    if (!clientId.startsWith('plugin-task:')) return undefined;
    const runId = clientId.slice('plugin-task:'.length).split(':retry:', 1)[0]!;
    const row = await deps.store.get(runId);
    deps.assertCurrent();
    if (!row || (pluginId && row.pluginId !== pluginId) || row.operation !== 'send' || row.targetId !== taskId) return undefined;
    const run = JSON.parse(row.payload) as StoredPluginTaskRun;
    if (run.imAdmission) {
      if (terminal(run) || run.status === 'stopping') return fail('REQUEST_EXPIRED', 'Input was already settled');
      await assertLane(row.pluginId, taskId, run.imAdmission, run.imLaneRevision);
    }
    return run.imAdmission;
  };
  const assertLane = async (pluginId: string, taskId: string, admission: PluginImTaskAdmission, revision?: number) => {
    const lane = await findLane(pluginId, { botId: admission.botId, routeKey: admission.routeKey }, taskId);
    if (!matchesPluginImTaskAdmission(lane, admission))
      return fail('PERMISSION_DENIED', 'IM lane authorization changed');
    if (revision !== undefined && lane.revision !== revision)
      return fail('REVISION_CONFLICT', 'IM lane configuration changed');
    return lane;
  };
  const readLaneTask = async (pluginId: string, taskId: string, admission: PluginImTaskAdmission) => {
    await assertLane(pluginId, taskId, admission);
    const view = await deps.readSession(taskId, true);
    await assertLane(pluginId, taskId, admission);
    if (!view || view.status === 'deleted' || view.resolvedConfig.agentDeviceId) return fail('TASK_NOT_FOUND', 'Local IM task not found');
    return view;
  };
  const captureImAdmission = async (pluginId: string, route: PluginImTaskRoute, taskId?: string) => {
    const lane = await findLane(pluginId, route, taskId);
    const admission: PluginImTaskAdmission = {
      ...route, bindingId: lane.binding.id, generation: lane.binding.generation,
      target: lane.target, restricted: !isPairedPluginImLane(lane),
    };
    return { lane, admission };
  };
  const assertDispatch = async (pluginId: string, taskId: string, assertPlanCurrent = capturePlanGuard(taskId), imAdmission?: PluginImTaskAdmission) => {
    const view = imAdmission ? await readLaneTask(pluginId, taskId, imAdmission) : await ownTask(pluginId, taskId);
    deps.assertAuthorized(pluginId);
    assertPlanCurrent();
    if (view.status !== 'active') return fail('TASK_BUSY', 'Archived tasks cannot accept input');
    if (updatingImProjects.has(taskId)) return fail('TASK_BUSY', 'Task settings are updating');
    if (view.planModeEnabled || (!imAdmission && !isTaskPermissionAllowed(pluginId, view)))
      return fail('PERMISSION_DENIED', 'Task permission exceeds plugin dispatch policy');
    if (imAdmission) return view;
    const receipt = await deps.store.get(taskId);
    deps.assertCurrent();
    deps.assertAuthorized(pluginId);
    assertPlanCurrent();
    const data = receipt && JSON.parse(receipt.payload);
    const transition = data?.imProjectTransition;
    const project = data?.imProject ?? (transition && transition.previousPermission !== view.permissionMode ? transition.project : undefined);
    if (typeof project === 'string') {
      if (!deps.assertImProjectDispatch) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
      const granted = await readImPermissionGrant(pluginId, project, data.imPermissionGrant);
      deps.assertAuthorized(pluginId);
      assertPlanCurrent();
      deps.assertImProjectDispatch(pluginId, project, view, granted);
    }
    if (updatingImProjects.has(taskId)) return fail('TASK_BUSY', 'Task settings are updating');
    return view;
  };
  const save = async (row: PluginTaskReceipt, payload: unknown) => {
    deps.assertCurrent();
    row.payload = JSON.stringify(payload);
    await deps.store.save(row);
    row.revision++;
  };
  const ownTask = async (pluginId: string, taskId: string) => {
    deps.assertAuthorized(pluginId);
    const receipt = await deps.store.get(taskId);
    if (!ownsTaskReceipt(receipt, pluginId))
      return fail('TASK_NOT_FOUND', 'Task not found');
    const view = await deps.readSession(taskId);
    if (!view || view.status === 'deleted') return fail('TASK_NOT_FOUND', 'Task not found');
    if (!ownsTaskReceipt(await deps.store.get(taskId), pluginId))
      return fail('TASK_NOT_FOUND', 'Task not found');
    deps.assertCurrent();
    deps.assertAuthorized(pluginId);
    return { ...view, hidden: view.hidden === true };
  };
  const assertPageBinding = (pluginId: string, binding: PluginPageBinding) => {
    deps.assertCurrent();
    deps.assertAuthorized(pluginId);
    if (deps.resolvePage?.(pluginId, binding.viewId).sourceKey !== binding.sourceKey)
      fail('TASK_NOT_FOUND', 'Task not found');
  };
  const ownPage = async (pluginId: string, taskId: string) => {
    deps.assertAuthorized(pluginId);
    const receipt = await deps.store.get(taskId);
    const binding = receipt?.operation === 'createPage' && receipt.pluginId === pluginId
      ? parsePluginPageBinding(receipt.payload) : null;
    if (!binding) return fail('TASK_NOT_FOUND', 'Task not found');
    const page = await deps.readPage?.(taskId);
    if (!page) return fail('TASK_NOT_FOUND', 'Task not found');
    assertPageBinding(pluginId, binding);
    return { page, binding };
  };
  const ownRun = async (pluginId: string, runId: string) => {
    const row = await deps.store.get(runId);
    if (!row || row.pluginId !== pluginId || row.operation !== 'send')
      return fail('TASK_NOT_FOUND', 'Run not found');
    const run = JSON.parse(row.payload) as StoredPluginTaskRun;
    if (run.imAdmission) await readLaneTask(pluginId, row.targetId, run.imAdmission);
    else await ownTask(pluginId, row.targetId);
    return row;
  };
  const assertRunAccess = (row: PluginTaskReceipt, admission: PluginImTaskAdmission | undefined) => {
    const stored = (JSON.parse(row.payload) as StoredPluginTaskRun).imAdmission;
    if (hash(stored ?? null) !== hash(admission ?? null))
      return fail('TASK_NOT_FOUND', 'Run not found');
  };
  const replay = (row: PluginTaskReceipt | undefined, fingerprint: string, legacyFingerprint?: string) => {
    if (row && row.fingerprint !== fingerprint && row.fingerprint !== legacyFingerprint)
      fail('IDEMPOTENCY_CONFLICT', 'Request key was used with different input');
    return row;
  };
  const newReceipt = (
    pluginId: string,
    operation: 'create' | 'createPage' | 'send' | 'imPermission' | 'followUp',
    targetId: string,
    requestKey: string,
    fingerprint: string,
    payload: unknown,
    receiptId = id(),
  ): PluginTaskReceipt => ({
    id: receiptId,
    pluginId,
    operation,
    targetId,
    requestKey,
    fingerprint,
    payload: JSON.stringify(payload),
    revision: 0,
    createdAt: now(),
  });
  async function readImPermissionGrant(pluginId: string, project: string, grantId: unknown): Promise<GhostErrandPermissionMode | undefined> {
    if (typeof grantId !== 'string') return undefined;
    const row = await deps.store.find(pluginId, 'imPermission', project, grantId);
    deps.assertCurrent();
    if (!row || row.pluginId !== pluginId || row.operation !== 'imPermission' || row.targetId !== project) return undefined;
    try {
      const data = JSON.parse(row.payload);
      return data && typeof data === 'object' && data.ownershipRevoked !== true && isPluginTaskPermissionMode(data.permissionMode)
        ? data.permissionMode : undefined;
    } catch { return undefined; }
  }
  const resolveImOverride = async (pluginId: string, imProject: string, project: PluginTaskProject, override?: PluginImProjectOverride) => {
    const route = project.route;
    const permissionMode: GhostErrandPermissionMode = override?.permissionMode ?? project.permissionMode;
    const loosened = !isPluginTaskPermissionAllowed(permissionMode, project.permissionMode);
    const grant = loosened ? override?.permissionGrant : undefined;
    const assertPermission = async () => {
      if (!loosened) return;
      const granted = await readImPermissionGrant(pluginId, imProject, grant);
      if (!granted || !isPluginTaskPermissionAllowed(permissionMode, granted))
        fail('CONFIRMATION_REQUIRED', 'Confirm this looser permission in Cindy first');
    };
    await assertPermission();
    return { route, permissionMode, grant, assertPermission };
  };
  const reconcile = async (row: PluginTaskReceipt): Promise<PluginTaskRun> => {
    const run = JSON.parse(row.payload) as StoredPluginTaskRun;
    if (terminal(run)) return publicRun(run);
    const observed = await deps.inspect(run.taskId);
    const abandonment = observed.abandonment;
    return exclusive(async () => {
      const latest = await ownRun(row.pluginId, row.id);
      const current = JSON.parse(latest.payload) as StoredPluginTaskRun;
      if (terminal(current) || latest.revision !== row.revision) return publicRun(current);
      if (observed.pending.some((item) => queuedInputBelongsTo(item, (value) => ownsInput(current, value))))
        return publicRun(current);
      if (isSameSessionExecution(observed.execution, current.execution)) return publicRun(current);
      if (canRecoverRun(current) && !observed.execution && !observed.pending.length
        && deps.readLiveSession(current.taskId)?.instanceId !== current.execution?.instanceId
        && abandonment?.canSettle()) {
        const abandonedInput = await abandonment.readInputId();
        deps.assertCurrent();
        deps.assertAuthorized(row.pluginId);
        if (interruptedInputMatches(current, abandonedInput) && abandonment.canSettle()) {
          current.status = 'interrupted';
          current.completedAt = now();
          await save(latest, current);
          return publicRun(current);
        }
      }
      current.status = 'reconciling';
      current.error = 'No matching live execution or pending input; inspect the task before sending a new request.';
      return publicRun(current);
    });
  };
  const followUpAccepted = async (pending: PluginTaskReceipt, taskId: string, item: OwnedQueuedInput, execution: SessionExecutionIdentity) => {
    try {
      const row = await deps.store.get(pending.id);
      if (!row || row.operation !== 'send') return;
      const run = JSON.parse(row.payload) as StoredPluginTaskRun;
      if (terminal(run) || run.status === 'stopping') return;
      let view: PluginTaskView | undefined;
      try {
        view = run.imAdmission
          ? await assertDispatch(row.pluginId, taskId, undefined, run.imAdmission)
          : await ownTask(row.pluginId, taskId);
      } catch (error) {
        if (run.imAdmission) throw error;
      }
      if (!view) {
        run.status = 'failed';
        run.error = 'The plugin no longer owns this task.';
        run.completedAt = now();
      } else {
        run.inputClientIds = [...new Set([...(run.inputClientIds ?? []), item.clientId])];
        run.execution = execution;
        run.acceptedConfig = view.resolvedConfig;
        run.status = 'running';
      }
      await save(row, run);
      if (run.imAdmission) await assertLane(row.pluginId, taskId, run.imAdmission);
    } catch (error) {
      if ((JSON.parse(pending.payload) as StoredPluginTaskRun).imAdmission) throw error;
    }
  };
  const prepareFollowUp = async (sender: string, target: string, deliveryKey?: string):
    Promise<{ followUp: PluginTaskFollowUp; receipt?: PluginTaskReceipt; admission?: PluginImTaskAdmission } | undefined> => {
    if (deliveryKey) {
      const prior = await deps.store.findRemoteFollowUp(target, deliveryKey);
      deps.assertCurrent();
      if (prior) {
        await ownRun(prior.pluginId, prior.id);
        return { followUp: { runId: prior.id, clientId: `plugin-task:${prior.id}`,
          pluginId: prior.pluginId, previousDelivery: true } };
      }
    }
    if (sender === target || !deps.store.followUpLinks) return undefined;
    const links = await deps.store.followUpLinks(sender);
    for (const link of [...links].reverse()) {
      if (now() - link.createdAt > PLUGIN_TASK_FOLLOW_UP_MS) continue;
      let data: { openerTaskId?: unknown; runId?: unknown; relay?: unknown; ownershipRevoked?: unknown };
      try { data = JSON.parse(link.payload); } catch { continue; }
      if (data?.openerTaskId !== target || typeof data.runId !== 'string' || data.ownershipRevoked === true) continue;
      let view: PluginTaskView;
      const opener = await deps.store.get(data.runId);
      const admission = opener?.pluginId === link.pluginId && opener.targetId === target && opener.operation === 'send'
        ? (JSON.parse(opener.payload) as StoredPluginTaskRun).imAdmission : undefined;
      try {
        view = admission ? await assertDispatch(link.pluginId, target, undefined, admission) : await ownTask(link.pluginId, target);
      }
      catch (error) {
        if (admission) throw new PluginFollowUpLookupError('IM follow-up authorization changed', { cause: error });
        if (deliveryKey && !(error instanceof PluginTaskError && ['TASK_NOT_FOUND', 'PERMISSION_DENIED'].includes(error.code))) throw error;
        continue;
      }
      if (view.status !== 'active') continue;
      const runId = id();
      const run: StoredPluginTaskRun = {
        runId,
        taskId: target,
        inputMessageId: `plugin-task:${runId}`,
        status: 'queued',
        acceptedAt: now(),
        acceptedConfig: view.resolvedConfig,
        usage: { status: 'unavailable', reason: 'Per-input usage has not been reconciled.' },
        followUps: { tasks: 0 },
        followUpOf: data.runId,
        ...(admission ? { imAdmission: admission } : {}),
      };
      const relay = readMessageSourcePluginRelay(data.relay);
      return {
        followUp: { runId, clientId: run.inputMessageId, pluginId: link.pluginId, ...(relay ? { relay } : {}) },
        receipt: newReceipt(link.pluginId, 'send', target, deliveryKey || `follow-up:${runId}`, '', run, runId),
        ...(admission ? { admission } : {}),
      };
    }
    return undefined;
  };
  return {
    captureImAdmission,
    assertLane,
    readLaneTask,
    readDispatchAdmission,
    assertImTaskDispatch: (pluginId: string, taskId: string, admission: PluginImTaskAdmission) =>
      assertDispatch(pluginId, taskId, undefined, admission),
    applyImLaneModel: async (pluginId: string, taskId: string, selected: PluginTaskRoute, assertCurrent: () => void | Promise<void>) => {
      await assertCurrent();
      deps.assertAuthorized(pluginId);
      const route = await deps.resolveRoute(pluginId, selected, undefined, 'switch');
      if (route.agentDeviceId || !deps.setModel) return fail('ROUTE_UNAVAILABLE', 'IM lanes require a local model route');
      const validate = async () => {
        await assertCurrent();
        deps.assertCurrent();
        deps.assertAuthorized(pluginId);
      };
      await validate();
      const result = await deps.setModel(taskId, route, validate);
      await validate();
      return result;
    },
    relocatePlugin: (from: string, to: string) => completeOperation(() => lifecycle(from, () => exclusive(async () => {
      await deps.store.relocatePlugin(from, to);
      deps.assertCurrent();
    }))),
    completeOperation,
    clearPageActivity: (pluginId: string, sourceKey: string) => completeOperation(() => lifecycle(pluginId, async () => {
      deps.assertCurrent();
      await deps.clearPageActivity?.(pluginId, sourceKey);
    })),
    clearArchivedPageActivity: (archivePluginId: string) => completeOperation(() => lifecycle(archivePluginId, async () => {
      deps.assertCurrent();
      if (!deps.clearArchivedPageActivity) throw new Error('Archived plugin page activity cleaner unavailable');
      await deps.clearArchivedPageActivity(archivePluginId);
    })),
    withUninstall: (pluginId: string, remove: () => Promise<void>, sourceKey?: string) => completeOperation(() => lifecycle(pluginId, () => exclusive(async () => {
      await deps.revealPluginTasks?.(pluginId);
      deps.assertCurrent();
      await deps.store.revokePlugin(pluginId);
      deps.assertCurrent();
      await remove();
      if (sourceKey !== undefined) await deps.clearPageActivity?.(pluginId, sourceKey);
    }))),
    drain: async () => {
      let pending: Promise<unknown>, active: Promise<unknown>;
      do {
        pending = tail; active = operations;
        await Promise.all([pending, active]);
      } while (pending !== tail || active !== operations);
    },
    create: (
      pluginId: string,
      request: { requestKey: string; title?: string; autoTitle?: boolean; route?: PluginTaskRoute; permissionMode?: PluginTaskPermissionMode; isolatedWorkspace?: boolean; callId?: string; hidden?: boolean; imProject?: string; imOverride?: PluginImProjectOverride },
      targetContext?: PluginTaskCreateContext,
    ) =>
      completeOperation(() => lifecycle(pluginId, async () => {
        deps.assertCurrent();
        targetContext?.assertCurrent();
        deps.assertAuthorized(pluginId);
        if (request.autoTitle === true ? request.title !== undefined : !request.title?.trim())
          return fail('INVALID_REQUEST', 'Supply a title or opt into automatic naming');
        if (request.permissionMode !== undefined && !isPluginTaskPermissionMode(request.permissionMode))
          return fail('INVALID_REQUEST', 'Unsupported task creation permission');
        if (request.imProject !== undefined && (targetContext || request.route || request.permissionMode || request.callId || request.isolatedWorkspace !== undefined))
          return fail('INVALID_REQUEST', 'Shared project settings cannot be combined with overrides');
        if (request.imOverride !== undefined && request.imProject === undefined)
          return fail('INVALID_REQUEST', 'Conversation settings need a shared IM project');
        let project: PluginTaskProject | undefined;
        let override: Awaited<ReturnType<typeof resolveImOverride>> | undefined;
        const assertRequestedPermission = () => {
          project?.assertCurrent();
          const permission = override?.permissionMode ?? project?.permissionMode ?? request.permissionMode;
          if (permission === undefined) return;
          deps.assertAuthorized(pluginId);
          const configuredMode = deps.readPermissionMode(pluginId);
          if (configuredMode !== undefined && !isPluginTaskPermissionAllowed(permission, configuredMode))
            fail('PERMISSION_DENIED', 'Requested permission exceeds plugin dispatch policy');
        };
        const title = request.autoTitle ? DEFAULT_DRAFT_SESSION_TITLE : request.title!;
        const hidden = request.hidden === true;
        if (hidden) assertHiddenTasksAllowed(pluginId);
        const input: unknown[] = [request.title, request.route ?? null, ...(request.isolatedWorkspace ? [true] : []), ...(request.callId ? [{ callId: request.callId }] : []), ...(hidden ? [{ hidden: true }] : []), ...(targetContext ? [{ workingDir: targetContext.workingDir }] : []), ...(targetContext?.projectDir ? [{ projectDir: targetContext.projectDir }] : []), ...(targetContext?.worktreePath ? [{ worktreePath: targetContext.worktreePath }] : []), ...(request.autoTitle ? [{ autoTitle: true }] : []), ...(request.permissionMode !== undefined ? [{ permissionMode: request.permissionMode }] : [])];
        if (request.imProject !== undefined) input.push({ imProject: request.imProject });
        const fingerprint = hash(input);
        const previous = await exclusive(async () => replay(
          await deps.store.find(pluginId, 'create', '', request.requestKey),
          fingerprint,
          createHash('sha256').update(JSON.stringify(input)).digest('hex'),
        ));
        if (previous) {
          return exclusive(() => ownTask(pluginId, previous.id));
        }
        if (request.imProject !== undefined) {
          if (!deps.resolveImProject) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
          const selectedRoute = request.imOverride?.route && await deps.resolveRoute(pluginId, request.imOverride.route);
          project = await deps.resolveImProject(pluginId, request.imProject, selectedRoute);
          targetContext = { taskId: id(), workingDir: project.workingDir, assertCurrent: project.assertCurrent };
          if (request.imOverride !== undefined) override = await resolveImOverride(pluginId, request.imProject, project, request.imOverride);
        }
        assertRequestedPermission();
        const rawRoute = override?.route ?? project?.route ?? await deps.resolveRoute(pluginId, request.route, request.callId);
        const { modelGroup: resolvedGroup, ...route } = rawRoute;
        const requestedGroup = project ? (request.imOverride?.route?.modelGroup ?? resolvedGroup) : undefined;
        const projectRoute = requestedGroup ? { ...route, modelGroup: requestedGroup } : route;
        deps.assertCurrent();
        deps.assertAuthorized(pluginId);
        targetContext?.assertCurrent();
        assertRequestedPermission();
        const taskId = targetContext?.taskId ?? id();
        const receipt = newReceipt(
          pluginId,
          'create',
          '',
          request.requestKey,
          fingerprint,
          { route, title, ...(request.autoTitle ? { autoTitle: true } : {}), ...(request.imProject !== undefined ? { imProject: request.imProject } : {}),
            ...(override?.grant ? { imPermissionGrant: override.grant } : {}) },
          taskId,
        );
        await exclusive(async () => {
          deps.assertAuthorized(pluginId);
          targetContext?.assertCurrent();
          assertRequestedPermission();
          await override?.assertPermission();
          if (hidden) assertHiddenTasksAllowed(pluginId);
          await deps.store.insert(receipt);
        });
        let persistenceStarted = false;
        try {
          deps.assertCurrent();
          const onPersistenceStarted = () => { assertRequestedPermission(); persistenceStarted = true; };
          if (project || request.permissionMode !== undefined) {
            targetContext?.assertCurrent();
            await deps.createSession(pluginId, taskId, title, route, targetContext ? undefined : request.isolatedWorkspace,
              project ? projectRoute : request.route, onPersistenceStarted, targetContext ? undefined : request.callId,
              hidden || undefined, targetContext, override?.permissionMode ?? project?.permissionMode ?? request.permissionMode);
          } else if (targetContext) {
            targetContext.assertCurrent();
            await deps.createSession(pluginId, taskId, title, route, undefined, request.route,
              onPersistenceStarted, undefined, undefined, targetContext);
          } else if (hidden) {
            assertHiddenTasksAllowed(pluginId);
            await deps.createSession(pluginId, taskId, title, route, request.isolatedWorkspace, request.route,
              onPersistenceStarted, request.callId, true);
          } else {
            await deps.createSession(pluginId, taskId, title, route, request.isolatedWorkspace, request.route,
              onPersistenceStarted, request.callId);
          }
        } catch (error) {
          if (!persistenceStarted) await enqueue(() => deps.store.discardUncreated(receipt));
          throw error;
        }
        return exclusive(() => ownTask(pluginId, taskId));
      })),
    createPage: (pluginId: string, request: { requestKey: string; title: string; viewId: string }) =>
      completeOperation(() => lifecycle(pluginId, async () => {
        deps.assertCurrent();
        deps.assertAuthorized(pluginId);
        const { createPage, resolvePage } = deps;
        if (!createPage || !resolvePage) return fail('HOST_NOT_READY', 'Plugin page tasks are unavailable');
        const title = request.title.trim();
        const binding = resolvePage(pluginId, request.viewId);
        const fingerprint = hash([title, binding.viewId, binding.sourceKey]);
        const previous = await exclusive(async () => replay(
          await deps.store.find(pluginId, 'createPage', '', request.requestKey), fingerprint,
        ));
        if (previous) {
          const { page } = await ownPage(pluginId, previous.id);
          return { ...page, viewId: binding.viewId };
        }
        const receipt = newReceipt(pluginId, 'createPage', '', request.requestKey, fingerprint, binding);
        await exclusive(() => createPage(receipt, title, () => assertPageBinding(pluginId, binding)));
        const { page } = await ownPage(pluginId, receipt.id);
        return { ...page, viewId: binding.viewId };
      })),
    updatePage: (pluginId: string, request: UpdatePluginPageTask) =>
      completeOperation(() => lifecycle(pluginId, async () => {
        const { updatePage } = deps;
        if (!updatePage) return fail('HOST_NOT_READY', 'Plugin page tasks are unavailable');
        const { binding } = await ownPage(pluginId, request.taskId);
        await updatePage(request.taskId, {
          title: request.title?.trim(),
          hoverText: typeof request.hoverText === 'string' ? request.hoverText.trim().replace(/\s+/gu, ' ') : request.hoverText,
          preview: typeof request.preview === 'string' ? request.preview.trim() : request.preview,
          phase: request.phase,
          unread: request.unread,
        }, () => assertPageBinding(pluginId, binding), { ...binding, pluginId });
        const { page } = await ownPage(pluginId, request.taskId);
        return { ...page, viewId: binding.viewId };
      })),
    setTeamPlan: (pluginId: string, taskId: string, plan: PluginTeamPlan) => exclusive(async () => {
      if (!isPluginTeamPlanWithinBudget(plan)) return fail('INVALID_REQUEST', 'Team plan exceeds the supported size');
      await ownTask(pluginId,taskId);
      const row = (await deps.store.get(taskId))!;
      const data = readPluginTaskPlanReceipt(row.payload);
      if (data.teamPlan && hash(data.teamPlan) !== hash(plan)) {
        return fail('IDEMPOTENCY_CONFLICT', 'Team plan is immutable');
      }
      if (data.teamPlan) return {ok:true};
      if ((await deps.store.forSession(taskId)).length) return fail('TASK_BUSY', 'Register the team plan before sending input');
      const observed = await deps.inspect(taskId);
      if (observed.execution || observed.pending.length) return fail('TASK_BUSY', 'Register the team plan before starting work');
      await deps.assertTeamPlanUnstarted?.(taskId);
      deps.assertAuthorized(pluginId);
      await save(row,{...data,teamPlan:plan});
      return {ok:true};
    }),
    assertDispatch,
    followImProject: (pluginId: string, request: { taskId: string; expectedRevision: number; imProject: string; imOverride?: PluginImProjectOverride }) => completeOperation(() => lifecycle(pluginId, async () => {
      const effective: { route?: PluginTaskRoute; permissionMode?: GhostErrandPermissionMode } = {};
      const matchesRoute = (task: PluginTaskView) => !!effective.route && (['agentKind', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId'] as const)
        .every(key => task.resolvedConfig[key] === effective.route![key]);
      const readIdleTask = async (allowArchived = false) => {
        const task = await ownTask(pluginId, request.taskId);
        const resumable = task.status === 'active' || (allowArchived && task.status === 'archived');
        if (!resumable || deps.isBusy?.(task.taskId)) return fail('TASK_BUSY', 'Wait for the current task to finish');
        return task;
      };
      const { initial, initialModelGroupId } = await exclusive(async () => {
        const task = await readIdleTask(Boolean(deps.restoreArchived));
        if (task.revision !== request.expectedRevision) return fail('STALE_REVISION', 'Task settings changed');
        return { initial: task, initialModelGroupId: deps.readModelGroupId?.(task.taskId) };
      });
      let expectedRevision = request.expectedRevision;
      const sameNonStatusConfig = (task: PluginTaskView) =>
        (['agentKind', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId'] as const)
          .every(key => task.resolvedConfig[key] === initial.resolvedConfig[key]) &&
        task.workingDir === initial.workingDir &&
        task.workspaceKind === initial.workspaceKind &&
        task.planModeEnabled === initial.planModeEnabled &&
        task.permissionMode === initial.permissionMode &&
        deps.readModelGroupId?.(task.taskId) === initialModelGroupId;
      const assertTask = async (allowArchived = false) => {
        const task = await readIdleTask(allowArchived);
        if (task.revision !== expectedRevision && !(matchesRoute(task) &&
          task.workingDir === initial.workingDir && task.workspaceKind === initial.workspaceKind &&
          task.planModeEnabled === initial.planModeEnabled &&
          (task.permissionMode === initial.permissionMode || task.permissionMode === effective.permissionMode)))
          return fail('STALE_REVISION', 'Task settings changed');
        return task;
      };
      if (!deps.resolveImProject) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
      const requestedGroup = request.imOverride?.route?.modelGroup;
      const keptOverrideGroup = Boolean(requestedGroup && initialModelGroupId === requestedGroup);
      const selectedRoute = keptOverrideGroup
        ? { ...initial.resolvedConfig, modelGroup: requestedGroup }
        : request.imOverride?.route && await deps.resolveRoute(pluginId, request.imOverride.route, undefined, 'switch');
      let selected = await deps.resolveImProject(pluginId, request.imProject, selectedRoute);
      const projectSmartRoute = !request.imOverride?.route && selected.route.modelGroup && initialModelGroupId === selected.route.modelGroup
        ? selected.route
        : undefined;
      if (projectSmartRoute) {
        selected = { ...selected, route: { ...initial.resolvedConfig, modelGroup: projectSmartRoute.modelGroup } };
      }
      const keptSmartRouteGroup = keptOverrideGroup ? requestedGroup : projectSmartRoute?.modelGroup;
      const override = await resolveImOverride(pluginId, request.imProject, selected, request.imOverride);
      Object.assign(effective, { route: override.route, permissionMode: override.permissionMode });
      const assertUnchanged = async (allowArchived = false) => {
        const task = await assertTask(allowArchived);
        selected.assertCurrent();
        if (!selected.matches(task)) return fail('PROJECT_MISMATCH', 'Start a new task in the selected project');
        await override.assertPermission();
        const ceiling = deps.readPermissionMode(pluginId);
        if (ceiling !== undefined && !isPluginTaskPermissionAllowed(override.permissionMode, ceiling))
          return fail('PERMISSION_DENIED', 'Project permission exceeds plugin dispatch policy');
        return task;
      };
      let task = await exclusive(() => assertUnchanged(initial.status === 'archived'));
      const recordProject = () => exclusive(async () => {
        await ownTask(pluginId, task.taskId);
        selected.assertCurrent();
        const row = (await deps.store.get(task.taskId))!;
        const data = JSON.parse(row.payload);
        const { imPermissionGrant: previousGrant, imProjectTransition, ...rest } = data;
        const next = { ...rest, imProject: request.imProject, ...(override.grant ? { imPermissionGrant: override.grant } : {}) };
        if (data.imProject !== next.imProject || previousGrant !== override.grant || imProjectTransition) await save(row, next);
      });
      const same = (['agentKind', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId'] as const)
        .every(key => task.resolvedConfig[key] === override.route[key]) && task.permissionMode === override.permissionMode
        && deps.readModelGroupId?.(task.taskId) === override.route.modelGroup;
      if (!same && !deps.setModel) return fail('HOST_NOT_READY', 'Task model service is unavailable');
      updatingImProjects.add(task.taskId);
      let stagedProject = false;
      try {
        if (task.status === 'archived') {
          if (!deps.restoreArchived) return fail('TASK_BUSY', 'Wait for the current task to finish');
          const restored = await deps.restoreArchived(task.taskId, async () => {
            const current = await ownTask(pluginId, task.taskId);
            if (deps.isBusy?.(task.taskId)) return fail('TASK_BUSY', 'Wait for the current task to finish');
            if (current.status === 'archived') {
              if (current.revision !== expectedRevision) return fail('STALE_REVISION', 'Task settings changed');
            } else if (current.status !== 'active' || !sameNonStatusConfig(current)) {
              return fail('STALE_REVISION', 'Task settings changed');
            }
            selected.assertCurrent();
            if (!selected.matches(current)) return fail('PROJECT_MISMATCH', 'Start a new task in the selected project');
            await override.assertPermission();
            const ceiling = deps.readPermissionMode(pluginId);
            if (ceiling !== undefined && !isPluginTaskPermissionAllowed(override.permissionMode, ceiling))
              return fail('PERMISSION_DENIED', 'Project permission exceeds plugin dispatch policy');
          }, () => {
            deps.assertCurrent();
            deps.assertAuthorized(pluginId);
            selected.assertCurrent();
            if (deps.isBusy?.(task.taskId)) return fail('TASK_BUSY', 'Wait for the current task to finish');
          });
          if (!restored) return fail('PROJECT_MISMATCH', 'Archived task directory is unavailable; start a new task');
          task = await exclusive(async () => {
            const current = await readIdleTask(false);
            if (!sameNonStatusConfig(current)) return fail('STALE_REVISION', 'Task settings changed');
            selected.assertCurrent();
            if (!selected.matches(current)) return fail('PROJECT_MISMATCH', 'Start a new task in the selected project');
            await override.assertPermission();
            const ceiling = deps.readPermissionMode(pluginId);
            if (ceiling !== undefined && !isPluginTaskPermissionAllowed(override.permissionMode, ceiling))
              return fail('PERMISSION_DENIED', 'Project permission exceeds plugin dispatch policy');
            return current;
          });
          expectedRevision = task.revision;
        }
        if (!same && override.grant) await exclusive(async () => {
          await assertUnchanged();
          const row = (await deps.store.get(task.taskId))!;
          const data = JSON.parse(row.payload);
          if (data.imProject === undefined && data.imProjectTransition === undefined) {
            await save(row, { ...data, imProjectTransition: { project: request.imProject, previousPermission: task.permissionMode } });
            stagedProject = true;
          }
        });
        let result: { status: string };
        if (same) {
          result = { status: 'unchanged' };
        } else {
          const applyRoute = (targetRoute: PluginTaskRoute) => deps.setModel!(
            task.taskId,
            targetRoute,
            async () => { await exclusive(assertUnchanged); },
            task.permissionMode === override.permissionMode ? undefined : override.permissionMode,
            targetRoute.modelGroup ? undefined : { detachModelGroup: true },
          );
          try {
            result = await applyRoute(override.route);
          } catch (error) {
            if (!(error instanceof PluginTaskError && error.code === 'ROUTE_UNAVAILABLE') || !keptSmartRouteGroup) {
              throw error;
            }
            const autoSwitch = deps.isModelGroupAutoSwitchEnabled
              ? await deps.isModelGroupAutoSwitchEnabled(keptSmartRouteGroup)
              : true;
            if (!autoSwitch) throw error;
            const replacement = keptOverrideGroup
              ? await deps.resolveRoute(pluginId, request.imOverride!.route, undefined, 'switch')
              : projectSmartRoute!;
            effective.route = replacement;
            result = await applyRoute(replacement);
          }
        }
        await recordProject();
        return { ...result, task: await exclusive(() => ownTask(pluginId, task.taskId)) };
      } catch (error) {
        if (stagedProject) await exclusive(async () => {
          const current = await ownTask(pluginId, task.taskId);
          if (current.permissionMode !== task.permissionMode) return;
          const row = (await deps.store.get(task.taskId))!;
          const { imProjectTransition, ...data } = JSON.parse(row.payload);
          if (imProjectTransition?.project === request.imProject) await save(row, data);
        }).catch(() => { });
        throw error;
      } finally {
        updatingImProjects.delete(task.taskId);
      }
    })),
    imProjectConfig: async (pluginId: string, imProject: string) => {
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      if (!deps.resolveImProject) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
      const project = await deps.resolveImProject(pluginId, imProject);
      project.assertCurrent();
      return { imProject, label: project.label, route: project.route, permissionMode: project.permissionMode };
    },
    imProjectPermission: async (pluginId: string, imProject: string) => {
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      if (!deps.resolveImProjectPermission) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
      const project = await deps.resolveImProjectPermission(pluginId, imProject);
      project.assertCurrent();
      return project;
    },
    recordImPermissionGrant: (pluginId: string, imProject: string, permissionMode: PluginTaskPermissionMode) => exclusive(async () => {
      deps.assertAuthorized(pluginId);
      const grantId = id();
      await deps.store.insert(newReceipt(pluginId, 'imPermission', imProject, grantId, hash([imProject, permissionMode]), { permissionMode }, grantId));
      return grantId;
    }),
    setModel: (pluginId: string, request: { taskId: string; expectedRevision: number; route: PluginTaskRoute | 'plugin-default' }) => completeOperation(() => lifecycle(pluginId, async () => {
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      const modelFields = ['agentKind', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId'] as const;
      const followDefault = request.route === 'plugin-default';
      const preference = followDefault ? { ...deps.readModelPreference(pluginId) } : undefined;
      const assertUnchanged = async () => {
        const task = await ownTask(pluginId, request.taskId);
        if (task.status !== 'active') return fail('TASK_BUSY', '任务已归档，请先恢复任务');
        if (task.revision !== request.expectedRevision) return fail('STALE_REVISION', '任务配置已变化，请刷新后重试');
        if (preference) {
          const current = deps.readModelPreference(pluginId);
          if (modelFields.some(key => preference[key] !== current[key])
            || preference.modelGroup !== current.modelGroup
            || preference.inheritedDefault !== current.inheritedDefault)
            return fail('STALE_REVISION', '插件模型设置已变化，请重试以使用当前设置');
        }
        return task;
      };
      await exclusive(assertUnchanged);
      const route = await deps.resolveRoute(pluginId, request.route === 'plugin-default' ? undefined : request.route, undefined, 'switch');
      const task = await exclusive(assertUnchanged);
      if (followDefault && modelFields.every(key => task.resolvedConfig[key] === route[key])
        && deps.readModelGroupId?.(task.taskId) === route.modelGroup) return { status: 'unchanged', task };
      if (!deps.setModel) return fail('HOST_NOT_READY', '任务模型服务尚未就绪');
      const result = await deps.setModel(request.taskId, route, async () => { await exclusive(assertUnchanged); });
      return { ...result, task: await exclusive(() => ownTask(pluginId, request.taskId)) };
    })),
    get: (pluginId: string, taskId: string) => exclusive(() => ownTask(pluginId, taskId)),
    setHidden: (pluginId: string, request: { taskId: string; hidden: boolean }) => exclusive(async () => {
      assertHiddenTasksAllowed(pluginId);
      const task = await ownTask(pluginId, request.taskId);
      if (!deps.setHidden) return fail('HOST_NOT_READY', 'Task visibility service is not ready');
      if (task.hidden !== request.hidden) {
        await deps.setHidden(request.taskId, request.hidden, () => {
          deps.assertCurrent();
          deps.assertAuthorized(pluginId);
          assertHiddenTasksAllowed(pluginId);
        });
      }
      return ownTask(pluginId, request.taskId);
    }),
    archive: (pluginId: string, request: { taskId: string }) => exclusive(async () => {
      const task = await ownTask(pluginId, request.taskId);
      if (task.status === 'archived') return task;
      if (!deps.archive) return fail('HOST_NOT_READY', 'Task archive service is not ready');
      const observed = await deps.inspect(request.taskId);
      if (observed.execution || observed.pending.length) return fail('TASK_BUSY', 'The task is still working');
      await deps.archive(request.taskId, () => {
        deps.assertCurrent();
        deps.assertAuthorized(pluginId);
        if (deps.isBusy?.(request.taskId)) throw new PluginTaskError('TASK_BUSY', 'The task is still working');
      });
      return ownTask(pluginId, request.taskId);
    }),
    list: (pluginId: string, after = '', limit = 50) =>
      exclusive(async () => {
        deps.assertAuthorized(pluginId);
        const rows = await deps.store.list(pluginId, 'create', null, after, limit);
        const items = [];
        for (const row of rows) {
          if (row.payload !== '' && !ownsTaskReceipt(row, pluginId)) continue;
          const view = await deps.readSession(row.id);
          if (view && view.status !== 'deleted') items.push({ ...view, hidden: view.hidden === true });
        }
        return { items, nextCursor: rows.length === limit ? rows.at(-1)!.id : null };
      }),
    send: async (
      pluginId: string,
      request: { taskId: string; requestKey: string; expectedRevision: number; text: string; context?: string; attachments?: PluginMessageAttachment[]; contextAttachments?: PluginMessageAttachment[]; invocationId?: string; relay?: PluginTaskMessageRelay; followUps?: true; lane?: PluginImTaskRoute },
    ): Promise<PluginTaskRun> => completeOperation(async () => {
      const captured = request.lane && await captureImAdmission(pluginId, request.lane, request.taskId);
      if (captured && !captured.admission.restricted && !isPairedPluginImSender(captured.lane, request.relay))
        return fail('PERMISSION_DENIED', 'IM sender does not match the paired direct route');
      const imAdmission = captured ? captured.admission : undefined;
      const relay = captured && request.relay
        ? { ...request.relay, chatType: captured.lane.chatType, sender: { ...request.relay.sender, isOwner: !captured.admission.restricted } }
        : request.relay;
      const readTask = () => imAdmission
        ? readLaneTask(pluginId, request.taskId, imAdmission)
        : ownTask(pluginId, request.taskId);
      return withParsedPluginMessageAttachments(request.attachments, async (images, contextItems) => {
      const admission = await exclusive(async () => {
        const view = await readTask();
        const contentIdentity: unknown[] = images.length
          ? [request.text, request.expectedRevision, images.map(({ hash, name }) => [hash, name])]
          : [request.text, request.expectedRevision];
        if (request.context) contentIdentity.push({ context: request.context });
        if (relay) contentIdentity.push({ relay });
        if (imAdmission) contentIdentity.push({ imAdmission });
        if (contextItems.length) contentIdentity.push({ contextAttachments: contextItems.map(({ hash, name }) => [hash, name]) });
        if (request.followUps === true) contentIdentity.push({ followUps: true });
        const fingerprint = hash(request.invocationId === undefined ? contentIdentity : [...contentIdentity, request.invocationId]);
        const previous = replay(
          await deps.store.find(pluginId, 'send', request.taskId, request.requestKey),
          fingerprint,
        );
        if (imAdmission) await assertLane(pluginId, view.taskId, imAdmission);
        if (previous)
          return { run: publicRun(JSON.parse(previous.payload) as StoredPluginTaskRun), dispatch: false as const };
        const assertPlanCurrent = capturePlanGuard(view.taskId);
        if (!imAdmission && !isTaskPermissionAllowed(pluginId, view)) return fail('PERMISSION_DENIED', 'Task permission exceeds plugin dispatch policy');
        if (view.status !== 'active')
          return fail('TASK_BUSY', 'Archived tasks cannot accept input');
        if ((captured ? captured.lane.revision : view.revision) !== request.expectedRevision)
          return fail('REVISION_CONFLICT', 'Task configuration changed');
        return { view, fingerprint, assertPlanCurrent, dispatch: true as const };
      });
      if (!admission.dispatch) return admission.run;
      const boundModelGroupId = deps.readModelGroupId?.(admission.view.taskId);
      const isBoundAutoSwitchEnabled = async (groupId: string | undefined): Promise<boolean> => {
        if (!groupId) return false;
        return deps.isModelGroupAutoSwitchEnabled
          ? Boolean(await deps.isModelGroupAutoSwitchEnabled(groupId))
          : true;
      };
      let acceptedModelGroup: string | undefined;
      try {
        await deps.resolveRoute(pluginId, admission.view.resolvedConfig);
        if (boundModelGroupId && (await isBoundAutoSwitchEnabled(boundModelGroupId))) {
          acceptedModelGroup = boundModelGroupId;
        }
      } catch (error) {
        if (!(error instanceof PluginTaskError && error.code === 'ROUTE_UNAVAILABLE') || !boundModelGroupId) {
          throw error;
        }
        if (!(await isBoundAutoSwitchEnabled(boundModelGroupId))) throw error;
        await deps.resolveRoute(
          pluginId,
          { ...admission.view.resolvedConfig, modelGroup: boundModelGroupId },
          undefined,
          'switch',
        );
        acceptedModelGroup = boundModelGroupId;
      }
      const prepared = await exclusive(async () => {
        const { view, fingerprint, assertPlanCurrent } = admission;
        await readTask();
        const previous = replay(
          await deps.store.find(pluginId, 'send', request.taskId, request.requestKey), fingerprint,
        );
        if (imAdmission) await assertLane(pluginId, view.taskId, imAdmission);
        if (previous) return { run: publicRun(JSON.parse(previous.payload) as StoredPluginTaskRun), dispatch: false as const };
        const current = await assertDispatch(pluginId, view.taskId, assertPlanCurrent, imAdmission);
        if (current.revision !== view.revision || hash(current.resolvedConfig) !== hash(view.resolvedConfig))
          return fail('REVISION_CONFLICT', 'Task configuration changed');
        if (acceptedModelGroup && deps.readModelGroupId?.(view.taskId) !== acceptedModelGroup)
          return fail('REVISION_CONFLICT', 'Task configuration changed');
        const runId = id();
        const invocationId = deps.prepareInvocation?.(pluginId, runId, request.invocationId, 'tasks.send', view.taskId);
        const run: StoredPluginTaskRun = {
          runId,
          taskId: view.taskId,
          inputMessageId: `plugin-task:${runId}`,
          status: 'queued',
          acceptedAt: now(),
          ...(invocationId ? { invocationId } : {}),
          acceptedConfig: view.resolvedConfig,
          ...(acceptedModelGroup ? { acceptedModelGroup } : {}),
          ...(imAdmission ? { imAdmission } : {}),
          ...(captured ? { imLaneRevision: request.expectedRevision } : {}),
          usage: { status: 'unavailable', reason: 'Per-input usage has not been reconciled.' },
          ...(request.followUps === true ? { followUps: { tasks: 0 } } : {}),
        };
        const creation = await deps.store.get(view.taskId);
        const autoTitle = !!creation && readPluginTaskPlanReceipt(creation.payload).autoTitle === true;
        if (imAdmission) await assertLane(pluginId, view.taskId, imAdmission, request.expectedRevision);
        deps.assertAuthorized(pluginId);
        assertPlanCurrent();
        await deps.store.insert(
          newReceipt(pluginId, 'send', view.taskId, request.requestKey, fingerprint, run, runId),
        );
        return { run, dispatch: true as const, assertPlanCurrent, autoTitle };
      });
      if (!prepared.dispatch) return prepared.run;
      let failure: 'failed' | 'reconciling' | undefined;
      let dispatchStarted = false;
      try {
        await assertDispatch(pluginId, prepared.run.taskId, prepared.assertPlanCurrent, imAdmission);
        if (imAdmission) await assertLane(pluginId, prepared.run.taskId, imAdmission, request.expectedRevision);
        prepared.assertPlanCurrent();
        dispatchStarted = true;
        const { taskId, inputMessageId } = prepared.run;
        const outcome = await (imAdmission
          ? deps.dispatch(pluginId, taskId, inputMessageId, request.text, images, request.context, relay, contextItems, imAdmission)
          : contextItems.length
          ? deps.dispatch(pluginId, taskId, inputMessageId, request.text, images, request.context, relay, contextItems)
          : relay
            ? deps.dispatch(pluginId, taskId, inputMessageId, request.text, images, request.context, relay)
            : deps.dispatch(pluginId, taskId, inputMessageId, request.text, images, request.context));
        if (!outcome.ok) failure = 'failed';
        else {
          if (prepared.run.invocationId) {
            try { deps.acceptInvocation?.(pluginId, prepared.run.invocationId, prepared.run.runId); } catch { }
          }
          if (prepared.autoTitle && request.text) {
            try { deps.scheduleAutoTitle?.(pluginId, prepared.run.taskId, request.text, request.text); }
            catch { }
          }
        }
      } catch {
        failure = dispatchStarted ? 'reconciling' : 'failed';
      }
      return exclusive(async () => {
        const row = await ownRun(pluginId, prepared.run.runId);
        const run = JSON.parse(row.payload) as StoredPluginTaskRun;
        if (failure && !terminal(run) && run.status === 'queued') {
          run.status = failure;
          run.error =
            failure === 'failed'
              ? 'Input was not accepted by the host.'
              : 'Dispatch outcome is unknown; this request will not be replayed.';
          await save(row, run);
        }
        return publicRun(run);
      });
    }, request.contextAttachments).catch(error => {
      const code = (error as { code?: unknown } | null)?.code;
      if (!(error instanceof PluginTaskError) && (code === 'INVALID_ATTACHMENTS' || code === 'TASK_BUSY'))
        throw new PluginTaskError(code, code, code === 'TASK_BUSY');
      throw error;
      });
    }),
    getRun: async (pluginId: string, runId: string, route?: PluginImTaskRoute): Promise<PluginTaskRun> => {
      const captured = route && await captureImAdmission(pluginId, route);
      const row = await exclusive(() => ownRun(pluginId, runId));
      assertRunAccess(row, captured ? captured.admission : undefined);
      const run = await reconcile(row);
      if (captured) await assertLane(pluginId, run.taskId, captured.admission);
      if (run.status !== 'running' || !run.execution || !deps.readLivePreview) return run;
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      const live = captured ? deps.readLivePreview(run.taskId, run.inputMessageId) : deps.readLivePreview(run.taskId);
      if (!live.text || !isSameSessionExecution(live.execution, run.execution)) return run;
      let text = stripInternalWebCitations(live.text);
      if (text.length > PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS) {
        const end = PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS;
        text = text.slice(0, /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end);
      }
      return text ? { ...run, preview: { text } } : run;
    },
    listRuns: async (pluginId: string, taskId: string, after = '', limit = 50, route?: PluginImTaskRoute) => {
      const captured = route && await captureImAdmission(pluginId, route, taskId);
      const admission = captured ? captured.admission : undefined;
      const readTask = () => admission ? readLaneTask(pluginId, taskId, admission) : ownTask(pluginId, taskId);
      const rows = await exclusive(async () => {
        await readTask();
        return deps.store.list(pluginId, 'send', taskId, after, limit);
      });
      const scoped = rows.filter(row => hash((JSON.parse(row.payload) as StoredPluginTaskRun).imAdmission ?? null) === hash(admission ?? null));
      const items = await Promise.all(scoped.map(reconcile));
      await exclusive(readTask);
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      return { items, nextCursor: rows.length === limit ? rows.at(-1)!.id : null };
    },
    cancel: (pluginId: string, runId: string, route?: PluginImTaskRoute): Promise<PluginTaskRun> => completeOperation(async () => {
      const captured = route && await captureImAdmission(pluginId, route);
      const admission = captured ? captured.admission : undefined;
      const prepared = await exclusive(async () => {
        const row = await ownRun(pluginId, runId);
        assertRunAccess(row, admission);
        const run = JSON.parse(row.payload) as StoredPluginTaskRun;
        if (terminal(run)) return run;
        if (run.followUpOf) return fail('INVALID_REQUEST', 'A follow-up run cannot be cancelled by the plugin');
        deps.assertAuthorized(pluginId);
        run.status = 'stopping';
        await save(row, run);
        return run;
      });
      const validate = admission ? async () => { await assertLane(pluginId, prepared.taskId, admission); } : undefined;
      await validate?.();
      if (terminal(prepared)) {
        if (prepared.status === 'failed' && !prepared.execution && !prepared.followUpOf) {
          if (validate) await deps.cancel(pluginId, prepared.taskId, [prepared.inputMessageId], undefined, 'withdraw-failed', validate);
          else await deps.cancel(pluginId, prepared.taskId, [prepared.inputMessageId], undefined, 'withdraw-failed');
        }
        return publicRun(prepared);
      }
      deps.assertAuthorized(pluginId);
      const inputIds = [prepared.inputMessageId, ...(prepared.inputClientIds ?? [])];
      const outcome = validate
        ? await deps.cancel(pluginId, prepared.taskId, inputIds, prepared.execution, undefined, validate)
        : await deps.cancel(pluginId, prepared.taskId, inputIds, prepared.execution);
      return exclusive(async () => {
        const row = await ownRun(pluginId, runId);
        assertRunAccess(row, admission);
        const run = JSON.parse(row.payload) as StoredPluginTaskRun;
        if (terminal(run)) return publicRun(run);
        run.status = outcome === 'stale' ? 'reconciling' : outcome;
        if (outcome === 'cancelled') run.completedAt = now();
        await save(row, run);
        return publicRun(run);
      });
    }),
    noteOpenedTask: (openerTaskId: string, inputClientIds: readonly string[], openedTaskId: string) =>
      exclusive(async () => {
        if (!inputClientIds.length || openerTaskId === openedTaskId) return;
        for (const row of await deps.store.forSession(openerTaskId)) {
          const run = JSON.parse(row.payload) as StoredPluginTaskRun;
          if (!run.followUps || terminal(run) || !inputClientIds.some(value => ownsInput(run, value))) continue;
          try {
            if (run.imAdmission) await assertLane(row.pluginId, openerTaskId, run.imAdmission);
            else await ownTask(row.pluginId, openerTaskId);
          } catch { continue; }
          if (await deps.store.find(row.pluginId, 'followUp', openedTaskId, run.runId)) continue;
          const relay = await deps.readInputRelay?.(openerTaskId, [run.inputMessageId, ...(run.inputClientIds ?? [])])
            .catch(() => undefined);
          if (run.imAdmission) await assertLane(row.pluginId, openerTaskId, run.imAdmission);
          await deps.store.insert(newReceipt(row.pluginId, 'followUp', openedTaskId, run.runId, '',
            { openerTaskId, runId: run.runId, ...(relay ? { relay } : {}) }));
          run.followUps = { tasks: run.followUps.tasks + 1, until: now() + PLUGIN_TASK_FOLLOW_UP_MS };
          await save(row, run);
        }
      }),
    openFollowUp: (senderTaskId: string, targetTaskId: string, deliveryId?: string) =>
      enqueue(async (): Promise<PluginTaskFollowUp | undefined> => {
        const deliveryKey = deliveryId && `remote-follow-up:${hash([senderTaskId, deliveryId])}`;
        let prepared;
        try {
          deps.assertCurrent();
          prepared = await prepareFollowUp(senderTaskId, targetTaskId, deliveryKey);
          deps.assertCurrent();
          if (prepared?.receipt) deps.assertAuthorized(prepared.receipt.pluginId);
          if (prepared?.admission) {
            try { await assertLane(prepared.followUp.pluginId, targetTaskId, prepared.admission); }
            catch (error) { throw new PluginFollowUpLookupError('IM follow-up authorization changed', { cause: error }); }
          }
        } catch (error) {
          if (error instanceof PluginFollowUpLookupError) throw error;
          if (deliveryKey) throw new PluginFollowUpLookupError('Plugin follow-up lookup unavailable', { cause: error });
          throw error;
        }
        try {
          if (prepared?.receipt) await deps.store.insert(prepared.receipt);
          if (prepared?.admission) await assertLane(prepared.followUp.pluginId, targetTaskId, prepared.admission);
        } catch (error) {
          if (prepared?.admission) throw new PluginFollowUpLookupError('IM follow-up could not be admitted', { cause: error });
          throw error;
        }
        return prepared?.followUp;
      }),
    abandonFollowUp: (runId: string) =>
      exclusive(async () => {
        const row = await deps.store.get(runId);
        if (!row || row.operation !== 'send') return;
        const run = JSON.parse(row.payload) as PluginTaskRun;
        if (!run.followUpOf || terminal(run) || run.execution) return;
        run.status = 'failed';
        run.error = 'The word back was not delivered.';
        run.completedAt = now();
        await save(row, run);
      }),
    accept: (taskId: string, item: OwnedQueuedInput, execution: SessionExecutionIdentity, interruptedInputId?: string) =>
      completeOperation(async () => {
        const followUps: PluginTaskReceipt[] = [];
        const admissions = await exclusive(async () => {
          const prepared = [];
          for (const row of await deps.store.forSession(taskId)) {
            const run = JSON.parse(row.payload) as StoredPluginTaskRun;
            const resumed = interruptedInputMatches(run, interruptedInputId)
              && run.execution?.instanceId !== execution.instanceId;
            if (!queuedInputBelongsTo(item, (clientId) => ownsInput(run, clientId))) {
              if (!resumed || !ownsTaskReceipt(await deps.store.get(taskId), row.pluginId)) continue;
              try {
                deps.assertAuthorized(row.pluginId);
              } catch (error) {
                if (!(error instanceof PluginTaskError && error.code === 'PERMISSION_DENIED')) throw error;
                deps.assertCurrent();
                continue;
              }
            }
            if (run.followUpOf) { followUps.push(row); continue; }
            if (terminal(run) || run.status === 'stopping') {
              if (
                item.clientId !== run.inputMessageId &&
                !run.inputClientIds?.includes(item.clientId)
              )
                continue;
              return fail('REQUEST_EXPIRED', 'Input was already settled');
            }
            const assertPlanCurrent = capturePlanGuard(taskId, execution);
            if (run.imAdmission) await assertLane(row.pluginId, taskId, run.imAdmission, run.imLaneRevision);
            const view = run.imAdmission
              ? await readLaneTask(row.pluginId, taskId, run.imAdmission)
              : await ownTask(row.pluginId, taskId);
            assertPlanCurrent();
            if (view.status !== 'active') return fail('TASK_BUSY', 'Archived tasks cannot accept input');
            if (!run.imAdmission && !isTaskPermissionAllowed(row.pluginId, view))
              return fail('PERMISSION_DENIED', 'Task permission exceeds plugin dispatch policy');
            const routeChanged = hash(view.resolvedConfig) !== hash(run.acceptedConfig);
            let effectiveConfig = run.acceptedConfig;
            let smartRouteSwitched = false;
            if (routeChanged) {
              const currentModelGroupId = deps.readModelGroupId?.(taskId);
              if (!run.acceptedModelGroup || currentModelGroupId !== run.acceptedModelGroup) {
                return fail('ROUTE_UNAVAILABLE', 'Accepted route changed before dispatch');
              }
              effectiveConfig = view.resolvedConfig;
              smartRouteSwitched = true;
            }
            prepared.push({ row, run, assertPlanCurrent, effectiveConfig, smartRouteSwitched, resumed });
          }
          if (prepared.length > 1 && prepared.some(entry => entry.resumed))
            return fail('REQUEST_EXPIRED', 'Interrupted input has ambiguous ownership');
          return prepared;
        });
        for (const { row, run, effectiveConfig, smartRouteSwitched } of admissions) {
          if (smartRouteSwitched && run.acceptedModelGroup) {
            const allowed = deps.isModelGroupAutoSwitchEnabled
              ? Boolean(await deps.isModelGroupAutoSwitchEnabled(run.acceptedModelGroup))
              : true;
            if (!allowed) fail('ROUTE_UNAVAILABLE', 'Accepted route changed before dispatch');
          }
          await deps.resolveRoute(row.pluginId, effectiveConfig);
        }
        return exclusive(async () => {
          for (const admission of admissions) {
            const row = await ownRun(admission.row.pluginId, admission.row.id);
            const run = JSON.parse(row.payload) as StoredPluginTaskRun;
            if (terminal(run) || run.status === 'stopping') return fail('REQUEST_EXPIRED', 'Input was already settled');
            if (admission.resumed && row.revision !== admission.row.revision)
              return fail('REQUEST_EXPIRED', 'Interrupted input changed before dispatch');
            const assertPlanCurrent = admission.assertPlanCurrent;
            const view = await assertDispatch(row.pluginId, taskId, assertPlanCurrent, run.imAdmission);
            if (run.imAdmission) await assertLane(row.pluginId, taskId, run.imAdmission, run.imLaneRevision);
            if (
              hash(view.resolvedConfig) !== hash(admission.effectiveConfig)
              || hash(run.acceptedConfig) !== hash(admission.run.acceptedConfig)
              || (admission.smartRouteSwitched && deps.readModelGroupId?.(taskId) !== run.acceptedModelGroup)
            )
              return fail('ROUTE_UNAVAILABLE', 'Accepted route changed before dispatch');
            assertPlanCurrent();
            if (admission.smartRouteSwitched) run.acceptedConfig = admission.effectiveConfig;
            run.inputClientIds = [...new Set([...(run.inputClientIds ?? []), item.clientId])];
            run.execution = execution;
            run.status = 'running';
            await save(row, run);
            if (run.invocationId) {
              try { deps.acceptInvocation?.(row.pluginId, run.invocationId, run.runId); } catch { }
            }
            await assertDispatch(row.pluginId, taskId, assertPlanCurrent, run.imAdmission);
            if (run.imAdmission) await assertLane(row.pluginId, taskId, run.imAdmission, run.imLaneRevision);
            assertPlanCurrent();
          }
          for (const pending of followUps) await followUpAccepted(pending, taskId, item, execution);
        });
      }),
    settle: (
      taskId: string,
      execution: SessionExecutionIdentity,
      status: 'completed' | 'failed' | 'cancelled' | 'interrupted',
      outputMessageId?: string,
    ) =>
      exclusive(async () => {
        for (const row of await deps.store.forSession(taskId)) {
          const run = JSON.parse(row.payload) as PluginTaskRun;
          if (terminal(run) || !isSameSessionExecution(run.execution, execution)) continue;
          run.status = status;
          run.completedAt = now();
          if (outputMessageId) run.outputMessageId = outputMessageId;
          await save(row, run);
        }
      }),
    discard: (taskId: string, item: OwnedQueuedInput, status: 'cancelled' | 'failed',
      withdrawRejected?: () => Promise<void>) =>
      exclusive(async () => {
        for (const row of await deps.store.forSession(taskId)) {
          const run = JSON.parse(row.payload) as PluginTaskRun;
          if (!queuedInputBelongsTo(item, (value) => ownsInput(run, value)))
            continue;
          const latestAccepted = run.inputClientIds?.at(-1);
          if (
            run.execution &&
            latestAccepted &&
            ownsInput(run, item.clientId) &&
            item.clientId !== latestAccepted
          )
            continue;
          if (terminal(run)) {
            if (run.status !== 'failed' || item.clientId !== run.inputMessageId) continue;
          } else {
            run.status = status;
            run.completedAt = now();
            await save(row, run);
          }
          if (status === 'failed' && !run.followUpOf && withdrawRejected) {
            deps.assertCurrent();
            await withdrawRejected();
          }
        }
      }),
  };
}

export type PluginTaskService = ReturnType<typeof createPluginTaskService>;
