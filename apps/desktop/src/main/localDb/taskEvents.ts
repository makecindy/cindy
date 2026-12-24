import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { Message } from '../../renderer/lib/ccAgent.types.js';
import { createLogger } from '../logger.js';

export type TaskChangeEvent =
  | { kind: 'message'; sessionId: string; message: Message; sharedGuest?: true }
  | { kind: 'state'; sessionId: string; state: Record<string, unknown>; sessionInstanceId?: string; sharedGuest?: true };

type Listener = (event: TaskChangeEvent, owner: DataOwnerPushStamp) => void;
const listeners: Partial<Record<TaskChangeEvent['kind'], Listener>> = {};
const log = createLogger('task-events');

export function setTaskChangeListener(next: Listener | undefined,
  kinds: readonly TaskChangeEvent['kind'][] = ['message', 'state']): void {
  listeners.message = kinds.includes('message') ? next : undefined;
  listeners.state = kinds.includes('state') ? next : undefined;
}

export function hasTaskChangeListener(kind: TaskChangeEvent['kind']): boolean { return !!listeners[kind]; }

export function publishTaskChange(event: TaskChangeEvent, owner: DataOwnerPushStamp | null | undefined): void {
  const listener = listeners[event.kind];
  if (!listener || !owner) return;
  try { listener(event, owner); }
  catch { log.warn('task change listener failed'); }
}
