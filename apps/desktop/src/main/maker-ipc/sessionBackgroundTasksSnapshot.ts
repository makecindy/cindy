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
