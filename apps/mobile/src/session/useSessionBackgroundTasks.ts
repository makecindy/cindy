import { useCallback, useEffect, useRef, useState } from 'react';
import { DeviceLinkError } from '@cindy/device-link';
import { isBackgroundCommandStalled } from '@cindy/maker-shared/agent-task';
import type { useDeviceLink } from '@/device-link/DeviceLinkContext';

type BackgroundTaskQuery = {
  enabled: boolean;
  deviceId: string;
  sessionId: string;
  invoke: ReturnType<typeof useDeviceLink>['invoke'];
  accountGeneration: number;
  connectionEpoch: number;
};

type BackgroundTask = { taskId?: string; taskType?: string; backgroundCommandKind?: string };
type OutputTail = { ok?: boolean; ageMs?: number } | null;
type Snapshot = { scope: string; count: number; stalledTaskIds: readonly string[] };

const NO_TASK_IDS: readonly string[] = [];

async function findStalledTaskIds(
  tasks: readonly BackgroundTask[],
  readTail: (taskId: string) => Promise<OutputTail>,
): Promise<readonly string[]> {
  const work = tasks.filter(task => task.backgroundCommandKind !== 'service');
  const ids: string[] = [];
  for (const { taskId, taskType } of work) {
    if (!taskId || taskType !== 'local_bash') return NO_TASK_IDS;
    const tail = await readTail(taskId).catch(() => null);
    const ageMs = tail?.ok ? tail.ageMs : undefined;
    if (!isBackgroundCommandStalled({ running: true, service: false, ageMs })) return NO_TASK_IDS;
    ids.push(taskId);
  }
  return ids;
}

export function useSessionBackgroundTasks({
  enabled, deviceId, sessionId, invoke, accountGeneration, connectionEpoch,
}: BackgroundTaskQuery) {
  const scope = enabled ? JSON.stringify([accountGeneration, deviceId, sessionId, connectionEpoch]) : null;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const stopEpochRef = useRef(0);

  useEffect(() => {
    if (!scope) {
      setSnapshot(null);
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const options = {
      background: true,
      preSend: () => {
        if (disposed) throw new Error('Background task status is no longer visible');
      },
    };
    const read = async () => {
      const stopEpoch = stopEpochRef.current;
      try {
        const result = await invoke<{ tasks?: unknown } | null>(
          deviceId, 'maker:session-background-tasks:list', [sessionId], options,
        );
        if (disposed) return;
        const tasks: BackgroundTask[] = Array.isArray(result?.tasks) ? result.tasks : [];
        const stalledTaskIds = await findStalledTaskIds(tasks, taskId => invoke<OutputTail>(
          deviceId, 'maker:background-task:output-tail', [sessionId, taskId], options,
        ));
        if (disposed) return;
        const count = tasks.length;
        if (stopEpoch === stopEpochRef.current) {
          setSnapshot(previous => previous?.scope === scope && previous.count === count
            && previous.stalledTaskIds.join('\n') === stalledTaskIds.join('\n')
            ? previous : { scope, count, stalledTaskIds });
        }
      } catch (error) {
        if (disposed) return;
        setSnapshot(null);
        if (error instanceof DeviceLinkError &&
          (error.code === 'CHANNEL_NOT_ALLOWED' || error.code === 'ACCESS_REVOKED')) return;
      }
      timer = setTimeout(read, 15_000);
    };
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [deviceId, invoke, scope, sessionId]);

  const current = snapshot && snapshot.scope === scope ? snapshot : null;
  const stalledTaskIds = current?.stalledTaskIds ?? NO_TASK_IDS;
  const stopStalled = useCallback(async () => {
    const results = await Promise.allSettled(stalledTaskIds.map(async taskId => {
      await invoke(deviceId, 'maker:agent-task:stop', [sessionId, taskId]);
      stopEpochRef.current += 1;
      setSnapshot(previous => previous?.scope === scope && previous.stalledTaskIds.includes(taskId)
        ? {
          ...previous,
          count: previous.count - 1,
          stalledTaskIds: previous.stalledTaskIds.filter(id => id !== taskId),
        } : previous);
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }, [deviceId, invoke, scope, sessionId, stalledTaskIds]);

  return { count: current?.count ?? 0, stalledCount: stalledTaskIds.length, stopStalled };
}
