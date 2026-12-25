import { AsyncLocalStorage } from 'node:async_hooks';
import { sanitizeSourceName } from '@cindy/maker-shared/message-source';
import { createPluginMessageAttachmentsDeliverer } from '../../../desktop/src/main/cindy-media/pluginMessageDeliveryCore.js';
import {
  PluginTargetSlot,
  type PluginTargetStore,
  type PluginTargetTerminal,
} from '../../../desktop/src/main/cindy-brain/pluginTargetSlot.js';
import { isSameSessionExecution, type SessionExecutionIdentity } from '../../../desktop/src/main/maker-ipc/sessionExecutionOwnership.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import type {
  PluginTargetCandidate,
  PluginTargetKind,
  PluginTargetRef,
  PluginTargetRequest,
} from '../../../desktop/src/shared/pluginTargets.js';
import type { PluginTaskQueue } from '../agent/pluginTaskQueueCore.js';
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
  pause(): void;
  reset(): void;
}

const RECENT_TERMINALS = 64;

const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};

export function createHostPluginTargetDelivery(ports: HostPluginTargetDeliveryPorts): HostPluginTargetDelivery {
  const scope = new AsyncLocalStorage<{ guard: () => void; queue: PluginTaskQueue | null }>();
  const running = new Map<string, { taskId: string; execution: SessionExecutionIdentity }>();
  const ended = new Map<string, PluginTargetTerminal>();
  const settling = new Set<Promise<unknown>>();
  let epoch = 0;
  let settledReadFailing = false;
  const current = () => scope.getStore() ?? fail('HOST_NOT_READY');
  const executionKey = (taskId: string, execution: SessionExecutionIdentity) =>
    JSON.stringify([taskId, execution.instanceId, execution.generation]);
  const saveTerminal = (clientId: string, taskId: string, terminal: PluginTargetTerminal) => {
    const generation = epoch;
    const write = (async () => {
      const store = ports.store(() => {
        if (generation !== epoch) fail('PERMISSION_DENIED');
      });
      await store.settle(clientId, taskId, terminal);
    })().catch(error => log.warn('plugin target terminal receipt could not be saved', { code: (error as { code?: unknown })?.code }));
    settling.add(write);
    void write.finally(() => settling.delete(write));
  };
  const track = (clientId: string, taskId: string, execution: SessionExecutionIdentity) => {
    const terminal = ended.get(executionKey(taskId, execution));
    if (terminal) saveTerminal(clientId, taskId, terminal);
    else running.set(clientId, { taskId, execution });
  };
  const slot = new PluginTargetSlot();
  slot.adapter = {
    store: () => ports.store(current().guard),
    approvalRevision: pluginId => ports.approvalRevision(pluginId),
    candidates: kind => ports.candidates(kind, current().guard),
    targetForSession: sessionId => ports.targetForSession(sessionId, current().guard),
    session: (kind, id) => ports.session(kind, id, current().guard),
    assertCreatePermission: () => fail('UNSUPPORTED_CAPABILITY'),
    assertProjectDispatch: async () => fail('UNSUPPORTED_CAPABILITY'),
    create: async () => fail('UNSUPPORTED_CAPABILITY'),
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
      const generation = epoch;
      let started = false;
      return deliverAttachments(images, guard, files => queue.enqueueTarget(
        taskId, clientId, text, sourcePlugin, delivery, validate, {
          ...(options?.context ? { context: options.context } : {}),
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

  const unsupportedSend = (request: PluginTargetRequest): boolean => request.kind === 'send'
    && (request.target?.kind === 'project' || request.route !== undefined || request.autoTitle !== undefined
      || request.permissionMode !== undefined || request.invocationId !== undefined || request.delegation !== undefined);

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
      await scope.run({ guard, queue: ports.queue() }, () => slot.assertQueuedDelivery(sessionId, item.clientId));
      guard();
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
        saveTerminal(clientId, sessionId, terminal);
      }
    },
    flush() {
      return settling.size ? Promise.allSettled([...settling]) : undefined;
    },
    pause() {
      epoch += 1;
      ended.clear();
    },
    reset() {
      epoch += 1;
      running.clear();
      ended.clear();
    },
  };
}
