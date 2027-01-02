import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ColdPluginTask } from '../agent/m7/coldPluginTaskCore.js';
import type { PluginTaskReceipt } from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import type { GhostPipeDispatcher } from '../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import type { RequestDocumentScope } from '../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';

export interface NativeTaskOrigin {
  request: HostIpcHandlerContext;
  scope: RequestDocumentScope;
  dispatcher: GhostPipeDispatcher;
  sessionId: string;
  plugin: string;
  lease: object;
  revision: string;
  check(): void;
}

type Call = Parameters<GhostPipeDispatcher['callGhostTool']>[0];
const dispatched = new WeakSet<RequestDocumentScope>();
const dispatches = new AsyncLocalStorage<{ origin?: NativeTaskOrigin; callId: string }>();

export function dispatchPluginTaskOrigin<T>(origin: NativeTaskOrigin, dispatcher: GhostPipeDispatcher,
  call: Call, send: (call: Call) => T): T {
  if (origin.request.caller !== 'local' || !origin.request.nativeHostInstance ||
      origin.request.callerDocument !== origin.scope.registration.document ||
      dispatcher !== origin.dispatcher || call.ghostId !== origin.plugin || call.sessionId !== origin.sessionId)
    throw new Error('ANSWER_CALL_CHANGED');
  origin.scope.assertCurrent();
  origin.check();
  if (dispatched.has(origin.scope)) throw new Error('ANSWER_CALL_CHANGED');
  dispatched.add(origin.scope);
  const callId = call.callId || randomUUID();
  return dispatches.run({ origin, callId }, () => send({ ...call, callId }));
}

type Pending = { origin: NativeTaskOrigin; lifetime: AbortSignal; check(): void };
type Created = Pending & { started?: () => boolean; receipt: PluginTaskReceipt; cold?: ColdPluginTask };

export function createPluginTaskOrigins() {
  let active: AbortController | undefined;
  const calls = new Map<string, Pending>();
  const tasks = new Map<string, Created>();
  const seenTasks = new Map<string, string>();
  function reset(enabled: boolean) {
    active?.abort();
    active = enabled ? new AbortController() : undefined;
  }
  function sent(dispatcher: GhostPipeDispatcher, plugin: string, callId: string) {
    const dispatch = dispatches.getStore();
    if (!dispatch?.origin || dispatch.callId !== callId) return;
    const { origin } = dispatch;
    delete dispatch.origin;
    if (!active || origin.plugin !== plugin || origin.dispatcher !== dispatcher) return;
    const lifetime = dispatcher.getPendingCallSignal(plugin, callId);
    if (!lifetime || lifetime.aborted || origin.scope.signal.aborted) return;
    const signal = AbortSignal.any([active.signal, origin.scope.signal, lifetime]);
    const pending = {
      origin, lifetime: signal,
      check() {
        signal.throwIfAborted();
        origin.scope.assertCurrent();
        origin.check();
        if (dispatcher.pendingCallSessionIdFor(plugin, callId) !== origin.sessionId ||
            dispatcher.getPendingCallSignal(plugin, callId) !== lifetime) throw new Error('PERMISSION_DENIED');
      },
    };
    calls.set(callId, pending);
    signal.addEventListener('abort', () => {
      if (calls.get(callId) === pending) calls.delete(callId);
    }, { once: true });
  }

  function begin(plugin: string, callId: string, requestKey: string, current: (revision: string) => void,
    started?: () => boolean) {
    const pending = calls.get(callId);
    if (!pending || pending.origin.plugin !== plugin || !requestKey) return;
    calls.delete(callId);
    let consumed = false;
    return (source: PluginTaskReceipt, cold?: ColdPluginTask) => {
      if (consumed) return;
      consumed = true;
      const receipt = Object.freeze({ ...source });
      const taskId = receipt.id;
      if (taskId && receipt.pluginId === plugin && receipt.operation === 'create') {
        seenTasks.set(taskId, plugin);
      }
      const { origin, lifetime } = pending;
      if (!taskId || receipt.pluginId !== plugin || receipt.operation !== 'create' ||
          receipt.targetId !== '' || receipt.requestKey !== requestKey || origin.sessionId === taskId ||
          lifetime.aborted || tasks.has(taskId)) {
        cold?.invalidate();
        return;
      }
      if (cold && (cold.receipt.id !== taskId || cold.receipt.pluginId !== plugin ||
          cold.receipt.requestKey !== requestKey || cold.receipt.createdAt !== receipt.createdAt ||
          cold.receipt.revision !== receipt.revision || cold.receipt.payload !== receipt.payload ||
          cold.receipt.fingerprint !== receipt.fingerprint)) {
        cold.invalidate();
        return;
      }
      const task = {
        receipt, cold, origin, lifetime,
        started,
        check() {
          pending.check();
          current(origin.revision);
        },
      };
      tasks.set(taskId, task);
      lifetime.addEventListener('abort', () => {
        if (tasks.get(taskId) === task) {
          tasks.delete(taskId);
          cold?.invalidate();
        }
      }, { once: true });
    };
  }

  function hasOrigin(plugin: string, taskId: string) {
    const task = tasks.get(taskId);
    return !!task && task.origin.plugin === plugin;
  }

  function hadOrigin(plugin: string, taskId: string) {
    return seenTasks.get(taskId) === plugin;
  }

  function claimOrigin(plugin: string, taskId: string) {
    const task = tasks.get(taskId);
    if (!task || task.origin.plugin !== plugin) return null;
    tasks.delete(taskId);
    try {
      task.check();
      if (task.started?.()) {
        task.cold?.invalidate();
        task.cold = undefined;
      } else task.cold?.assertCurrent();
      return task;
    } catch (error) {
      task.cold?.invalidate();
      throw error;
    }
  }
  return { sent, begin, hasOrigin, hadOrigin, claimOrigin, reset };
}

export type PluginTaskOrigins = ReturnType<typeof createPluginTaskOrigins>;
