import { isSharedTaskPeer } from '@cindy/device-link';
import type { BatchTwoPorts } from '../agent/wave4/runtimeOwners.js';
import { createTaskCopySource, type TaskCopyBackground } from '../agent/wave4/taskCopyCore.js';
import type { TaskCopySourceLink } from '../agent/wave4/taskSendCore.js';

function notReady(): never { throw new Error('MIGRATION_HOST_NOT_READY'); }

export function assembleTaskCopySource(
  profile: string, input: Pick<BatchTwoPorts, 'engine' | 'records' | 'device' | 'drainTaskHistories' | 'taskLink' | 'taskVersion' | 'taskTurns' | 'taskBindings'>,
  holdGeneration: () => number, background: TaskCopyBackground,
) {
  return createTaskCopySource({
    holdGeneration, background,
    bindings: () => input.taskBindings?.(),
    taskLink() {
      const link = input.taskLink?.() as Partial<TaskCopySourceLink> | null | undefined;
      return link && typeof link.captureRemoteAgentAccess === 'function' && typeof link.invokeTaskMigration === 'function' &&
        typeof link.uploadTaskMigrationFile === 'function' && typeof link.discardTaskMigrationFile === 'function'
        ? link as TaskCopySourceLink : null;
    },
    capture() {
      const engine = input.engine();
      const device = input.device();
      const drain = input.drainTaskHistories;
      if (!engine || !drain || !device || isSharedTaskPeer(device)) notReady();
      const maker = engine.getMaker();
      if (!maker) notReady();
      return {
        profile, device, version: input.taskVersion?.(),
        busy: id => input.records.busy(id) || !!input.taskTurns?.busy(id),
        drain, turns: input.taskTurns,
        check() {
          if (engine !== input.engine() || maker !== engine.getMaker() || input.device() !== device)
            throw new Error('MIGRATION_OWNER_CHANGED');
        },
      };
    },
  });
}
