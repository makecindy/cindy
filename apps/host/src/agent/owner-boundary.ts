import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { beginSessionTurnEndedSuppression } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';

export interface OwnerBoundaryStop {
  begin(): () => void;
  onStop(listener: () => void): () => void;
}

export function createOwnerBoundaryStop(ports: { beginStop(): void }): OwnerBoundaryStop {
  const listeners = new Set<() => void>();
  return {
    begin() {
      ports.beginStop();
      const release = beginSessionTurnEndedSuppression();
      for (const listener of [...listeners]) {
        try { listener(); } catch { }
      }
      return release;
    },
    onStop(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const recoveryRequired = new WeakSet<OwnerBoundaryStop>();

export function setOwnerRecoveryRequired(boundary: OwnerBoundaryStop, pending: boolean) {
  if (pending) recoveryRequired.add(boundary);
  else recoveryRequired.delete(boundary);
}

const activeOwnerBoundaries = new WeakMap<OwnerBoundaryStop, number>();
const localTransitions = new WeakMap<OwnerBoundaryStop, Promise<void>>();

export async function serializeLocalTransition<T>(boundary: OwnerBoundaryStop, work: () => Promise<T>): Promise<T> {
  if (activeOwnerBoundaries.has(boundary))
    throw createIpcError('PRECONDITION_FAILED', 'An account transition is in progress');
  const last = localTransitions.get(boundary);
  let finish!: () => void;
  const slot = new Promise<void>(resolve => { finish = resolve; });
  localTransitions.set(boundary, slot);
  try {
    if (last) await last;
    return await work();
  } finally {
    if (localTransitions.get(boundary) === slot) localTransitions.delete(boundary);
    finish();
  }
}

export async function runOwnerBoundary<T = undefined>(boundary: OwnerBoundaryStop, steps: {
  shouldRun?(): boolean;
  beforeDispose?(): Promise<unknown> | unknown;
  dispose(): Promise<void>;
  afterDispose?(): Promise<T>;
}): Promise<{ result: T | undefined; errors: unknown[] }> {
  activeOwnerBoundaries.set(boundary, (activeOwnerBoundaries.get(boundary) ?? 0) + 1);
  try {
    const local = localTransitions.get(boundary);
    if (local) await local;
    if (steps.shouldRun && !steps.shouldRun()) return { result: undefined, errors: [] };
    if (steps.afterDispose && recoveryRequired.has(boundary))
      throw createIpcError('PRECONDITION_FAILED', 'Owner recovery is required');
    const release = boundary.begin();
    const errors: unknown[] = [];
    try {
      try { await steps.beforeDispose?.(); } catch (error) { errors.push(error); }
      try { await steps.dispose(); } catch (error) { errors.push(error); }
      let result: T | undefined;
      if (steps.afterDispose) {
        try { result = await steps.afterDispose(); } catch (error) { errors.push(error); }
      }
      return { result, errors };
    } finally {
      release();
    }
  } finally {
    const remaining = activeOwnerBoundaries.get(boundary)! - 1;
    if (remaining) activeOwnerBoundaries.set(boundary, remaining);
    else activeOwnerBoundaries.delete(boundary);
  }
}
