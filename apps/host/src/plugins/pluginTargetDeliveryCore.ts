import { AsyncLocalStorage } from 'node:async_hooks';
import { sanitizeSourceName } from '@cindy/maker-shared/message-source';
import { createPluginMessageAttachmentsDeliverer } from '../../../desktop/src/main/cindy-media/pluginMessageDeliveryCore.js';
import {
  PluginTargetSlot,
  pluginTargetRejectionMessage,
  type PluginTargetStore,
  type PluginTargetTerminal,
} from '../../../desktop/src/main/cindy-brain/pluginTargetSlot.js';
import { AcceptedInputRejected } from '../../../desktop/src/main/maker-ipc/acceptedCallbackRunner.js';
import { isSameSessionExecution, type SessionExecutionIdentity } from '../../../desktop/src/main/maker-ipc/sessionExecutionOwnership.js';
import { createPluginTargetReviewLoader } from '../../../desktop/src/main/cindy-brain/pluginTargetReview.js';
import type { PluginReviewSnapshot } from '../../../desktop/src/main/maker-ipc/pluginTaskReviewContext.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { GhostErrandPermissionMode } from '../../../desktop/src/shared/ghost.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import type {
  PluginTargetCandidate,
  PluginTargetKind,
  PluginTargetRef,
  PluginTargetRequest,
} from '../../../desktop/src/shared/pluginTargets.js';
import type { PluginTaskRoute as PluginTargetRoute } from '../../../desktop/src/shared/pluginTasks.js';
import type { PluginTaskQueue } from '../agent/pluginTaskQueueCore.js';
import type { HostPluginTargetProjects } from './pluginTargetProjectCore.js';
import type { HostPluginTargetWorktrees, HostPluginWorktreePlace } from './pluginTargetWorktreeCore.js';
import type { HostPluginInvocationPorts } from './pluginInvocationLedgerCore.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import { createLogger } from '../../../desktop/src/main/logger.js';

const log = createLogger('plugin-targets');

const deliverAttachments = createPluginMessageAttachmentsDeliverer({
  blobStore: hostBlobStore,
  ingestMedia: hostMediaIngest.ingestMedia,
});

export type HostPluginTargetStore = PluginTargetStore & {
  settle(id: string, taskId: string, terminal: PluginTargetTerminal): Promise<void>;
};

export interface HostPluginTargetDeliveryPorts {
  store(guard: () => void): HostPluginTargetStore;
  approvalRevision(pluginId: string): string | null;
  candidates(kind: PluginTargetKind, guard: () => void): Promise<PluginTargetCandidate[]>;
  targetForSession(sessionId: string, guard: () => void): Promise<PluginTargetRef>;
  session(kind: 'task' | 'bot', id: string, guard: () => void): Promise<string>;
  acceptsInput(taskId: string, guard: () => void): Promise<void>;
  pluginName(pluginId: string): string | undefined;
  queue(): PluginTaskQueue | null;
  admit(): () => void;
  projects?: HostPluginTargetProjects;
  worktrees?: Pick<HostPluginTargetWorktrees, 'available' | 'create'>;
  delegation?: HostPluginTargetDelegationPorts;
  invocations?: HostPluginInvocationPorts;
}

export interface HostPluginTargetDelegationPorts {
  revision(pluginId: string): string | null;
  permissionCeiling(pluginId: string): GhostErrandPermissionMode | undefined;
  owner(): CurrentDbClientSnapshot | null;
}

export interface HostPluginTargetReview {
  attach(): (sessionId: string) => Promise<PluginReviewSnapshot | null>;
}

export interface HostPluginTargetDelivery {
  handle(pluginId: string, payload: unknown, assertAuthorized: () => void, canWrite: () => boolean): Promise<unknown>;
  accepted(sessionId: string, item: AgentInputQueuedMessage, execution: SessionExecutionIdentity): Promise<void>;
  settled(
    sessionId: string,
    execution: SessionExecutionIdentity,
    outcome: PluginTargetTerminal['outcome'],
    outputMessageId: string | undefined,
  ): void;
  flush(): Promise<unknown> | undefined;
  reset(): void;
  hold(): void;
  resume(): void;
  review: HostPluginTargetReview;
  delegationExecution(): boolean;
}

export const HOST_PLUGIN_TARGET_HOLD_NOTES = {
  cut: '同一属主的写权 hold 恰好撞上排队投递的受理复核时，复核失败并取消这次派发，用户行已落库、引擎没有收到。这条取消只发生在派发之前，所以是确定未派发；共享队列对已落库的 clientId 一律不再重投，hold 期间又不能写库，只能先记在内存。',
  resume: 'hold 结束、插件运行时以同一属主恢复后，为这些确定未派发的投递按原 instanceId/generation 记 failed 终态，插件 get 读回 settled=true，可换新 requestKey 重发。不重投原输入，不经授权放行任何投递。',
  boundary: '关闭、换绑任务队列等属主边界清空这些记录，换代之前开始的受理在边界之后失败也不记，旧属主的取消不会写进新属主的回执。hold 期间进程退出则没有终态证据，保持 settled=false，不自动重发。',
} as const;

