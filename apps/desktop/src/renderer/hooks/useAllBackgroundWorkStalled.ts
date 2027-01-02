import { useMemo } from 'react';

import { isBackgroundCommandStalled } from '@/lib/backgroundCommands';

import type { RunningBashTask } from './useBackgroundBashTasks';
import { useBackgroundCommandOutputTails } from './useBackgroundCommandOutputTails';

const POLL_MS = 30_000;
const NO_TASKS: readonly RunningBashTask[] = [];

export function useAllBackgroundWorkStalled(
  commands: { sessionId: string; tasks: readonly RunningBashTask[] } | undefined,
  enabled: boolean,
): boolean {
  const tasks = commands?.tasks ?? NO_TASKS;
  const taskIds = useMemo(
    () => tasks.filter((task) => !task.service).map((task) => task.taskId),
    [tasks],
  );
  const outputs = useBackgroundCommandOutputTails(commands?.sessionId, taskIds, {
    enabled,
    intervalMs: POLL_MS,
  });
  return enabled && taskIds.length > 0 && taskIds.every((taskId) => {
    const result = outputs.get(taskId)?.result;
    return isBackgroundCommandStalled({
      running: true,
      service: false,
      ageMs: result?.ok ? result.ageMs : undefined,
    });
  });
}
