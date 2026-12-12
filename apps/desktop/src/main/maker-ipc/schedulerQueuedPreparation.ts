export class SchedulerQueuedPreparationError extends Error {
  constructor(cause: unknown) {
    super('Scheduled prompt preparation failed', { cause });
    this.name = 'SchedulerQueuedPreparationError';
  }
}

export interface TaskMoveBlock {
  state: 'moving' | 'moved';
  message: string;
}

export function taskMoveBlockFromRejection(message: string): TaskMoveBlock | undefined {
  const prefix = '[PRECONDITION_FAILED] ';
  const detail = message.startsWith(prefix) ? message.slice(prefix.length) : message;
  if (detail.startsWith('TASK_MOVING:')) return { state: 'moving', message: detail };
  if (detail.startsWith('TASK_MOVED:')) return { state: 'moved', message: detail };
}
