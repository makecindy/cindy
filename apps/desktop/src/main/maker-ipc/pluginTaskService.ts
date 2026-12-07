import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Session } from '@cindy/maker-core';
import type { UpdatePluginPageTask } from '@cindy/plugin-protocol';
import { normalizeWorkingDirForComparison } from '../../shared/workingDir.js';
import { GHOST_ERRAND_PERMISSION_MODES, type GhostErrandPermissionMode } from '../../shared/ghost.js';
import type { PluginPageTaskView, PluginImProjectOverride, PluginTaskMessageRelay, PluginTaskPermissionMode, PluginTaskRoute, PluginTaskRun, PluginTaskView, PluginTeamPlan } from '../../shared/pluginTasks.js';
import { isPluginTaskPermissionMode, isPluginTeamPlanWithinBudget, PLUGIN_TASK_FOLLOW_UP_MS, PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS, PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS } from '../../shared/pluginTasks.js';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { readMessageSourcePluginRelay } from '@cindy/maker-shared/message-source';
import type { PluginMessageAttachment } from '../../shared/pluginAttachments.js';
import { withParsedPluginMessageAttachments, type PluginMessageItem } from '../cindy-media/pluginMessageAttachments.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import {
  isSameSessionExecution,
  queuedInputBelongsTo,
  type OwnedQueuedInput,
  type SessionExecutionIdentity,
} from './sessionExecutionOwnership.js';
import { PluginFollowUpLookupError } from './pluginFollowUpLookupError.js';

export interface PluginTaskReceipt {
  id: string;
  pluginId: string;
  /**
   * imPermission: a user-confirmed looser permission for one plugin and IM project (targetId).
   * followUp: a task (targetId) that run `requestKey`'s turn opened; see openFollowUp.
   */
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
  /** Host-only replay lookup, independent of current plugin ownership or the opening link's lifetime. */
  findRemoteFollowUp(targetId: string, deliveryKey: string): Promise<Pick<PluginTaskReceipt, 'id' | 'pluginId'> | undefined>;
  /** `followUp` receipts of one opened task, oldest first. Without it no follow-up runs are made. */
  followUpLinks?(openedTaskId: string): Promise<PluginTaskReceipt[]>;
  insert(row: PluginTaskReceipt): Promise<void>;
  /** Roll back only this new receipt, before any Session INSERT was attempted. */
  discardUncreated(row: PluginTaskReceipt): Promise<void>;
  save(row: PluginTaskReceipt): Promise<void>;
  revokePlugin(pluginId: string): Promise<void>;
  relocatePlugin(from: string, to: string): Promise<void>;
}
export interface PluginPageBinding {
  viewId: string;
  name: string;
  /** Stable origin of this installation. Reapproval and updates do not change it. */
  sourceKey: string;
}

export function parsePluginPageBinding(payload: string): PluginPageBinding | null {
  try {
    const value = JSON.parse(payload);
    return value && typeof value.viewId === 'string' && typeof value.name === 'string' &&
      typeof value.sourceKey === 'string' ? { viewId: value.viewId, name: value.name, sourceKey: value.sourceKey } : null;
  } catch { return null; }
}

export class PluginTaskError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'PluginTaskError';
  }
}
/** Bounds stored batch metadata before parsing; existing receipt fields remain intact. */
export function readPluginTaskPlanReceipt(payload: string): { teamPlan?: PluginTeamPlan; route?: PluginTaskRoute; [key: string]: unknown } {
  if (typeof payload !== 'string' || payload.length > PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS)
    throw new PluginTaskError('INVALID_REQUEST', 'Task receipt exceeds the supported size');
  const data = JSON.parse(payload);
  if (data.teamPlan !== undefined && !isPluginTeamPlanWithinBudget(data.teamPlan))
    throw new PluginTaskError('INVALID_REQUEST', 'Team plan exceeds the supported size');
  return data;
}

/** Service failures must reject the public task API, without exposing internal diagnostics. */
export function assertPluginTaskResult(result: { ok: boolean; errorCode?: string }, message: string): void {
  if (!result.ok) throw new PluginTaskError(result.errorCode || 'HOST_NOT_READY', message);
}
/** A live task cannot exercise more authority than the plugin's current setting. */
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
type StoredPluginTaskRun = PluginTaskRun & { acceptedModelGroup?: string };
const publicRun = (run: StoredPluginTaskRun): PluginTaskRun => {
  if (run.acceptedModelGroup === undefined) return run;
  const { acceptedModelGroup: _omit, ...rest } = run;
  return rest;
};
const ownsInput = (run: PluginTaskRun, value: string) =>
  value === run.inputMessageId || run.inputClientIds?.includes(value) === true;
