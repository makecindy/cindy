import { isDeepStrictEqual } from 'node:util';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { readMessageSourcePluginRelay } from '@cindy/maker-shared/message-source';
import { createPluginMessageAttachmentsDeliverer } from '../../../desktop/src/main/cindy-media/pluginMessageDeliveryCore.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import { isGhostCardModelRouteAvailable } from '../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { clampPluginTaskPermissionMode, readPluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { writePluginSessionImChannel } from '../../../desktop/src/main/localDb/pluginSessionImChannelCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  createPluginTaskService, PluginTaskError, type PluginTaskService, type PluginTaskServiceDeps,
} from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import { isSameSessionExecution, queuedInputBelongsTo, type SessionExecutionIdentity } from '../../../desktop/src/main/maker-ipc/sessionExecutionOwnership.js';
import {
  PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS,
  type PluginTaskRequest,
  type PluginTaskRun,
  type PluginTaskView,
} from '../../../desktop/src/shared/pluginTasks.js';
import type { HostPluginTaskLifecycleHooks } from '../agent/coordinator-deps.js';
import type { PluginTaskQueue } from '../agent/pluginTaskQueueCore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { HostPluginImProjects } from './pluginImProjectsCore.js';
import { pluginTaskDefaultsOf } from './pluginTaskDefaultRouteCore.js';
import type { HostPluginInvocationPorts } from './pluginInvocationLedgerCore.js';

const log = createLogger('plugin-task-dispatch');

const deliverAttachments = createPluginMessageAttachmentsDeliverer({
  blobStore: hostBlobStore,
  ingestMedia: hostMediaIngest.ingestMedia,
});

export function taskRunSettled(run: PluginTaskRun): boolean {
  return ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status);
}

export function projectObservedRun(
  run: PluginTaskRun,
  observed: ReturnType<PluginTaskQueue['observe']>,
): PluginTaskRun {
  const owns = (id: string) => id === run.inputMessageId || run.inputClientIds?.includes(id) === true;
  if (taskRunSettled(run) || observed?.pending.some(item => queuedInputBelongsTo(item, owns))) return run;
  if (observed && isSameSessionExecution(observed.execution, run.execution) && observed.active.some(owns)) return run;
  return {
    ...run,
    status: 'reconciling',
    error: 'No matching live execution or pending input; inspect the task before sending a new request.',
  };
}

export function attachRunPreview(
  run: PluginTaskRun,
  live: { execution: SessionExecutionIdentity | null; text: string | null } | null | undefined,
): PluginTaskRun {
  if (run.status !== 'running' || !run.execution || !live?.text) return run;
  if (!isSameSessionExecution(live.execution, run.execution)) return run;
  let text = stripInternalWebCitations(live.text);
  if (text.length > PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS) {
    const end = PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS;
    text = text.slice(0, /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end);
  }
  return text ? { ...run, preview: { text } } : run;
}

export type TaskAction = Extract<PluginTaskRequest, { kind: 'send' | 'cancel' }>;

interface Attempt {
  taskId: string;
  pluginId: string;
  service: PluginTaskService;
  assertReceipt(execution?: SessionExecutionIdentity): Promise<void>;
  accepting?: boolean;
  execution?: SessionExecutionIdentity;
}

function unavailable(): never {
  throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Only local built-in plugin tasks are supported');
}

