import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostPluginTaskExecutionPorts } from '../plugins/pluginTaskCreationCore.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';

type PluginTaskRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>> & {
  bindTaskExecutionPorts?(ports: HostPluginTaskExecutionPorts): void;
};

interface TaskCreationServices {
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  inputQueue: Record<string, (id: string) => unknown> & {
    pluginTaskQueue?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['queue'];
    bindPluginTaskLifecycle?: NonNullable<HostPluginTaskExecutionPorts['tasks']>['bind'];
  };
}

export function bindPluginTaskCreation(
  services: TaskCreationServices,
  input: { plugins(): PluginTaskRuntime | null; current(): boolean; sessionCreated(id: string): void },
) {
  const runtime = input.plugins();
  if (!runtime?.bindTaskExecutionPorts) return;
  const { inputQueue, taskWriteAdmission } = services;
  if (typeof inputQueue?.isTurnRunning !== 'function' || typeof inputQueue.isTurnRecovering !== 'function'
    || typeof inputQueue.hasPendingQueuedWork !== 'function') return;
  const taskQueue = inputQueue.pluginTaskQueue;
  const bind = inputQueue.bindPluginTaskLifecycle;
  runtime.bindTaskExecutionPorts({
    tasks: typeof taskQueue === 'function' && typeof bind === 'function' ? { queue: taskQueue, bind } : undefined,
    capture() {
      const admit = captureHostTaskWriteAdmission(taskWriteAdmission);
      return newId => {
        try {
          if (!input.current() || input.plugins() !== runtime || services.inputQueue !== inputQueue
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
  });
}