// Object insertion order is not part of the task API; array order still is.
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data, (_key, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value,
)).digest('hex');
/** Main-only context; never populated from tasks.create's wire request. */
export interface PluginTaskCreateContext {
  taskId: string;
  workingDir?: string;
  assertCurrent(): void;
}
export interface PluginTaskProject {
  workingDir?: string;
  /** Display name (sidebar project name, or the localized chat label); never an identity. */
  label?: string;
  route: PluginTaskRoute;
  permissionMode: GhostErrandPermissionMode;
  assertCurrent(): void;
  matches(task: PluginTaskView): boolean;
}
/** Match the most specific registered project, including its managed worktrees. */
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
  /** Bound to the captured account/database epoch and plugin availability. */
  assertCurrent(): void;
  assertAuthorized(pluginId: string): void;
  /** Undefined only when this plugin has opted out of its Host task card. */
  readPermissionMode(pluginId: string): unknown;
  /** Raw preference fingerprint, including the explicit-local null marker; not an execution route. */
  readModelPreference(pluginId: string): Omit<Partial<PluginTaskRoute>, 'agentDeviceId'> & {
    agentDeviceId?: string | null;
    inheritedDefault?: string;
  };
  resolveRoute(pluginId: string, route?: PluginTaskRoute, callId?: string, purpose?: 'switch'): Promise<PluginTaskRoute>;
  readModelGroupId?(taskId: string): string | undefined;
  /** Whether the given smart route allows automatic switching when its current source becomes unavailable (defaults to true). */
  isModelGroupAutoSwitchEnabled?(groupId: string): Promise<boolean> | boolean;
  resolveImProjectPermission?(pluginId: string, project: string): Promise<Omit<PluginTaskProject, 'route'>>;
  resolveImProject?(pluginId: string, project: string, selectedRoute?: PluginTaskRoute): Promise<PluginTaskProject>;
  /** `granted` is a valid user-confirmed looser permission for this task's conversation, if any. */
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
    /** Background task: the Session row is inserted with hidden_at set (never flashes into lists). */
    hidden?: boolean,
    targetContext?: PluginTaskCreateContext,
    permissionMode?: GhostErrandPermissionMode,
  ): Promise<void>;
  /**
   * Re-checks `agent.hiddenTasks` (with tasks) for this plugin; throws PERMISSION_DENIED.
   * The pipe checks first; the service re-checks behind its receipt queue.
   */
  assertHiddenTasksAllowed?(pluginId: string): void;
  /**
   * Shared Host writer for `sessions.hidden_at` (plugin setHidden and the detail-page reveal).
   * `assertAllowed` runs synchronously right before the write.
   */
  setHidden?(taskId: string, hidden: boolean, assertAllowed: () => void): Promise<void>;
  /** Uninstall fallback: reveal this plugin's background tasks before ownership is revoked. */
  revealPluginTasks?(pluginId: string): Promise<void>;
  /** Host archive writer (same path as the sidebar); `assertAllowed` runs right before the write. */
  archive?(taskId: string, assertAllowed: () => void): Promise<void>;
  /**
   * Restore this plugin's own archived local task under the session route lock before IM
   * continuation. `assertAllowed` rechecks ownership/project/permission inside the lock without
   * entering `exclusive()`; `beforeWrite` runs synchronously right before the status write.
   * Returns false when the archived task's directory is no longer usable (leaving it archived).
   */
  restoreArchived?(taskId: string, assertAllowed: () => Promise<void>, beforeWrite: () => void): Promise<boolean>;
  /** Live execution or queued input right now; read synchronously so it can run under the write lock. */
  isBusy?(taskId: string): boolean;
  /**
   * `route.modelGroup` binds the task to that smart route. `detachModelGroup`: the user chose a
   * concrete model, so the task also leaves its smart route when the model itself is unchanged.
   */
  setModel?(taskId: string, route: PluginTaskRoute, assertCurrent: () => Promise<void>, permissionMode?: GhostErrandPermissionMode,
    options?: { detachModelGroup?: boolean }): Promise<{ status: string }>;
  readSession(taskId: string): Promise<PluginTaskView | null>;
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
    /** Plugin-claimed IM relay; passed only when the request carried one. Host re-sanitizes it. */
    relay?: PluginTaskMessageRelay,
    /** Model-only reference attachments; passed only when the request carried some. */
    contextItems?: PluginMessageItem[],
  ): Promise<{ ok: boolean; message?: string }>;
  inspect(
    taskId: string,
  ): Promise<{ execution: SessionExecutionIdentity | null; pending: readonly OwnedQueuedInput[] }>;
  /**
   * The live execution and its in-flight (unflushed) assistant text block, read together and
   * synchronously so the text can be attributed to exactly one execution. Raw text, not yet cleaned.
   */
  readLivePreview?(taskId: string): { execution: SessionExecutionIdentity | null; text: string | null };
  cancel(
    pluginId: string,
    taskId: string,
    inputClientIds: readonly string[],
    execution?: SessionExecutionIdentity,
    mode?: 'withdraw-failed',
  ): Promise<'cancelled' | 'stopping' | 'stale'>;
  now?: () => number;
  id?: () => string;
  /** Host bookkeeping only; plugins cannot mint or increment usage identities. */
  prepareInvocation?(pluginId: string, id: string, parentId?: string, operation?: string, sessionId?: string): string;
  acceptInvocation?(pluginId: string, id: string): void;
  scheduleAutoTitle?(pluginId: string, taskId: string, text: string, placeholderText: string): void;
  /**
   * The IM relay the Host stamped on one of these stored inputs of the task (a plugin message's
   * `sourcePlugin.relay`, or a follow-up's `origin.pluginReply.relay`); display context only.
   */
  readInputRelay?(taskId: string, inputClientIds: readonly string[]): Promise<PluginTaskMessageRelay | undefined>;
}

