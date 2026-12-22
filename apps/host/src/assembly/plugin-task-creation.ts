import { captureDomainAdmission } from './domain-admission.js';
import type { SharedWiringServices } from './wiring/services.js';
import { bindRetiredTaskWriter } from './plugin-task-writer.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostPluginTaskExecutionPorts } from '../plugins/pluginTaskCreationCore.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';

type PluginTaskRuntime = Partial<Pick<Awaited<ReturnType<typeof createHostPluginRuntime>>,
  'profileDir' | 'getGhostReadOnly' | 'bindTaskExecutionPorts'>>;

interface TaskCreationServices extends Partial<Pick<SharedWiringServices,
  'profileDir' | 'admission' | 'agentGraph' | 'targetedConfirmations' | 'eventHub'>> {
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  inputQueue: Record<string, (id: string) => unknown> & {
    profileHoldGeneration?(): number;
    pluginTaskQueue?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['queue'];
    bindPluginTaskLifecycle?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['bind'];
    onSilentStopSettled?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['onSilentStopSettled'];
  };
}

export function bindPluginTaskCreation(
  services: TaskCreationServices,
  input: { plugins(): PluginTaskRuntime | null; current(): boolean; sessionCreated(id: string): void },
) {
  const runtime = input.plugins();
  if (!runtime?.bindTaskExecutionPorts) return;
  const { inputQueue, taskWriteAdmission, admission, profileDir } = services;
  if (!admission || !profileDir || runtime.profileDir !== profileDir) return;
  let assertExclusive: () => void;
  try { assertExclusive = captureDomainAdmission(profileDir, admission); }
  catch { return; }
  if (typeof inputQueue?.isTurnRunning !== 'function' || typeof inputQueue.isTurnRecovering !== 'function'
    || typeof inputQueue.hasPendingQueuedWork !== 'function') return;
  const taskQueue = inputQueue.pluginTaskQueue;
  const bind = inputQueue.bindPluginTaskLifecycle;
  const plugin = runtime.getGhostReadOnly;
  const generation = inputQueue.profileHoldGeneration;
  const eventHub = services.eventHub;
  let original: typeof services.targetedConfirmations;
  const confirmations = () => {
    const controller = services.targetedConfirmations;
    if (!controller?.assertEndorsed || original && controller !== original) throw new Error('PERMISSION_DENIED');
    original = controller;
    return controller;
  };
  const graph = services.agentGraph;
  const taskPermissions = graph && plugin && eventHub && services.profileDir && typeof generation === 'function'
    ? bindRetiredTaskWriter({
        profileDir: services.profileDir,
        current: () => input.current() && input.plugins() === runtime && services.inputQueue === inputQueue
          && services.taskWriteAdmission === taskWriteAdmission && services.eventHub === eventHub
          && services.agentGraph === graph && original === services.targetedConfirmations
          && inputQueue.profileHoldGeneration === generation,
        admission: () => services.admission ?? null,
        owner: () => services.taskWriteAdmission.readOwnerStamp(),
        profileHoldGeneration: () => generation.call(inputQueue),
        assertWritable: () => services.taskWriteAdmission.assertWritable(),
        confirmations: {
          captureDocument: (...args) => confirmations().captureDocument(...args),
          confirmDocument: (...args) => confirmations().confirmDocument(...args),
          assertEndorsed(registration) {
            const controller = original ?? confirmations();
            if (!controller.assertEndorsed) throw new Error('PERMISSION_DENIED');
            controller.assertEndorsed(registration);
          },
        },
        plugin: id => plugin(id),
        session: id => graph.maker.getSession(id) ?? undefined,
        watchStart: (id, invalidate) => graph.maker.on(event => {
          if (event.type === 'session:created' && event.session.id === id) invalidate();
        }),
        publish: (sessionId, permissionMode) => eventHub.publish({
          type: 'session_changed', action: 'update', sessionId, patch: { permissionMode },
          ownerStamp: services.taskWriteAdmission.readOwnerStamp(),
        }),
      })
    : undefined;
  runtime.bindTaskExecutionPorts({
    taskPermissions,
    tasks: typeof taskQueue === 'function' && typeof bind === 'function' ? {
      queue: taskQueue, bind,
      idle: id => inputQueue.hasPendingQueuedWork(id) === false && inputQueue.isTurnRecovering(id) === false
        && inputQueue.isTurnRunning(id) === false,
      async drain(id) { await inputQueue.drainHistory(id); },
      ...(typeof inputQueue.onSilentStopSettled === 'function' ? {
        onSilentStopSettled: (id: string, settled: (sessionId: string, reason: string) => void) =>
          inputQueue.onSilentStopSettled!(id, settled),
      } : {}),
    } : undefined,
    capture() {
      const admit = captureHostTaskWriteAdmission(taskWriteAdmission);
      return newId => {
        try {
          assertExclusive();
          if (services.admission !== admission || services.profileDir !== profileDir || runtime.profileDir !== profileDir
            || !input.current() || input.plugins() !== runtime || services.inputQueue !== inputQueue
            || services.taskWriteAdmission !== taskWriteAdmission) throw new Error('Plugin runtime retired');
          admit();
        } catch {
          throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task owner changed');
        }
        if (newId && (inputQueue.isTurnRunning(newId) !== false || inputQueue.isTurnRecovering(newId) !== false
          || inputQueue.hasPendingQueuedWork(newId) !== false)) {
          throw new PluginTaskError('TASK_BUSY', 'Task has existing input', true);
        }
      };
    },
    sessionCreated: id => input.sessionCreated(id),
    ...(eventHub ? {
      sessionPatched: (sessionId: string, patch: Record<string, unknown>) => eventHub.publish({
        type: 'session_changed', action: 'update', sessionId, patch,
        ownerStamp: services.taskWriteAdmission.readOwnerStamp(),
      }),
    } : {}),
  });
}
