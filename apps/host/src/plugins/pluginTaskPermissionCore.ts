import { and, eq } from 'drizzle-orm';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import type { PluginTaskRequest, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { hasPluginTaskApproval } from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { withBotPermissionChange } from '../../../desktop/src/main/maker-ipc/botPermissionDispatch.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import { isPluginTaskPermissionAllowed, type PluginTaskReceipt } from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import { PluginTaskWriter } from '../../../desktop/src/main/maker-ipc/pluginTaskWriterCore.js';
import { PluginWriteAccessGate } from '../../../desktop/src/main/maker-ipc/pluginWriteAccessGate.js';
import { withSessionRestartLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { withSessionPermissionChange } from '../../../desktop/src/main/maker-ipc/sessionPermissionChange.js';
import { captureColdPluginTask } from '../agent/m7/coldPluginTaskCore.js';
import type { createWindowTaskPermissions, TaskRecoveryRuntime } from '../agent/m7/taskRecoveryOwner.js';
import type { HostPluginPipeQueryAssemblyDeps } from './pluginPipeQueryAssembly.js';
import type { HostPluginTaskExecutionPorts, TaskCreation } from './pluginTaskCreationCore.js';
import type { PluginTaskOrigins } from './pluginTaskOriginCore.js';

type Permissions = ReturnType<typeof createWindowTaskPermissions>;
type WriteRequest = Extract<PluginTaskRequest, { kind: 'requestWriteAccess' }>;
type WriteAccessMode = 'acceptEdits' | 'auto' | 'bypassPermissions';
export type PermissionSource = Pick<TaskRecoveryRuntime, 'session' | 'configuration' | 'updateConfiguration' | 'publish'> & {
  watchStart(id: string, invalidate: () => void): () => void;
  bind(runtime: () => TaskRecoveryRuntime | null, origins: Pick<PluginTaskOrigins, 'claimOrigin'>): Permissions;
  assertWritable?(): void;
  canConfirmMainWindow?(): boolean;
  confirmMainWindow?(
    plugin: string,
    mode: WriteAccessMode,
    check: () => void,
    signal: AbortSignal,
  ): Promise<boolean>;
};

function deny(): never {
  throw new PluginTaskError('PERMISSION_DENIED', 'Task write permission was not confirmed');
}

export function createTaskPermissionBinding(deps: HostPluginPipeQueryAssemblyDeps) {
  const operations = new Set<Promise<unknown>>();
  const pendingConfirms = new Map<string, Set<AbortController>>();
  const activePermissionRequests = new Set<string>();
  let permissions: Permissions | undefined;
  let mainWindowGate = new PluginWriteAccessGate(new PluginTaskWriter());
  let mainWindowEpoch: { client: unknown; clientEpoch: number } | undefined;

  function abortPendingConfirms(plugin?: string) {
    if (plugin !== undefined) {
      const set = pendingConfirms.get(plugin);
      if (!set) return;
      pendingConfirms.delete(plugin);
      for (const controller of set) controller.abort();
      return;
    }
    for (const set of pendingConfirms.values()) {
      for (const controller of set) controller.abort();
    }
    pendingConfirms.clear();
  }

  function track<T>(pending: Promise<T>) {
    operations.add(pending);
    const remove = () => { operations.delete(pending); };
    void pending.then(remove, remove);
    return pending;
  }

  function gateFor(snapshot: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>) {
    if (mainWindowEpoch?.client !== snapshot.client || mainWindowEpoch.clientEpoch !== snapshot.clientEpoch) {
      mainWindowGate = new PluginWriteAccessGate(new PluginTaskWriter());
      mainWindowEpoch = { client: snapshot.client, clientEpoch: snapshot.clientEpoch };
    }
    return mainWindowGate;
  }

  function bind(ports: HostPluginTaskExecutionPorts) {
    abortPendingConfirms();
    permissions = undefined;
    mainWindowEpoch = undefined;
    mainWindowGate = new PluginWriteAccessGate(new PluginTaskWriter());
    const { tasks, taskPermissions: writer } = ports;
    const origins = deps.taskOrigins;
    if (!origins || !writer || !tasks) return;
    let previous: TaskRecoveryRuntime | undefined;
    const current: Permissions = writer.bind(() => {
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot || snapshot.userId !== deps.ownerId || !deps.canRecover?.()
        || permissions !== current || ports !== deps.execution() || ports.taskPermissions !== writer) return null;
      if (previous?.client === snapshot.client && previous.clientEpoch === snapshot.clientEpoch) return previous;
      const store = createPluginTaskStore(snapshot.client);
      const runtime: TaskRecoveryRuntime = {
        ...snapshot, gate: new PluginWriteAccessGate(),
        assertWritable() {
          if (!deps.canRecover?.() || current !== permissions || deps.execution() !== ports
            || snapshot !== getCurrentDbClientSnapshot()) deny();
        },
        session(id) {
          const live = writer.session(id);
          if (live !== (deps.getSession(id) ?? undefined)) deny();
          return live;
        },
        approvedInstallRevision(plugin) {
          const ghost = deps.getGhost(plugin);
          return hasPluginTaskApproval(ghost) && ghost?.approval.state === 'approved'
            ? ghostInstallApprovalToken(ghost.approval) : null;
        },
        configuration: writer.configuration,
        updateConfiguration: writer.updateConfiguration,
        publish: writer.publish,
        async ensureQueueRestored(id) {
          const state = await tasks.queue().inspect(id);
          if (state.pending.length || state.execution) deny();
        },
        queueReadyAndEmpty(id) {
          const state = tasks.queue().observe(id);
          return !!state && !state.pending.length && !state.execution && tasks.idle(id);
        },
        hasRuns: async (plugin, id) => (await store.list(plugin, 'send', id, '', 1)).length !== 0,
        drainPersistQueue: tasks.drain,
        completeOperation: apply => track(apply()),
      };
      previous = runtime;
      return runtime;
    }, origins);
    permissions = current;
  }

  function begin(plugin: string, request: TaskCreation, check: () => void) {
    const origin = deps.taskOrigins;
    const current = permissions;
    const ports = deps.execution();
    const writer = ports?.taskPermissions;
    const snapshot = getCurrentDbClientSnapshot();
    if (!origin || !current || !writer || !request.callId || request.hidden || !snapshot || snapshot.userId !== deps.ownerId) deny();
    let target: string | undefined;
    let started: ReturnType<typeof writer.session>;
    const consume = origin.begin(plugin, request.callId, request.requestKey, revision => {
      check();
      const ghost = deps.getGhost(plugin);
      if (!deps.canRecover?.() || current !== permissions || deps.execution() !== ports ||
          getCurrentDbClientSnapshot() !== snapshot || !hasPluginTaskApproval(ghost) ||
          ghost?.approval.state !== 'approved' || ghost.approval.revision !== revision ||
          !target || started !== writer.session(target) || started !== (deps.getSession(target) ?? undefined)) deny();
    }, () => !!started);
    if (!consume) deny();
    return (receipt: PluginTaskReceipt, createdAt: number) => {
      if (target || getCurrentDbClientSnapshot() !== snapshot || current !== permissions) deny();
      target = receipt.id;
      const cold = captureColdPluginTask(snapshot, receipt, createdAt, {
        isLive: id => !!deps.getSession(id) || !!writer.session(id),
        watchStart: (id, invalidate) => writer.watchStart(id, () => {
          started = writer.session(id);
          invalidate();
        }),
      });
      consume(receipt, cold);
    };
  }

  async function requestMainWindow(
    plugin: string,
    request: WriteRequest,
    check: () => void,
    read: () => Promise<PluginTaskView>,
  ): Promise<{ granted: false } | { granted: true; task: PluginTaskView }> {
    const current = permissions;
    const ports = deps.execution();
    const writer = ports?.taskPermissions;
    const tasks = ports?.tasks;
    const confirmMainWindow = writer?.canConfirmMainWindow?.() ? writer.confirmMainWindow : undefined;
    const snapshot = getCurrentDbClientSnapshot();
    const ghost = deps.getGhost(plugin);
    if (!current || !ports || !writer || !tasks || !confirmMainWindow || !snapshot
      || snapshot.userId !== deps.ownerId || !deps.canRecover?.()
      || !hasPluginTaskApproval(ghost) || ghost?.approval.state !== 'approved') {
      deny();
    }
    const mode = request.mode ?? 'acceptEdits';
    if (mode !== 'acceptEdits' && mode !== 'auto' && mode !== 'bypassPermissions') {
      throw new PluginTaskError('INVALID_REQUEST', 'Invalid task write access mode');
    }
    const approval = ghostInstallApprovalToken(ghost.approval);
    const admit = ports.capture();
    const gate = gateFor(snapshot);
    const leaveWriter = gate.writer.enter();
    try {
      const task = await read();
      if (task.status !== 'active') {
        throw new PluginTaskError('TASK_BUSY', 'Archived tasks cannot request write access');
      }
      if (task.resolvedConfig.agentDeviceId) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Remote tasks cannot request local write access');
      }
      const assertPlanInactive = () => {
        const live = writer.session(task.taskId);
        const plan = live?.stablePlanModeState;
        if (live && (!plan || plan.enabled)) {
          throw new PluginTaskError('PERMISSION_DENIED', 'Plan Mode is active or changing');
        }
      };
      assertPlanInactive();
      if (task.planModeEnabled) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Exit Plan Mode before requesting write access');
      }
      gate.writer.assertOpen();
      const cfg = writer.configuration(plugin);
      check();
      if ((!cfg || isPluginTaskPermissionAllowed(task.permissionMode, cfg.mode))
        && isPluginTaskPermissionAllowed(mode, task.permissionMode)) {
        return { granted: true, task };
      }
      if (activePermissionRequests.size > 0) {
        throw new PluginTaskError('TASK_BUSY', 'A permission request is already open');
      }
      const identity = JSON.stringify([snapshot.userId, snapshot.clientEpoch, approval]);
      const original = writer.session(task.taskId);
      const beforeCfg = JSON.stringify(cfg);
      const abort = new AbortController();
      const assertRequestCurrent = () => {
        gate.writer.assertOpen();
        admit();
        writer.assertWritable?.();
        check();
        const latestGhost = deps.getGhost(plugin);
        const latestApproval = hasPluginTaskApproval(latestGhost) && latestGhost?.approval.state === 'approved'
          ? ghostInstallApprovalToken(latestGhost.approval)
          : null;
        if (
          abort.signal.aborted
          || !deps.canRecover?.()
          || current !== permissions
          || ports !== deps.execution()
          || writer !== ports.taskPermissions
          || snapshot !== getCurrentDbClientSnapshot()
          || latestApproval !== approval
          || writer.session(task.taskId) !== original
          || original !== (deps.getSession(task.taskId) ?? undefined)
        ) {
          throw new PluginTaskError('PERMISSION_DENIED', 'Permission request identity changed');
        }
      };
      const store = createPluginTaskStore(snapshot.client);
      const assertIdle = async () => {
        const queueState = await tasks.queue().inspect(task.taskId);
        assertRequestCurrent();
        if (queueState.pending.length > 0 || queueState.execution) {
          throw new PluginTaskError('TASK_BUSY', 'Wait for the current turn before changing permission');
        }
        if (mode === 'acceptEdits') {
          if ((await store.list(plugin, 'send', task.taskId, '', 1)).length !== 0) {
            throw new PluginTaskError('TASK_BUSY', 'Only an unstarted task can request write access');
          }
          await tasks.drain(task.taskId);
          assertRequestCurrent();
          const [input] = await snapshot.client.drizzle
            .select({ id: messages.id })
            .from(messages)
            .where(and(eq(messages.sessionId, task.taskId), eq(messages.role, 'user')))
            .limit(1);
          const [row] = await snapshot.client.drizzle
            .select({ startedAt: sessions.activeTurnStartedAt, endedAt: sessions.lastTurnEndedAt })
            .from(sessions)
            .where(eq(sessions.id, task.taskId))
            .limit(1);
          assertRequestCurrent();
          if (input || row?.startedAt != null || row?.endedAt != null) {
            throw new PluginTaskError('TASK_BUSY', 'Only an unstarted task can request write access');
          }
        }
        const live = writer.session(task.taskId);
        if (live?.isTurnRunning() || live?.getTurnControlSnapshot().pendingInteractionCount || !tasks.idle(task.taskId)) {
          throw new PluginTaskError('TASK_BUSY', 'Wait for the current turn before changing permission');
        }
      };

      activePermissionRequests.add(plugin);
      const bucket = pendingConfirms.get(plugin) ?? new Set<AbortController>();
      pendingConfirms.set(plugin, bucket);
      bucket.add(abort);
      try {
        await withSessionRestartLock(task.taskId, assertIdle);
        assertRequestCurrent();
        return await gate.request(JSON.stringify([plugin, task.taskId]), identity, mode, false, async () => {
          assertRequestCurrent();
          const approved = await confirmMainWindow(plugin, mode, assertRequestCurrent, abort.signal);
          gate.writer.assertOpen();
          if (!approved || abort.signal.aborted) return { granted: false as const };
          return await withBotPermissionChange(task.taskId, () =>
            withSessionPermissionChange(task.taskId, () =>
              track(withSessionRestartLock(task.taskId, async () => {
                assertRequestCurrent();
                if (JSON.stringify(writer.configuration(plugin)) !== beforeCfg) {
                  throw new PluginTaskError('PERMISSION_DENIED', 'Account or permission settings changed');
                }
                const fresh = await read();
                if (fresh.status !== 'active') {
                  throw new PluginTaskError('TASK_BUSY', 'Archived tasks cannot request write access');
                }
                if (fresh.planModeEnabled) {
                  throw new PluginTaskError('PERMISSION_DENIED', 'Exit Plan Mode before requesting write access');
                }
                if (fresh.revision !== task.revision) {
                  throw new PluginTaskError('TASK_BUSY', 'Task changed while awaiting permission');
                }
                await assertIdle();
                assertRequestCurrent();
                assertPlanInactive();
                const live = writer.session(task.taskId);
                let persisted = false;
                try {
                  if (live) {
                    await live.setPermissionMode(mode, assertRequestCurrent);
                  }
                  assertRequestCurrent();
                  const saved = await gate.writer.persistPermission(assertRequestCurrent, preSend =>
                    snapshot.client.tx('bots.persistSessionPermission', { sessionId: task.taskId, mode }, undefined, preSend));
                  persisted = saved.updated;
                  if (!saved.updated) throw new PluginTaskError('TASK_NOT_FOUND', 'Task not found');
                  assertRequestCurrent();
                  const updatedTask = await read();
                  if (updatedTask.planModeEnabled) {
                    throw new PluginTaskError('PERMISSION_DENIED', 'Plan Mode changed during permission confirmation');
                  }
                  assertRequestCurrent();
                  assertPlanInactive();
                  const currentConfig = writer.configuration(plugin);
                  if (currentConfig?.mode !== cfg?.mode) {
                    throw new PluginTaskError('PERMISSION_DENIED', 'Permission settings changed');
                  }
                  if (currentConfig && !isPluginTaskPermissionAllowed(mode, currentConfig.mode)) {
                    writer.updateConfiguration(plugin, mode, assertRequestCurrent);
                  }
                  writer.publish(task.taskId, mode);
                  return { granted: true as const, task: updatedTask };
                } catch (error) {
                  let rollbackAllowed = false;
                  try {
                    assertRequestCurrent();
                    rollbackAllowed = true;
                  } catch {
                    gate.writer.markUncertain();
                  }
                  if (rollbackAllowed) {
                    if (live) {
                      await live.setPermissionMode(task.permissionMode as Parameters<typeof live.setPermissionMode>[0], assertRequestCurrent)
                        .catch(() => gate.writer.markUncertain());
                    }
                    if (persisted) {
                      try {
                        const undo = await gate.writer.persistPermission(assertRequestCurrent, preSend =>
                          snapshot.client.tx('bots.persistSessionPermission', {
                            sessionId: task.taskId,
                            mode: task.permissionMode,
                          }, undefined, preSend));
                        if (!undo || typeof undo !== 'object' || !('updated' in undo)) throw error;
                        if (!undo.updated) gate.writer.markUncertain();
                      } catch (failure) {
                        gate.writer.markUncertain();
                        throw failure;
                      }
                    }
                  }
                  throw error;
                }
              }))));
        });
      } finally {
        bucket.delete(abort);
        if (!bucket.size && pendingConfirms.get(plugin) === bucket) pendingConfirms.delete(plugin);
        activePermissionRequests.delete(plugin);
      }
    } finally {
      leaveWriter();
    }
  }

  return {
    bind, begin,
    canWriteAccess: () => Boolean(permissions && deps.execution()?.taskPermissions && deps.canRecover?.()),
    canFullAccess: () => Boolean(permissions && deps.execution()?.taskPermissions?.canConfirmMainWindow?.() && deps.execution()?.tasks && deps.canRecover?.()),
    invalidatePlugin(id?: string) {
      abortPendingConfirms(id);
    },
    reset() {
      abortPendingConfirms();
      permissions = undefined;
    },
    flush: () => operations.size ? Promise.allSettled([...operations]) : undefined,
    async recover(...args: Parameters<Permissions['recover']>) {
      if (!permissions || !deps.canRecover?.()) deny();
      return track(permissions.recover(...args));
    },
    async request(plugin: string, request: WriteRequest, check: () => void, read: () => Promise<PluginTaskView>) {
      const current = permissions;
      const writer = deps.execution()?.taskPermissions;
      const snapshot = getCurrentDbClientSnapshot();
      const ghost = deps.getGhost(plugin);
      if (!current || !writer || !snapshot || !ghost || ghost.approval.state !== 'approved') deny();
      const mode = request.mode ?? 'acceptEdits';
      if (mode === 'bypassPermissions'
        && !deps.taskOrigins?.hasOrigin(plugin, request.taskId)
        && !deps.taskOrigins?.hadOrigin?.(plugin, request.taskId)) {
        return requestMainWindow(plugin, request, check, read);
      }
      const approval = ghostInstallApprovalToken(ghost.approval);
      const original = writer.session(request.taskId);
      const granted = await track(current.request(plugin, request, runtime => {
        check();
        if (current !== permissions || writer !== deps.execution()?.taskPermissions ||
            runtime.client !== snapshot.client || runtime.clientEpoch !== snapshot.clientEpoch ||
            runtime.userId !== snapshot.userId || runtime.session(request.taskId) !== original ||
            runtime.approvedInstallRevision(plugin) !== approval) deny();
      }, async () => {
        const task = await read();
        if (task.hidden || task.status !== 'active' || task.planModeEnabled || task.resolvedConfig.agentDeviceId) deny();
        check();
      }));
      if (!granted) return { granted: false as const };
      const task = await read();
      check();
      return { granted: true as const, task };
    },
  };
}
