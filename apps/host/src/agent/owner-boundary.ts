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

export async function runOwnerBoundary<T = undefined>(boundary: OwnerBoundaryStop, steps: {
  beforeDispose?(): Promise<unknown> | unknown;
  dispose(): Promise<void>;
  afterDispose?(): Promise<T>;
}): Promise<{ result: T | undefined; errors: unknown[] }> {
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
}