const RECENT_TERMINALS = 64;

const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};

export function createHostPluginTargetDelivery(ports: HostPluginTargetDeliveryPorts): HostPluginTargetDelivery {
  const scope = new AsyncLocalStorage<{ guard: () => void; queue: PluginTaskQueue | null }>();
  const running = new Map<string, { taskId: string; execution: SessionExecutionIdentity }>();
  const ended = new Map<string, PluginTargetTerminal>();
  const settling = new Set<Promise<unknown>>();
  const heldTerminals = new Map<string, { taskId: string; terminal: PluginTargetTerminal }>();
  let held = false;
  let epoch = 0;
  let boundary = 0;
  let settledReadFailing = false;
  let reviewAttached = false;
  const current = () => scope.getStore() ?? fail('HOST_NOT_READY');
  const projects = () => ports.projects ?? fail('UNSUPPORTED_CAPABILITY');
  const executionKey = (taskId: string, execution: SessionExecutionIdentity) =>
    JSON.stringify([taskId, execution.instanceId, execution.generation]);
  const saveTerminal = (clientId: string, taskId: string, terminal: PluginTargetTerminal, retry?: () => void) => {
    const generation = epoch;
    const write = (async () => {
      const store = ports.store(() => {
        if (generation !== epoch) fail('PERMISSION_DENIED');
      });
      await store.settle(clientId, taskId, terminal);
    })().catch(error => {
      if (boundary <= generation) retry?.();
      log.warn('plugin target terminal receipt could not be saved', { code: (error as { code?: unknown })?.code });
    });
    settling.add(write);
    void write.finally(() => settling.delete(write));
  };
  const track = (clientId: string, taskId: string, execution: SessionExecutionIdentity) => {
    const terminal = ended.get(executionKey(taskId, execution));
    if (terminal) saveTerminal(clientId, taskId, terminal);
    else running.set(clientId, { taskId, execution });
  };
  const slot = new PluginTargetSlot();
  const invocations = ports.invocations;
  slot.adapter = {
    ...(invocations ? {
      prepareInvocation(pluginId: string, id: string, parentId?: string, operation?: string, sessionId?: string) {
        current().guard();
        return invocations.prepareInvocation(pluginId, id, parentId, operation, sessionId);
      },
      acceptInvocation: (pluginId: string, id: string, operationId?: string) => invocations.acceptInvocation(pluginId, id, operationId),
    } : {}),
    store: () => ports.store(current().guard),
    approvalRevision: pluginId => ports.approvalRevision(pluginId),
    delegationRevision: pluginId => ports.delegation?.revision(pluginId) ?? null,
    delegationReviewAvailable: () => reviewAttached && ports.delegation !== undefined,
    candidates: kind => ports.candidates(kind, current().guard),
    targetForSession: sessionId => ports.targetForSession(sessionId, current().guard),
    session: (kind, id) => ports.session(kind, id, current().guard),
    assertCreatePermission: (pluginId, permissionMode) =>
      projects().assertCreatePermission(pluginId, permissionMode, current().guard),
    assertProjectDispatch: (pluginId, taskId) => projects().assertDispatch(pluginId, taskId, current().guard),
    async create(pluginId, project, taskId, title, route, guard, autoTitle, permissionMode, worktree) {
      const open = (place?: HostPluginWorktreePlace) =>
        projects().create({ pluginId, project, taskId, title, route, autoTitle, permissionMode, place }, guard);
      if (!worktree) return open();
      const worktrees = ports.worktrees ?? fail('UNSUPPORTED_CAPABILITY');
      return worktrees.create({ taskId, project, baseRef: worktree.baseRef }, guard, open);
    },
    scheduleAutoTitle: (pluginId, taskId, text) => ports.projects?.scheduleAutoTitle(pluginId, taskId, text),
    async send(pluginId, taskId, clientId, text, guard, validateTarget, delivery, images = [], options) {
      guard();
      const queue = current().queue ?? fail('HOST_NOT_READY');
      const name = sanitizeSourceName(ports.pluginName(pluginId));
      const sourcePlugin = { pluginId, ...(name ? { name } : {}) };
      const validate = async () => {
        guard();
        await validateTarget();
        await ports.acceptsInput(taskId, guard);
        guard();
      };
      await validate();
      const delegated = (await ports.store(guard).getById(clientId))?.delegation !== undefined;
      guard();
      const generation = epoch;
      let started = false;
      return deliverAttachments(images, guard, files => queue.enqueueTarget(
        taskId, clientId, text, sourcePlugin, delivery, validate, {
          ...(options?.context ? { context: options.context } : {}),
          ...(delegated ? { delegated: true as const } : {}),
          files,
          assertPending: guard,
          onSteerAccepted(execution) {
            started = true;
            if (execution && generation === epoch) track(clientId, taskId, execution);
          },
          onQueueAcceptanceStarted() {
            if (started) return;
            guard();
            started = true;
          },
        },
      ), { sessionId: taskId, retainStaged: () => started });
    },
    async withdraw(taskId, clientId, guard) {
      guard();
      const queue = current().queue ?? fail('HOST_NOT_READY');
      await queue.cancel(taskId, [clientId], undefined, false, async () => guard(), guard);
      running.delete(clientId);
    },
    async deliverySettled(taskId, clientId, guard) {
      const queue = current().queue;
      if (!queue) return false;
      try {
        const settled = await queue.targetSettled(taskId, clientId, guard);
        settledReadFailing = false;
        return settled;
      } catch (error) {
        guard();
        if (!settledReadFailing) log.warn('plugin target settlement could not be read', { code: (error as { code?: unknown })?.code });
        settledReadFailing = true;
        return false;
      }
    },
  };

  const unsupportedSend = (request: PluginTargetRequest): boolean => {
    if (request.kind !== 'send') return false;
    if ((request.invocationId !== undefined && !invocations) || (request.delegation !== undefined && !ports.delegation)) return true;
    if (request.target?.kind !== 'project') return false;
    if (request.useWorktree === true && ports.worktrees?.available() !== true) return true;
    const route = request.route as Partial<PluginTargetRoute> | undefined;
    return !ports.projects || (route === undefined && ports.projects.supportsDefaultRoute?.() !== true)
      || (typeof route === 'object' && route !== null
        && (route.modelGroup !== undefined || route.agentDeviceId !== undefined || route.agentKind === 'acp'));
  };

  return {
    async handle(pluginId, payload, assertAuthorized, canWrite) {
      const request = payload as PluginTargetRequest | null;
      if (!request || (request.kind !== 'send' && request.kind !== 'cancel')) {
        return scope.run({ guard: assertAuthorized, queue: ports.queue() },
          () => slot.handle(pluginId, payload, assertAuthorized));
      }
      assertAuthorized();
      if (unsupportedSend(request)) fail('UNSUPPORTED_CAPABILITY');
      if (!canWrite()) fail('PERMISSION_DENIED');
      const admitted = ports.admit();
      const generation = epoch;
      const guard = () => {
        assertAuthorized();
        if (!canWrite() || generation !== epoch) fail('PERMISSION_DENIED');
        admitted();
      };
      guard();
      return scope.run({ guard, queue: ports.queue() }, () => slot.handle(pluginId, payload, guard));
    },
    async accepted(sessionId, item, execution) {
      const generation = epoch;
      const guard = () => {
        if (generation !== epoch) fail('PERMISSION_DENIED');
      };
      try {
        await scope.run({ guard, queue: ports.queue() }, () => slot.assertQueuedDelivery(sessionId, item.clientId));
        guard();
      } catch (error) {
        const terminal = { ...execution, outcome: 'failed' as const };
        if (generation !== epoch) {
          if (boundary <= generation) heldTerminals.set(item.clientId, { taskId: sessionId, terminal });
          throw error;
        }
        saveTerminal(item.clientId, sessionId, terminal);
        throw new AcceptedInputRejected(pluginTargetRejectionMessage(item.sourcePlugin, error));
      }
      track(item.clientId, sessionId, execution);
    },
    settled(sessionId, execution, outcome, outputMessageId) {
      const terminal = { ...execution, outcome, ...(outputMessageId ? { outputMessageId } : {}) };
      const key = executionKey(sessionId, execution);
      ended.delete(key);
      ended.set(key, terminal);
      if (ended.size > RECENT_TERMINALS) ended.delete(ended.keys().next().value!);
      for (const [clientId, entry] of running) {
        if (entry.taskId !== sessionId || !isSameSessionExecution(entry.execution, execution)) continue;
        running.delete(clientId);
        if (held) heldTerminals.set(clientId, { taskId: sessionId, terminal });
        else saveTerminal(clientId, sessionId, terminal);
      }
    },
    flush() {
      return settling.size ? Promise.allSettled([...settling]) : undefined;
    },
    reset() {
      epoch += 1;
      boundary = epoch;
      held = false;
      running.clear();
      ended.clear();
      heldTerminals.clear();
    },
    hold() {
      epoch += 1;
      held = true;
      ended.clear();
    },
    resume() {
      held = false;
      const pending = [...heldTerminals];
      heldTerminals.clear();
      for (const [clientId, entry] of pending)
        saveTerminal(clientId, entry.taskId, entry.terminal, () => { heldTerminals.set(clientId, entry); });
    },
    delegationExecution: () => slot.supportsDelegationExecution(),
    review: {
      attach() {
        reviewAttached = true;
        return async sessionId => {
          const delegation = ports.delegation;
          const queue = ports.queue();
          if (!delegation || !queue) throw new Error('Delegated task review is unavailable');
          const generation = epoch;
          const guard = () => {
            if (generation !== epoch) fail('PERMISSION_DENIED');
          };
          return createPluginTargetReviewLoader({
            owner: () => delegation.owner(),
            activeInput: id => queue.targetReviewInput(id),
            drain: () => queue.drainHistory(sessionId),
            assertDelivery: (taskId, clientId) => scope.run({ guard, queue }, () => slot.assertQueuedDelivery(taskId, clientId)),
            approvalRevision: pluginId => delegation.revision(pluginId),
            permissionCeiling: pluginId => delegation.permissionCeiling(pluginId),
          })(sessionId);
        };
      },
    },
  };
}
