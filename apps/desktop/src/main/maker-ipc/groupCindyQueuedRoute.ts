import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

import type { FallbackRouteProfile } from './sessionRuntimeControl.js';

export type GroupCindyFallback = (current: FallbackRouteProfile, excluded: readonly string[]) => Promise<FallbackRouteProfile | null>;
type Prepare = (assertCurrent: () => void) => Promise<void | (() => Promise<void>)>;
const dispatch = new AsyncLocalStorage<{ sessionId: string; clientId: string; prepare: Prepare; fallback?: GroupCindyFallback }>();
const fallbackRoute = Symbol('group-cindy-fallback');
const preparedRoute = Symbol('group-cindy-prepare-route');
type LocalInput = AgentInputQueuedMessage & { [preparedRoute]?: Prepare; [fallbackRoute]?: GroupCindyFallback };

/** Only the local group execution owner can bind this callback. Copies of message metadata cannot. */
export function withGroupCindyQueuedRoute<T>(sessionId: string, clientId: string, prepare: Prepare | undefined, enqueue: () => T, fallback?: GroupCindyFallback) {
  return prepare ? dispatch.run({ sessionId, clientId, prepare, fallback }, enqueue) : enqueue();
}

export function bindGroupCindyQueuedRoute(sessionId: string, item: LocalInput) {
  const current = dispatch.getStore();
  if (current?.sessionId === sessionId && (current.clientId === item.clientId || current.clientId === item.retrySourceClientId)) {
    item[preparedRoute] = current.prepare;
    item[fallbackRoute] = current.fallback;
  }
}

export function readGroupCindyQueuedRoute(item: LocalInput) {
  return item[preparedRoute];
}

export function readGroupCindyFallback(item: LocalInput) {
  return item[fallbackRoute];
}
