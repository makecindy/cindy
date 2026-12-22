export interface SchedulerQueuedPreparation {
  onPreparing: () => Promise<void>;
  onPreparationFailed?: (error: unknown) => void;
}

export class SchedulerQueuedPreparationError extends Error {
  constructor(cause: unknown) {
    super('Scheduled prompt preparation failed', { cause });
    this.name = 'SchedulerQueuedPreparationError';
  }
}

export async function runSchedulerQueuedPreparation(
  clientId: string | undefined,
  preparations: Map<string, SchedulerQueuedPreparation>,
  onFailure: () => void,
): Promise<boolean> {
  const preparation = clientId ? preparations.get(clientId) : undefined;
  if (!preparation) return false;
  preparations.delete(clientId!);
  try {
    await preparation.onPreparing();
    return true;
  } catch (error) {
    onFailure();
    try { preparation.onPreparationFailed?.(error); } catch { }
    throw new SchedulerQueuedPreparationError(error);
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
