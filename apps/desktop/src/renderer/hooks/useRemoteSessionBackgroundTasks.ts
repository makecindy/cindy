import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import {
  canManageBackgroundTasks,
  stopAllBackgroundTasks,
  stopBackgroundTask,
} from '@/lib/backgroundTaskStop';
import { listSessionBackgroundTasksFor, sessionBackgroundActivityFor } from '@/lib/makerTransport';

import type { RunningBashTask } from './useBackgroundBashTasks';
import { useDocumentVisible } from './useWindowVisible';

const POLL_MS = 15_000;

interface RemoteBackgroundState {
  active: boolean;
  tasks: RunningBashTask[];
}

const EMPTY_STATE: RemoteBackgroundState = { active: false, tasks: [] };

export function pickRemoteBashTasks(
  tasks: ReadonlyArray<{
    taskId: string;
    taskType?: string;
    title?: string;
    provider?: string;
    backgroundCommandKind?: string;
    toolUseId?: string;
  }>,
): RunningBashTask[] {
  const out = new Map<string, RunningBashTask>();
  for (const task of tasks) {
    if (task.taskType !== 'local_bash' || task.provider === 'pi') continue;
    if (out.has(task.taskId)) continue;
    out.set(task.taskId, {
      taskId: task.taskId,
      ...(task.title ? { title: task.title } : {}),
      ...(task.backgroundCommandKind === 'service' ? { service: true } : {}),
      ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
    });
  }
  return [...out.values()];
}

function sameState(a: RemoteBackgroundState, b: RemoteBackgroundState): boolean {
  return (
    a.active === b.active &&
    a.tasks.length === b.tasks.length &&
    a.tasks.every(
      (task, i) =>
        task.taskId === b.tasks[i].taskId &&
        task.title === b.tasks[i].title &&
        task.service === b.tasks[i].service &&
        task.toolUseId === b.tasks[i].toolUseId,
    )
  );
}

export function useRemoteSessionBackgroundTasks(
  sessionId: string | undefined,
  deviceId: string | undefined,
  foregroundRunning: boolean,
): RemoteBackgroundState & { stopping: boolean; stopAll: () => Promise<void> } {
  const { t } = useTranslation();
  const remoteDevices = useRemoteDevices();
  const connected =
    Boolean(deviceId) && remoteDevices.some((d) => d.deviceId === deviceId && d.connected);
  const visible = useDocumentVisible(Boolean(deviceId));
  const enabled =
    Boolean(sessionId && canManageBackgroundTasks(sessionId)) &&
    connected &&
    visible &&
    !foregroundRunning;

  const viewKey = sessionId && deviceId ? `${deviceId}\u0000${sessionId}` : null;
  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;

  const [snapshot, setSnapshot] = useState<RemoteBackgroundState & { viewKey?: string }>(
    EMPTY_STATE,
  );
  const [stoppingViewKey, setStoppingViewKey] = useState<string | null>(null);
  const issuedSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);

  useEffect(() => {
    if (!enabled || !sessionId || !viewKey) {
      setSnapshot(EMPTY_STATE);
      return;
    }
    let disposed = false;
    let inFlight = false;
    const read = () => {
      if (inFlight) return;
      inFlight = true;
      const seq = ++issuedSeqRef.current;
      void Promise.all([
        sessionBackgroundActivityFor(sessionId),
        listSessionBackgroundTasksFor(sessionId),
      ])
        .then(([activity, list]) => {
          if (disposed || seq <= appliedSeqRef.current) return;
          appliedSeqRef.current = seq;
          const next = {
            active: activity?.active === true,
            tasks: pickRemoteBashTasks(Array.isArray(list?.tasks) ? list.tasks : []),
          };
          setSnapshot((prev) =>
            prev.viewKey === viewKey && sameState(prev, next) ? prev : { ...next, viewKey },
          );
        })
        .finally(() => {
          inFlight = false;
        });
    };
    read();
    const timer = setInterval(read, POLL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [enabled, sessionId, viewKey]);

  const current = enabled && viewKey && snapshot.viewKey === viewKey ? snapshot : EMPTY_STATE;
  const currentRef = useRef(current);
  currentRef.current = current;

  const stopAll = useCallback(async () => {
    if (!sessionId || !viewKey) return;
    const { active, tasks } = currentRef.current;
    if (!active && tasks.length === 0) return;
    setStoppingViewKey(viewKey);
    try {
      if (active) {
        await stopAllBackgroundTasks(sessionId);
      } else {
        const results = await Promise.allSettled(
          tasks.map((task) => stopBackgroundTask(sessionId, task.taskId)),
        );
        const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (failed) throw failed.reason;
      }
      if (viewKeyRef.current === viewKey) {
        appliedSeqRef.current = issuedSeqRef.current;
        setSnapshot({ ...EMPTY_STATE, viewKey });
      }
    } catch (error) {
      reportBackgroundTaskStopFailure(error, t);
    } finally {
      setStoppingViewKey((prev) => (prev === viewKey ? null : prev));
    }
  }, [sessionId, viewKey, t]);

  return {
    active: current.active,
    tasks: current.tasks,
    stopping: viewKey !== null && stoppingViewKey === viewKey,
    stopAll,
  };
}
