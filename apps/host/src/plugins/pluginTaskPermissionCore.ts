import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import type { PluginTaskRequest, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { hasPluginTaskApproval } from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import { createPluginTaskStore } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import { PluginWriteAccessGate } from '../../../desktop/src/main/maker-ipc/pluginWriteAccessGate.js';
import type { PluginTaskReceipt } from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { captureColdPluginTask } from '../agent/m7/coldPluginTaskCore.js';
import type { createWindowTaskPermissions, TaskRecoveryRuntime } from '../agent/m7/taskRecoveryOwner.js';
import type { HostPluginPipeQueryAssemblyDeps } from './pluginPipeQueryAssembly.js';
import type { HostPluginTaskExecutionPorts, TaskCreation } from './pluginTaskCreationCore.js';
import type { PluginTaskOrigins } from './pluginTaskOriginCore.js';

type Permissions = ReturnType<typeof createWindowTaskPermissions>;
type WriteRequest = Extract<PluginTaskRequest, { kind: 'requestWriteAccess' }>;
export type PermissionSource = Pick<TaskRecoveryRuntime, 'session' | 'configuration' | 'updateConfiguration' | 'publish'> & {
  watchStart(id: string, invalidate: () => void): () => void;
  bind(runtime: () => TaskRecoveryRuntime | null, origins: Pick<PluginTaskOrigins, 'claimOrigin'>): Permissions;
};

function deny(): never {
  throw new PluginTaskError('PERMISSION_DENIED', 'Task write permission was not confirmed');
}

export function createTaskPermissionBinding(deps: HostPluginPipeQueryAssemblyDeps) {
  const operations = new Set<Promise<unknown>>();
  let permissions: Permissions | undefined;
  function track<T>(pending: Promise<T>) {
    operations.add(pending);
    const remove = () => { operations.delete(pending); };
    void pending.then(remove, remove);
    return pending;
  }

  function bind(ports: HostPluginTaskExecutionPorts) {
    permissions = undefined;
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

  return {
    bind, begin,
    reset() { permissions = undefined; },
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
