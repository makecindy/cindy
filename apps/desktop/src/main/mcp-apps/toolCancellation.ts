import { AsyncLocalStorage } from 'node:async_hooks';

export interface AppToolCallIdentity {
  sessionId: string;
  sessionInstanceId: string;
  threadId: string;
}

interface ActiveCall {
  identity: AppToolCallIdentity;
  cancel: () => void;
}

const scope = new AsyncLocalStorage<{ calls: Set<ActiveCall>; identity: AppToolCallIdentity }>();

export class AppToolCancellation {
  private readonly calls = new Set<ActiveCall>();

  run<T>(identity: AppToolCallIdentity, run: () => T): T {
    return scope.run({ calls: this.calls, identity }, run);
  }

  prepare(identity: AppToolCallIdentity, isCurrent: () => boolean): () => void {
    const pending = [...this.calls].filter(call =>
      call.identity.sessionId === identity.sessionId &&
      call.identity.sessionInstanceId === identity.sessionInstanceId &&
      call.identity.threadId === identity.threadId);
    return () => {
      if (!isCurrent()) return;
      for (const call of pending) {
        if (!this.calls.delete(call)) continue;
        call.cancel();
      }
    };
  }
}

export async function withAppToolCancellation<T>(
  signal: AbortSignal,
  assertCurrent: () => void,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const active = scope.getStore();
  if (!active) return run(signal);
  const controller = new AbortController();
  const inCallContext = AsyncLocalStorage.snapshot();
  const call: ActiveCall = {
    identity: active.identity,
    cancel: () => inCallContext(() => {
      try { assertCurrent(); } catch { return; }
      controller.abort(new Error('Codex task stopped'));
    }),
  };
  active.calls.add(call);
  try { return await run(AbortSignal.any([signal, controller.signal])); }
  finally { active.calls.delete(call); }
}
