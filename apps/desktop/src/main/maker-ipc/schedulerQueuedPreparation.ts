import { appendNoteToWireUserMessage, type HandoffWireMessage } from './agentHandoff.js';

type ResolveScheduledDispatchNote = () => string | undefined | Promise<string | undefined>;

export interface SchedulerQueuedPreparation {
  onPreparing: () => Promise<ResolveScheduledDispatchNote | void>;
  onPreparationFailed?: (error: unknown) => void;
  preparing?: Promise<ResolveScheduledDispatchNote | void>;
}

export class SchedulerQueuedPreparationError extends Error {
  constructor(cause: unknown) {
    super('Scheduled prompt preparation failed', { cause });
    this.name = 'SchedulerQueuedPreparationError';
  }
}

export function runSchedulerQueuedPreparation(
  clientId: string | undefined,
  preparations: Map<string, SchedulerQueuedPreparation>,
  onFailure: () => void,
  message: HandoffWireMessage,
): Promise<HandoffWireMessage>;
export function runSchedulerQueuedPreparation(
  clientId: string | undefined,
  preparations: Map<string, SchedulerQueuedPreparation>,
  onFailure: () => void,
  message: unknown,
): Promise<unknown>;
export async function runSchedulerQueuedPreparation(
  clientId: string | undefined,
  preparations: Map<string, SchedulerQueuedPreparation>,
  onFailure: () => void,
  message: unknown,
): Promise<unknown> {
  if (!clientId) return message;
  const preparation = preparations.get(clientId);
  if (!preparation) return message;
  try {
    const guidance = await (preparation.preparing ??= Promise.resolve().then(preparation.onPreparing));
    const note = await guidance?.();
    if (!note) return message;
    if (typeof message === 'string') return appendNoteToWireUserMessage(message, note);
    if (message && typeof message === 'object' && 'type' in message && message.type === 'user'
        && 'content' in message && (typeof message.content === 'string' || Array.isArray(message.content))) {
      return appendNoteToWireUserMessage(message as HandoffWireMessage, note);
    }
    return message;
  } catch (error) {
    if (preparations.get(clientId) === preparation) {
      preparations.delete(clientId);
      onFailure();
      try { preparation.onPreparationFailed?.(error); } catch { }
    }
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