export function createPluginTaskDispatch() {
  const active = new Map<string, Attempt>();
  const pending = new Map<Promise<void>, string>();
  const track = (attempt: Attempt, work: () => Promise<void>) => {
    const job = Promise.resolve().then(work);
    pending.set(job, attempt.pluginId);
    const remove = () => { pending.delete(job); };
    void job.then(remove, remove);
    return job;
  };
  function forget(clientId: string, attempt: Attempt) {
    if (active.get(clientId) === attempt) active.delete(clientId);
  }
  const hooks: HostPluginTaskLifecycleHooks = {
    async onAccepted(taskId, item, execution) {
      const attempt = active.get(item.clientId);
      if (!attempt || attempt.taskId !== taskId || attempt.accepting || attempt.execution
        || attempt.pluginId !== item.sourcePlugin?.pluginId) {
        throw new PluginTaskError('PERMISSION_DENIED', 'No current dispatch for this input');
      }
      attempt.accepting = true;
      try {
        await track(attempt, async () => {
          await attempt.assertReceipt();
          await attempt.service.accept(taskId, item, execution);
          await attempt.assertReceipt(execution);
          attempt.execution = execution;
        });
      } catch (error) {
        forget(item.clientId, attempt);
        throw error;
      }
    },
    onDiscarded(taskId, item, status) {
      const attempt = active.get(item.clientId);
      if (!attempt || attempt.taskId !== taskId || attempt.pluginId !== item.sourcePlugin?.pluginId) return;
      forget(item.clientId, attempt);
      void track(attempt, () => attempt.service.discard(taskId, item, status));
    },
    onSettled(taskId, execution, outcome, outputMessageId) {
      for (const [id, attempt] of active) {
        if (attempt.taskId !== taskId || !isSameSessionExecution(execution, attempt.execution)) continue;
        forget(id, attempt);
        void track(attempt, () => attempt.service.settle(taskId, execution, outcome, outputMessageId));
      }
    },
  };
  function prepare(input: {
    pluginId: string;
    request: TaskAction;
    client: DbClient;
    queue: PluginTaskQueue;
    check(): void;
    readSession(id: string): Promise<PluginTaskView | null>;
    readLiveSession: PluginTaskServiceDeps['readLiveSession'];
    modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
    getGhost(id: string): InstalledGhost | null;
    scheduleAutoTitle?(taskId: string, text: string, assertCurrent: () => void): void;
    invocations?: HostPluginInvocationPorts;
    imProjects?: HostPluginImProjects;
    sessionPatched?(taskId: string, patch: Record<string, unknown>): void;
  }) {
    const { request, pluginId, client, queue, invocations } = input;
    if (request.lane !== undefined || (request.kind === 'send'
      && (request.followUps !== undefined || (request.invocationId !== undefined && !invocations)))) unavailable();
    input.check();
    const read = () => readPluginTaskConfig(pluginId, { allowMigrate: false });
    const config = read();
    const defaults = () => pluginTaskDefaultsOf(input.getGhost(pluginId), read());
    const projected = defaults();
    const check = () => {
      input.check();
      if (!isDeepStrictEqual(config, read()) || !isDeepStrictEqual(projected, defaults())) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Task policy changed');
      }
    };
    const store = createPluginTaskStore(client);
    const recordImChannel = async (taskId: string, platform: string) => {
      try {
        check();
        const imChannel = await writePluginSessionImChannel(client.drizzle, taskId, platform);
        check();
        if (imChannel) input.sessionPatched?.(taskId, { imChannel });
      } catch { log.warn('plugin task channel could not be recorded', { taskId }); }
    };
    const service: PluginTaskService = createPluginTaskService({
      store: {
        ...store,
        async insert(row) {
          check();
          if (row.operation !== 'send' || row.pluginId !== pluginId) unavailable();
          await store.insert(row);
        },
        async save(row) {
          check();
          if (row.operation !== 'send' || row.pluginId !== pluginId) unavailable();
          await store.save(row);
        },
      },
      assertCurrent: check,
      assertAuthorized(id) {
        check();
        if (id !== pluginId) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin changed');
      },
      readPermissionMode: () => {
        const current = defaults();
        return current ? clampPluginTaskPermissionMode(current.permissionMode) : undefined;
      },
      readModelPreference: () => defaults() ?? {},
      ...(input.imProjects ? { assertImProjectDispatch: input.imProjects.serviceDeps(check).assertImProjectDispatch } : {}),
      ...(invocations ? {
        prepareInvocation(id: string, operationId: string, parentId?: string, operation?: string, sessionId?: string) {
          check();
          if (id !== pluginId) unavailable();
          try { return invocations.prepareInvocation(id, operationId, parentId, operation, sessionId); }
          catch { throw new PluginTaskError('INVALID_INVOCATION', 'Host invocation is unavailable'); }
        },
        acceptInvocation(id: string, invocationId: string, operationId?: string) {
          if (id === pluginId) invocations.acceptInvocation(id, invocationId, operationId);
        },
      } : {}),
      ...(input.scheduleAutoTitle ? {
        scheduleAutoTitle(id: string, taskId: string, text: string) {
          check();
          if (id !== pluginId) unavailable();
          input.scheduleAutoTitle!(taskId, text, input.check);
        },
      } : {}),
      createSession: unavailable,
      readLiveSession: input.readLiveSession,
      async readSession(id) {
        const view = await input.readSession(id);
        check();
        if (view && (view.resolvedConfig.agentDeviceId || view.resolvedConfig.agentKind === 'acp')) unavailable();
        return view;
      },
      async resolveRoute(id, route) {
        check();
        if (id !== pluginId || !route?.providerId || route.agentDeviceId || route.modelGroup || route.agentKind === 'acp') unavailable();
        const valid = await isGhostCardModelRouteAvailable(route, input.modelRouteSources());
        check();
        if (!valid) throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Task route changed');
        return route;
      },
      async dispatch(id, taskId, clientId, text, items = [], context, relay, contextItems = [], imAdmission) {
        if (imAdmission) unavailable();
        const fromGuest = relay !== undefined && relay.sender.isOwner !== true;
        const sourceRelay = readMessageSourcePluginRelay(relay)
          ?? (relay && readMessageSourcePluginRelay({ ...relay, sender: { ...relay.sender, name: relay.sender.id.slice(0, 64) } }));
        check();
        if (id !== pluginId || active.has(clientId)) unavailable();
        const runId = clientId.slice('plugin-task:'.length);
        const attempt: Attempt = {
          service, taskId, pluginId,
          async assertReceipt(execution) {
            check();
            const receipt = await store.get(runId);
            check();
            if (!receipt || receipt.operation !== 'send' || receipt.pluginId !== pluginId || receipt.targetId !== taskId
              || active.get(clientId) !== attempt) unavailable();
            const run: PluginTaskRun = JSON.parse(receipt.payload);
            if (run.inputMessageId !== clientId || run.runId !== runId || run.taskId !== taskId
              || (execution ? run.status !== 'running' || !isSameSessionExecution(run.execution, execution)
                : run.status !== 'queued' || run.execution)) {
              throw new PluginTaskError('REQUEST_EXPIRED', 'Task run changed');
            }
          },
        };
        active.set(clientId, attempt);
        const validate = async () => {
          check();
          if (active.get(clientId) !== attempt) throw new PluginTaskError('REQUEST_EXPIRED', 'Input expired');
          await service.assertDispatch(pluginId, taskId);
          check();
        };
        const assertPending = () => {
          check();
          if (active.get(clientId) !== attempt) throw new PluginTaskError('REQUEST_EXPIRED', 'Input expired');
        };
        let started = false;
        try {
          const outcome = await deliverAttachments(items, assertPending, async (files, contextFiles) => {
            assertPending();
            return queue.enqueueInput(taskId, clientId, text, pluginId, validate, {
              context, files, contextFiles, assertPending, fromGuest, ...(sourceRelay ? { relay: sourceRelay } : {}),
              onQueueAcceptanceStarted() {
                assertPending();
                started = true;
              },
            });
          }, { sessionId: taskId, contextItems, retainStaged: () => started });
          if (!outcome.ok) forget(clientId, attempt);
          else if (sourceRelay) await recordImChannel(taskId, sourceRelay.platform);
          return outcome;
        } catch (error) {
          if (!attempt.accepting) forget(clientId, attempt);
          if (!started) {
            check();
            return { ok: false };
          }
          throw error;
        }
      },
      inspect: queue.inspect,
      async cancel(id, taskId, ids, execution, mode) {
        const validate = async () => {
          check();
          await service.get(id, taskId);
          check();
        };
        await validate();
        return queue.cancel(taskId, ids, execution, mode === 'withdraw-failed', validate, check);
      },
    });
    return async () => {
      check();
      const result = request.kind === 'send'
        ? await service.send(pluginId, request)
        : await service.cancel(pluginId, request.runId);
      check();
      return result;
    };
  }
  return {
    prepare, hooks,
    flush(pluginId?: string) {
      const jobs = [...pending].filter(([, id]) => !pluginId || id === pluginId);
      return jobs.length ? Promise.allSettled(jobs.map(([work]) => work)) : undefined;
    },
    reset() { active.clear(); },
  };
}
