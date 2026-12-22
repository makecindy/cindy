import {
  capWorkLouderTaskTitle,
  type WorkLouderCodexPublishedTask,
} from '../../../../shared/workLouderCodex';

export type SidebarTaskPublishFn = (
  tasks: WorkLouderCodexPublishedTask[],
) => Promise<unknown> | undefined;

export const SIDEBAR_TASK_RETRY_MS = 30_000;

export interface SidebarTaskPublisher {
  publish(tasks: WorkLouderCodexPublishedTask[]): void;
}

export function createSidebarTaskPublisher(deps: {
  publish: SidebarTaskPublishFn;
  now?: () => number;
}): SidebarTaskPublisher {
  const now = deps.now ?? Date.now;
  let lastKey = '';
  let lastFailed = false;
  let lastFailedAt = 0;
  let attempt = 0;
  return {
    publish(tasks) {
      const capped = tasks.map((task) => ({
        ...task,
        title: task.title == null ? null : capWorkLouderTaskTitle(task.title),
      }));
      const key = JSON.stringify(capped);
      if (key === lastKey) {
        if (!lastFailed) return;
        if (now() - lastFailedAt < SIDEBAR_TASK_RETRY_MS) return;
      }
      const current = (attempt += 1);
      let result: Promise<unknown> | undefined;
      try {
        result = deps.publish(capped);
      } catch {
        lastKey = key;
        lastFailed = true;
        lastFailedAt = now();
        return;
      }
      if (result === undefined) {
        lastKey = key;
        lastFailed = false;
        return;
      }
      lastKey = key;
      lastFailed = false;
      void result.then(
        () => {
          if (current === attempt) lastFailed = false;
        },
        () => {
          if (current === attempt) {
            lastFailed = true;
            lastFailedAt = now();
          }
        },
      );
    },
  };
}