/** What the Host delivers a follow-up input under (openFollowUp). */
export interface PluginTaskFollowUp {
  runId: string;
  /** This authenticated delivery already has a receipt. Its original queue admission may be unknown. */
  previousDelivery?: true;
  /** The input's clientId; the coordinator's accept() ties the run to it. */
  clientId: string;
  pluginId: string;
  /** Where the opening run's request came from, for the model's source note. */
  relay?: PluginTaskMessageRelay;
}

/** Uses native input/terminal facts. Never infers completion from idle or the latest assistant. */
export function createPluginTaskService(deps: PluginTaskServiceDeps) {
  const now = deps.now ?? Date.now;
  const id = deps.id ?? randomUUID;
  // One service is retained for a database epoch. Mutations serialize with lifecycle receipts.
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
  // Drain spans the entire dispatch/control operation, without holding the receipt
  // mutex while native dispatch calls accept()/settle() back into this service.
  let operations: Promise<unknown> = Promise.resolve();
  const completeOperation = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = fn();
    operations = Promise.all([operations, result.catch(() => undefined)]).then(() => undefined);
    return result;
  };
  // Creation, model control and uninstall retain their installation order, but
  // provider/native I/O must not hold every plugin's receipt queue.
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
  // The persisted/UI choice can be consumed while Pi is still executing Plan.
  // Keep one live authority across awaits; queued acceptance must also match
  // the runtime selected by the input coordinator, including for cold tasks.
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
  const assertDispatch = async (pluginId: string, taskId: string, assertPlanCurrent = capturePlanGuard(taskId)) => {
    const view = await ownTask(pluginId, taskId);
    deps.assertAuthorized(pluginId);
    assertPlanCurrent();
    if (view.status !== 'active') return fail('TASK_BUSY', 'Archived tasks cannot accept input');
    if (updatingImProjects.has(taskId)) return fail('TASK_BUSY', 'Task settings are updating');
    if (!isTaskPermissionAllowed(pluginId, view))
      return fail('PERMISSION_DENIED', 'Task permission exceeds plugin dispatch policy');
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
    await ownTask(pluginId, row.targetId);
    return row;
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
  /**
   * A looser permission the user confirmed in Cindy's own dialog, for this plugin and project.
   * Uninstall revokes it; another plugin, project or a malformed receipt never counts.
   */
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
  /**
   * One conversation's model and permission inside a shared IM project. The directory always
   * follows the project. A permission looser than the project's needs a grant; stricter is free.
   */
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
    return exclusive(async () => {
      // Native settlement/acceptance may have committed while inspection waited.
      // Re-read behind that same receipt queue, with uninstall ownership checked.
      const latest = await ownRun(row.pluginId, row.id);
      const current = JSON.parse(latest.payload) as StoredPluginTaskRun;
      if (terminal(current) || latest.revision !== row.revision) return publicRun(current);
      if (observed.pending.some((item) => queuedInputBelongsTo(item, (value) => ownsInput(current, value))))
        return publicRun(current);
      if (isSameSessionExecution(observed.execution, current.execution)) return publicRun(current);
      // Lack of a terminal is not success. Never replay an ambiguously dispatched input.
      current.status = 'reconciling';
      current.error = 'No matching live execution or pending input; inspect the task before sending a new request.';
      return publicRun(current);
    });
  };
  /**
   * Under the receipt queue, as accept() dispatches a follow-up's input: the run follows that
   * execution. The plugin's own dispatch checks do not apply (the word is another task's, already
   * accepted for delivery); a plugin that no longer owns the task just loses the run. Never throws.
   */
  const followUpAccepted = async (pending: PluginTaskReceipt, taskId: string, item: OwnedQueuedInput, execution: SessionExecutionIdentity) => {
    try {
      const row = await deps.store.get(pending.id);
      if (!row || row.operation !== 'send') return;
      const run = JSON.parse(row.payload) as PluginTaskRun;
      if (terminal(run) || run.status === 'stopping') return;
      let view: PluginTaskView | undefined;
      try { view = await ownTask(row.pluginId, taskId); } catch { /* Uninstalled, disabled or another account. */ }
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
    } catch { /* Bookkeeping only: the input itself is delivered either way. */ }
  };
  // Read-only preparation. Keep insertion in openFollowUp, outside the lookup-error boundary.
  const prepareFollowUp = async (sender: string, target: string, deliveryKey?: string):
    Promise<{ followUp: PluginTaskFollowUp; receipt?: PluginTaskReceipt } | undefined> => {
    if (deliveryKey) {
      const prior = await deps.store.findRemoteFollowUp(target, deliveryKey);
      deps.assertCurrent();
      if (prior) return { followUp: { runId: prior.id, clientId: `plugin-task:${prior.id}`,
        pluginId: prior.pluginId, previousDelivery: true } };
    }
    if (sender === target || !deps.store.followUpLinks) return undefined;
    const links = await deps.store.followUpLinks(sender);
    for (const link of [...links].reverse()) {
      if (now() - link.createdAt > PLUGIN_TASK_FOLLOW_UP_MS) continue;
      let data: { openerTaskId?: unknown; runId?: unknown; relay?: unknown; ownershipRevoked?: unknown };
      try { data = JSON.parse(link.payload); } catch { continue; }
      if (data?.openerTaskId !== target || typeof data.runId !== 'string' || data.ownershipRevoked === true) continue;
      let view: PluginTaskView;
      try { view = await ownTask(link.pluginId, target); }
      catch (error) {
        if (deliveryKey && !(error instanceof PluginTaskError && ['TASK_NOT_FOUND', 'PERMISSION_DENIED'].includes(error.code))) throw error;
        continue;
      }
      if (view.status !== 'active') continue;
      const runId = id();
      const run: PluginTaskRun = {
        runId,
        taskId: target,
        inputMessageId: `plugin-task:${runId}`,
        status: 'queued',
        acceptedAt: now(),
        acceptedConfig: view.resolvedConfig,
        usage: { status: 'unavailable', reason: 'Per-input usage has not been reconciled.' },
        followUps: { tasks: 0 },
        followUpOf: data.runId,
      };
      const relay = readMessageSourcePluginRelay(data.relay);
      return {
        followUp: { runId, clientId: run.inputMessageId, pluginId: link.pluginId, ...(relay ? { relay } : {}) },
        receipt: newReceipt(link.pluginId, 'send', target, deliveryKey || `follow-up:${runId}`, '', run, runId),
      };
    }
    return undefined;
  };
  return {
    relocatePlugin: (from: string, to: string) => completeOperation(() => lifecycle(from, () => exclusive(async () => {
      await deps.store.relocatePlugin(from, to);
      deps.assertCurrent();
    }))),
    // Host-only native lifecycle work shares send/cancel's drain. Do not use
    // exclusive here: native close callbacks may enqueue receipt writes.
    completeOperation,
    /** Retain receipts and user content, but never reuse an uninstalled installation's ownership. */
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
      // Background tasks must never outlive the detail page that discloses them.
      // Reveal first: a failure aborts the uninstall like a failed revocation.
      await deps.revealPluginTasks?.(pluginId);
      deps.assertCurrent();
      await deps.store.revokePlugin(pluginId);
      deps.assertCurrent();
      await remove();
      if (sourceKey !== undefined) await deps.clearPageActivity?.(pluginId, sourceKey);
    }))),
    /** Account teardown awaits already accepted writes before closing this DB. */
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
        // hidden:false is the default; only a background request changes the fingerprint,
        // so existing visible receipts replay unchanged.
        const input: unknown[] = [request.title, request.route ?? null, ...(request.isolatedWorkspace ? [true] : []), ...(request.callId ? [{ callId: request.callId }] : []), ...(hidden ? [{ hidden: true }] : []), ...(targetContext ? [{ workingDir: targetContext.workingDir }] : []), ...(request.autoTitle ? [{ autoTitle: true }] : []), ...(request.permissionMode !== undefined ? [{ permissionMode: request.permissionMode }] : [])];
        if (request.imProject !== undefined) input.push({ imProject: request.imProject });
        const fingerprint = hash(input);
        const previous = await exclusive(async () => replay(
          await deps.store.find(pluginId, 'create', '', request.requestKey),
          fingerprint,
          // Preserve exact retries of receipts written by earlier development builds.
          createHash('sha256').update(JSON.stringify(input)).digest('hex'),
        ));
        if (previous) {
          // Do not recreate a deleted/ambiguous task on replay.
          return exclusive(() => ownTask(pluginId, previous.id));
        }
        if (request.imProject !== undefined) {
          if (!deps.resolveImProject) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
          const selectedRoute = request.imOverride?.route && await deps.resolveRoute(pluginId, request.imOverride.route);
          project = await deps.resolveImProject(pluginId, request.imProject, selectedRoute);
          targetContext = { taskId: id(), workingDir: project.workingDir, assertCurrent: project.assertCurrent };
          // Omitted: exactly the shared project settings, as before conversation overrides existed.
          if (request.imOverride !== undefined) override = await resolveImOverride(pluginId, request.imProject, project, request.imOverride);
        }
        assertRequestedPermission();
        const rawRoute = override?.route ?? project?.route ?? await deps.resolveRoute(pluginId, request.route, request.callId);
        // Keep the concrete 6-field route on receipts/session creation, and attach the smart route id
        // whether it came from this conversation's override or from the shared IM project itself.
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
          // Omitted new fields keep the original creator call shape.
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
          // Once INSERT starts, even an error is ambiguous. Never free that key
          // or infer failure from a subsequently deleted/filtered Session.
          // Cleanup is confined to this captured store and exact uncreated
          // receipt, even if the account changed. No current-owner DB lookup.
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
      // Same-task continuation only. Changing projects is an explicit new-task boundary.
      // An archived task still belonging to the selected project is restored before continuing,
      // matching Cindy's built-in and hook IM bots.
      // The project's settings, or this conversation's own model/permission on top of them;
      // filled once resolved, read by the guard at the runtime writer's boundaries.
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
        // The shared runtime writer applies the route before the permission and invokes
        // this guard at both boundaries. Admit only that exact intermediate configuration.
        if (task.revision !== expectedRevision && !(matchesRoute(task) &&
          task.workingDir === initial.workingDir && task.workspaceKind === initial.workspaceKind &&
          task.planModeEnabled === initial.planModeEnabled &&
          (task.permissionMode === initial.permissionMode || task.permissionMode === effective.permissionMode)))
          return fail('STALE_REVISION', 'Task settings changed');
        return task;
      };
      if (!deps.resolveImProject) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
      const requestedGroup = request.imOverride?.route?.modelGroup;
      // Already running under this conversation's smart route: keep the source the route chose
      // for the task (including a later switch after a failure) instead of picking per message.
      // If that concrete source is now unavailable, `tasks.send` hands it off to pre-send smart
      // routing (and if `setModel` needs to update permission below, we re-pick on ROUTE_UNAVAILABLE).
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
      // Dispatch waits for the runtime and project receipt to agree.
      updatingImProjects.add(task.taskId);
      let stagedProject = false;
      try {
        if (task.status === 'archived') {
          if (!deps.restoreArchived) return fail('TASK_BUSY', 'Wait for the current task to finish');
          // Serialize restore with archive/delete/worktree-recycle under the session route lock.
          // Never enter `exclusive()` inside the route lock (`archive` holds exclusive -> route lock).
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
          // A legacy task still dispatches under its previous policy until its runtime mode changes.
          // Keep enough data on disk to check the project even if Cindy exits mid-update.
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
        // Keep the previous grant when the runtime rejects the update.
        await recordProject();
        return { ...result, task: await exclusive(() => ownTask(pluginId, task.taskId)) };
      } catch (error) {
        if (stagedProject) await exclusive(async () => {
          const current = await ownTask(pluginId, task.taskId);
          if (current.permissionMode !== task.permissionMode) return;
          const row = (await deps.store.get(task.taskId))!;
          const { imProjectTransition, ...data } = JSON.parse(row.payload);
          if (imProjectTransition?.project === request.imProject) await save(row, data);
        }).catch(() => { /* Preserve the transition if recovery cannot verify the runtime. */ });
        throw error;
      } finally {
        updatingImProjects.delete(task.taskId);
      }
    })),
    /** What "follow IM" resolves to for this project right now; a read, never a task change. */
    imProjectConfig: async (pluginId: string, imProject: string) => {
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      if (!deps.resolveImProject) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
      const project = await deps.resolveImProject(pluginId, imProject);
      project.assertCurrent();
      return { imProject, label: project.label, route: project.route, permissionMode: project.permissionMode };
    },
    /** Host-only permission snapshot for the native confirmation, independent of model availability. */
    imProjectPermission: async (pluginId: string, imProject: string) => {
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      if (!deps.resolveImProjectPermission) return fail('HOST_NOT_READY', 'Shared IM projects are unavailable');
      const project = await deps.resolveImProjectPermission(pluginId, imProject);
      project.assertCurrent();
      return project;
    },
    /** Store a looser permission the user just allowed in Cindy's own dialog; returns its opaque id. */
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
        // Plugin preferences and inherited defaults do not change the task
        // revision. Recheck both after admission and at the mutation boundary.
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
      // Opt-in: persistent plugin workflows can re-read the user's current
      // plugin selection before each new input, using the same resolver as create.
      // Ordinary tasks and explicit routes retain their existing semantics.
      const route = await deps.resolveRoute(pluginId, request.route === 'plugin-default' ? undefined : request.route, undefined, 'switch');
      const task = await exclusive(assertUnchanged);
      if (followDefault && modelFields.every(key => task.resolvedConfig[key] === route[key])
        && deps.readModelGroupId?.(task.taskId) === route.modelGroup) return { status: 'unchanged', task };
      if (!deps.setModel) return fail('HOST_NOT_READY', '任务模型服务尚未就绪');
      const result = await deps.setModel(request.taskId, route, async () => { await exclusive(assertUnchanged); });
      return { ...result, task: await exclusive(() => ownTask(pluginId, request.taskId)) };
    })),
    get: (pluginId: string, taskId: string) => exclusive(() => ownTask(pluginId, taskId)),
    /** Visibility of this plugin's task on the plugin host, including remote Agent execution. */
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
    /**
     * Archive this plugin's own idle local task. Reversible by the user (unarchive) and never a
     * delete; a task with live execution or queued input stays active so nothing is cut off.
     */
    archive: (pluginId: string, request: { taskId: string }) => exclusive(async () => {
      const task = await ownTask(pluginId, request.taskId);
      if (task.status === 'archived') return task;
      if (!deps.archive) return fail('HOST_NOT_READY', 'Task archive service is not ready');
      const observed = await deps.inspect(request.taskId);
      if (observed.execution || observed.pending.length) return fail('TASK_BUSY', 'The task is still working');
      await deps.archive(request.taskId, () => {
        deps.assertCurrent();
        deps.assertAuthorized(pluginId);
        // The idle check above ran before this write waited for the session lock; input sent in
        // between must still stop the archive.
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
          // The store projects valid create payloads as empty to avoid loading plans.
          if (row.payload !== '' && !ownsTaskReceipt(row, pluginId)) continue;
          const view = await deps.readSession(row.id);
          if (view && view.status !== 'deleted') items.push({ ...view, hidden: view.hidden === true });
        }
        return { items, nextCursor: rows.length === limit ? rows.at(-1)!.id : null };
      }),
    send: async (
      pluginId: string,
      request: { taskId: string; requestKey: string; expectedRevision: number; text: string; context?: string; attachments?: PluginMessageAttachment[]; contextAttachments?: PluginMessageAttachment[]; invocationId?: string; relay?: PluginTaskMessageRelay; followUps?: true },
    ): Promise<PluginTaskRun> => completeOperation(() => withParsedPluginMessageAttachments(request.attachments, async (images, contextItems) => {
      const admission = await exclusive(async () => {
        const view = await ownTask(pluginId, request.taskId);
        const contentIdentity: unknown[] = images.length
          ? [request.text, request.expectedRevision, images.map(({ hash, name }) => [hash, name])]
          : [request.text, request.expectedRevision];
        if (request.context) contentIdentity.push({ context: request.context });
        // Only a request that carries relay hashes it, so every relay-free receipt keeps its old digest.
        if (request.relay) contentIdentity.push({ relay: request.relay });
        // Likewise for model-only references: without them the digest is the one older Hosts computed.
        if (contextItems.length) contentIdentity.push({ contextAttachments: contextItems.map(({ hash, name }) => [hash, name]) });
        // And for the follow-up opt-in: a request without it keeps the digest older Hosts computed.
        if (request.followUps === true) contentIdentity.push({ followUps: true });
        const fingerprint = hash(request.invocationId === undefined ? contentIdentity : [...contentIdentity, request.invocationId]);
        const previous = replay(
          await deps.store.find(pluginId, 'send', request.taskId, request.requestKey),
          fingerprint,
        );
        if (previous)
          return { run: publicRun(JSON.parse(previous.payload) as StoredPluginTaskRun), dispatch: false as const };
        const assertPlanCurrent = capturePlanGuard(view.taskId);
        if (!isTaskPermissionAllowed(pluginId, view)) return fail('PERMISSION_DENIED', 'Task permission exceeds plugin dispatch policy');
        if (view.status !== 'active')
          return fail('TASK_BUSY', 'Archived tasks cannot accept input');
        if (view.revision !== request.expectedRevision)
          return fail('REVISION_CONFLICT', 'Task configuration changed');
        return { view, fingerprint, assertPlanCurrent, dispatch: true as const };
      });
      if (!admission.dispatch) return admission.run;
      // Remote directory I/O can wait for an offline source. Keep cancellation
      // and native settlement available, then re-read all authority under the
      // receipt lock before accepting this input or replaying a concurrent send.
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
        // Task is bound to an auto-switching smart route: verify the route currently has a healthy
        // candidate so dispatch can enter `sendToSessionInternal` -> pre-send smart routing switch
        // instead of rejecting on the stale concrete source.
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
        await ownTask(pluginId, view.taskId);
        const previous = replay(
          await deps.store.find(pluginId, 'send', request.taskId, request.requestKey), fingerprint,
        );
        if (previous) return { run: publicRun(JSON.parse(previous.payload) as StoredPluginTaskRun), dispatch: false as const };
        const current = await assertDispatch(pluginId, view.taskId, assertPlanCurrent);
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
          usage: { status: 'unavailable', reason: 'Per-input usage has not been reconciled.' },
          ...(request.followUps === true ? { followUps: { tasks: 0 } } : {}),
        };
        const creation = await deps.store.get(view.taskId);
        const autoTitle = !!creation && readPluginTaskPlanReceipt(creation.payload).autoTitle === true;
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
      // Never hold the receipt lock while entering Session dispatch/control. The
      // coordinator awaits accept() before vendor dispatch under its own lock.
      try {
        await assertDispatch(pluginId, prepared.run.taskId, prepared.assertPlanCurrent);
        prepared.assertPlanCurrent();
        dispatchStarted = true;
        const { taskId, inputMessageId } = prepared.run;
        // Optional trailing arguments are passed only when the request carried them.
        const outcome = await (contextItems.length
          ? deps.dispatch(pluginId, taskId, inputMessageId, request.text, images, request.context, request.relay, contextItems)
          : request.relay
            ? deps.dispatch(pluginId, taskId, inputMessageId, request.text, images, request.context, request.relay)
            : deps.dispatch(pluginId, taskId, inputMessageId, request.text, images, request.context));
        if (!outcome.ok) failure = 'failed';
        else {
          // Usage persistence must never turn an accepted input into a retry.
          if (prepared.run.invocationId) {
            try { deps.acceptInvocation?.(pluginId, prepared.run.invocationId); } catch { /* Best effort, as tool recording. */ }
          }
          // An attachment-only message has no words to name the task from.
          if (prepared.autoTitle && request.text) {
            // Reference material must not consume the title model's limited input budget.
            try { deps.scheduleAutoTitle?.(pluginId, prepared.run.taskId, request.text, request.text); }
            catch { /* Naming failure never retries an accepted message. */ }
          }
        }
      } catch {
        // Before entering dispatch, this input is known not to have reached the host.
        failure = dispatchStarted ? 'reconciling' : 'failed';
      }
      return exclusive(async () => {
        const row = await ownRun(pluginId, prepared.run.runId);
        const run = JSON.parse(row.payload) as StoredPluginTaskRun;
        // A synchronous native terminal wins over a delayed dispatch response.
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
    })),
    getRun: async (pluginId: string, runId: string): Promise<PluginTaskRun> => {
      const run = await reconcile(await exclusive(() => ownRun(pluginId, runId)));
      if (run.status !== 'running' || !run.execution || !deps.readLivePreview) return run;
      // The preview read stays outside the receipt queue (like readMessages); it is synchronous,
      // so account and approval are rechecked right before it, like listRuns' tail check.
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      const live = deps.readLivePreview(run.taskId);
      // Only this run's own execution: a later input's answer in the same task is not this run's.
      if (!live.text || !isSameSessionExecution(live.execution, run.execution)) return run;
      let text = stripInternalWebCitations(live.text);
      if (text.length > PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS) {
        const end = PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS;
        // Do not cut a surrogate pair in half.
        text = text.slice(0, /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end);
      }
      return text ? { ...run, preview: { text } } : run;
    },
    listRuns: async (pluginId: string, taskId: string, after = '', limit = 50) => {
      const rows = await exclusive(async () => {
        await ownTask(pluginId, taskId);
        return deps.store.list(pluginId, 'send', taskId, after, limit);
      });
      const items = await Promise.all(rows.map(reconcile));
      await exclusive(() => ownTask(pluginId, taskId));
      deps.assertCurrent();
      deps.assertAuthorized(pluginId);
      return { items, nextCursor: rows.length === limit ? rows.at(-1)!.id : null };
    },
    cancel: (pluginId: string, runId: string): Promise<PluginTaskRun> => completeOperation(async () => {
      const prepared = await exclusive(async () => {
        const row = await ownRun(pluginId, runId);
        const run = JSON.parse(row.payload) as StoredPluginTaskRun;
        if (terminal(run)) return run;
        // The input is another task's word: the plugin did not send it and cannot withdraw it.
        if (run.followUpOf) return fail('INVALID_REQUEST', 'A follow-up run cannot be cancelled by the plugin');
        deps.assertAuthorized(pluginId);
        run.status = 'stopping';
        await save(row, run);
        return run;
      });
      if (terminal(prepared)) {
        if (prepared.status === 'failed' && !prepared.execution && !prepared.followUpOf) {
          await deps.cancel(pluginId, prepared.taskId, [prepared.inputMessageId], undefined, 'withdraw-failed');
        }
        return publicRun(prepared);
      }
      deps.assertAuthorized(pluginId);
      const outcome = await deps.cancel(
        pluginId,
        prepared.taskId,
        [prepared.inputMessageId, ...(prepared.inputClientIds ?? [])],
        prepared.execution,
      );
      return exclusive(async () => {
        const row = await ownRun(pluginId, runId);
        const run = JSON.parse(row.payload) as StoredPluginTaskRun;
        if (terminal(run)) return publicRun(run);
        run.status = outcome === 'stale' ? 'reconciling' : outcome;
        if (outcome === 'cancelled') run.completedAt = now();
        await save(row, run);
        return publicRun(run);
      });
    }),
    /**
     * Host-only, after `send_to_session` opened `openedTaskId` from `openerTaskId`. `inputClientIds`
     * are the opener's inputs of the turn that called it, read before the hand-off awaited anything.
     * A plugin run of that turn that asked for follow-ups remembers the opened task (bot-group task
     * cards do the same for a group request): its word back becomes a follow-up run.
     */
    noteOpenedTask: (openerTaskId: string, inputClientIds: readonly string[], openedTaskId: string) =>
      exclusive(async () => {
        if (!inputClientIds.length || openerTaskId === openedTaskId) return;
        for (const row of await deps.store.forSession(openerTaskId)) {
          const run = JSON.parse(row.payload) as PluginTaskRun;
          if (!run.followUps || terminal(run) || !inputClientIds.some(value => ownsInput(run, value))) continue;
          try { await ownTask(row.pluginId, openerTaskId); } catch { continue; }
          if (await deps.store.find(row.pluginId, 'followUp', openedTaskId, run.runId)) continue;
          const relay = await deps.readInputRelay?.(openerTaskId, [run.inputMessageId, ...(run.inputClientIds ?? [])])
            .catch(() => undefined);
          await deps.store.insert(newReceipt(row.pluginId, 'followUp', openedTaskId, run.runId, '',
            { openerTaskId, runId: run.runId, ...(relay ? { relay } : {}) }));
          run.followUps = { tasks: run.followUps.tasks + 1, until: now() + PLUGIN_TASK_FOLLOW_UP_MS };
          await save(row, run);
        }
      }),
    /**
     * Host-only, before `send_to_session` delivers `senderTaskId`'s word into `targetTaskId`. When a
     * plugin run of the target opened the sender (noteOpenedTask, within PLUGIN_TASK_FOLLOW_UP_MS), the
     * word becomes a follow-up run of that plugin: the caller delivers it queued under `clientId`. Only
     * that task's word counts; the owner's own turns and other tasks' messages never do.
     */
    openFollowUp: (senderTaskId: string, targetTaskId: string, deliveryId?: string) =>
      enqueue(async (): Promise<PluginTaskFollowUp | undefined> => {
        const deliveryKey = deliveryId && `remote-follow-up:${hash([senderTaskId, deliveryId])}`;
        let prepared;
        try {
          deps.assertCurrent();
          prepared = await prepareFollowUp(senderTaskId, targetTaskId, deliveryKey);
          deps.assertCurrent();
          if (prepared?.receipt) deps.assertAuthorized(prepared.receipt.pluginId);
        } catch (error) {
          if (deliveryKey) throw new PluginFollowUpLookupError('Plugin follow-up lookup unavailable', { cause: error });
          throw error;
        }
        if (prepared?.receipt) await deps.store.insert(prepared.receipt);
        return prepared?.followUp;
      }),
    /** Host-only: the follow-up's word was not delivered after all. */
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
    /** Awaited before vendor dispatch. Aliases are native recovery provenance, never caller input. */
    accept: (taskId: string, item: OwnedQueuedInput, execution: SessionExecutionIdentity) =>
      completeOperation(async () => {
        const followUps: PluginTaskReceipt[] = [];
        const admissions = await exclusive(async () => {
          const prepared = [];
          for (const row of await deps.store.forSession(taskId)) {
            const run = JSON.parse(row.payload) as StoredPluginTaskRun;
            if (!queuedInputBelongsTo(item, (clientId) => ownsInput(run, clientId))) continue;
            // Another task's word, which the plugin only follows: its checks never hold that word back.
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
            const view = await ownTask(row.pluginId, taskId);
            assertPlanCurrent();
            if (view.status !== 'active') return fail('TASK_BUSY', 'Archived tasks cannot accept input');
            if (!isTaskPermissionAllowed(row.pluginId, view)) return fail('PERMISSION_DENIED', 'Task permission exceeds plugin dispatch policy');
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
            prepared.push({ row, run, assertPlanCurrent, effectiveConfig, smartRouteSwitched });
          }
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
            const assertPlanCurrent = admission.assertPlanCurrent;
            const view = await assertDispatch(row.pluginId, taskId, assertPlanCurrent);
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
              try { deps.acceptInvocation?.(row.pluginId, run.invocationId); } catch { /* Never change input acceptance. */ }
            }
            await assertDispatch(row.pluginId, taskId, assertPlanCurrent);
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
          // A late queue cleanup for an older accepted input cannot settle a
          // newer recovery attempt. Unknown aliases still represent rejection
          // before acceptance and must be settled by the coordinator.
          const latestAccepted = run.inputClientIds?.at(-1);
          if (
            run.execution &&
            latestAccepted &&
            ownsInput(run, item.clientId) &&
            item.clientId !== latestAccepted
          )
            continue;
          if (terminal(run)) {
            // A previous host may have saved the failed receipt but retained its original input.
            if (run.status !== 'failed' || item.clientId !== run.inputMessageId) continue;
          } else {
            run.status = status;
            run.completedAt = now();
            await save(row, run);
          }
          // Follow-ups only observe another task's message. Only the sender owns its queue row.
          if (status === 'failed' && !run.followUpOf && withdrawRejected) {
            deps.assertCurrent();
            await withdrawRejected();
          }
        }
      }),
  };
}
export type PluginTaskService = ReturnType<typeof createPluginTaskService>;
