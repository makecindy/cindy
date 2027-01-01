import type { BackgroundTaskSnapshot } from '@cindy/maker-core';

export interface SessionBackgroundTasksSource {
  listBackgroundTasks(): BackgroundTaskSnapshot[];
  countPendingWakeContinuations(): number;
}

export interface SessionBackgroundTasks {
  tasks: BackgroundTaskSnapshot[];
  pendingContinuations: number;
}

export function snapshotSessionBackgroundTasks(live: SessionBackgroundTasksSource | undefined): SessionBackgroundTasks {
  return {
    tasks: live ? live.listBackgroundTasks() : [],
    pendingContinuations: live ? live.countPendingWakeContinuations() : 0,
  };
}

interface BackgroundCommandSession extends SessionBackgroundTasksSource {
  findBackgroundTaskOutputFile(taskId: string): string | undefined;
  stopBackgroundTask(taskId: string): Promise<void>;
}

interface BackgroundCommandSources {
  getLiveSession(sessionId: string): BackgroundCommandSession | undefined;
  getHeldCommands(sessionId: string): {
    listActiveBackgroundTasks(): BackgroundTaskSnapshot[];
    findBackgroundTaskOutputFile(taskId: string): string | undefined;
    stopBackgroundTask(taskId: string): boolean;
  } | undefined;
  closeSession(sessionId: string): Promise<void>;
  discardHeldCommands(sessionId: string): Promise<void>;
}

export function createBackgroundCommandAccess(deps: BackgroundCommandSources) {
  function getLiveSession(sessionId: string, includeLive = true): BackgroundCommandSession | undefined {
    const live = includeLive ? deps.getLiveSession(sessionId) : undefined;
    const held = deps.getHeldCommands(sessionId);
    if (!held) return live;
    return {
      listBackgroundTasks() {
        const tasks = held.listActiveBackgroundTasks();
        const ids = new Set(tasks.map(task => task.taskId));
        return tasks.concat((live?.listBackgroundTasks() ?? []).filter(task => !ids.has(task.taskId)));
      },
      countPendingWakeContinuations: () => live?.countPendingWakeContinuations() ?? 0,
      findBackgroundTaskOutputFile: id => held.findBackgroundTaskOutputFile(id) ?? live?.findBackgroundTaskOutputFile(id),
      async stopBackgroundTask(id) {
        if (!held.stopBackgroundTask(id)) await live?.stopBackgroundTask(id);
      },
    };
  }
  return {
    getLiveSession,
    captureStopTarget(sessionId: string, isCurrent: () => boolean) {
      return {
        async stopBackgroundTask(id: string) {
          if (isCurrent()) await getLiveSession(sessionId)?.stopBackgroundTask(id);
        },
      };
    },
    snapshot: (sessionId: string) => snapshotSessionBackgroundTasks(getLiveSession(sessionId)),
    async closeSession(sessionId: string) {
      await Promise.all([deps.discardHeldCommands(sessionId), deps.closeSession(sessionId)]);
    },
  };
}
