import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { makerChatStore } from '@/lib/makerChatStore';
import type { AgentTaskUpdate } from '@/lib/makerChatStore';
import { isRemoteSession, isRemoteSessionSticky } from '@/lib/makerTransport';

export interface RunningBashTask {
  taskId: string;
  title?: string;
  service?: boolean;
  toolUseId?: string;
}

export function countWorkingBashTasks(tasks: readonly RunningBashTask[]): number {
  return tasks.filter((task) => !task.service).length;
}

export function listRunningClaudeBashTasks(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
): RunningBashTask[] {
  if (!taskUpdates || taskUpdates.size === 0) return [];
  const out = new Map<string, RunningBashTask>();
  for (const update of taskUpdates.values()) {
    if (update.provider !== 'claude-code') continue;
    if (update.taskType !== 'local_bash') continue;
    if (update.status !== 'running') continue;
    if (out.has(update.taskId)) continue;
    out.set(update.taskId, {
      taskId: update.taskId,
      ...(update.title ? { title: update.title } : {}),
      ...(update.backgroundCommandKind === 'service' ? { service: true } : {}),
      ...(update.parentToolUseId ? { toolUseId: update.parentToolUseId } : {}),
    });
  }
  return [...out.values()];
}

export function useBackgroundBashTasks(
  sessionId: string | undefined,
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  historyLoaded?: boolean,
): {
  tasks: RunningBashTask[];
  stopping: boolean;
  stopAll: () => Promise<void>;
} {
  const [stopping, setStopping] = useState(false);

  const remoteMirror = Boolean(sessionId) && isRemoteSession(sessionId as string);

  useEffect(() => {
    if (!sessionId || remoteMirror) return;
    const api = window.electronAPI?.maker;
    if (!api?.listSessionBackgroundTasks) return;
    let disposed = false;
    const staleRunningCandidates = isRemoteSessionSticky(sessionId)
      ? undefined
      : makerChatStore.captureRunningClaudeTaskIds(sessionId);
    void api
      .listSessionBackgroundTasks(sessionId)
      .then(({ tasks }) => {
        if (disposed || !Array.isArray(tasks)) return;
        if (isRemoteSessionSticky(sessionId)) return;
        if (tasks.length === 0 && !(staleRunningCandidates && staleRunningCandidates.size > 0)) {
          return;
        }
        makerChatStore.seedBackgroundTaskSnapshots(
          sessionId,
          tasks,
          staleRunningCandidates ? { staleRunningCandidates } : undefined,
        );
      })
      .catch(() => {
      });
    return () => {
      disposed = true;
    };
  }, [sessionId, remoteMirror, historyLoaded]);

  const tasks = useMemo(
    () => (remoteMirror ? [] : listRunningClaudeBashTasks(taskUpdates)),
    [remoteMirror, taskUpdates],
  );

  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const stopAll = useCallback(async () => {
    const api = window.electronAPI?.maker;
    if (!sessionId || !api?.stopAgentTask) return;
    const targets = tasksRef.current;
    if (targets.length === 0) return;
    setStopping(true);
    try {
      await Promise.allSettled(targets.map((t) => api.stopAgentTask(sessionId, t.taskId)));
    } finally {
      setStopping(false);
    }
  }, [sessionId]);

  return { tasks, stopping, stopAll };
}
