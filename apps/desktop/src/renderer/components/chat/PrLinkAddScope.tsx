import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

function createScope(sessionId?: string) {
  const pending = new Map<string, AbortController>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    sessionId,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    has: (key: string) => pending.has(key),
    begin(key: string) {
      if (pending.has(key)) return;
      const request = new AbortController();
      pending.set(key, request);
      notify();
      return {
        signal: request.signal,
        finish() {
          if (pending.get(key) !== request) return;
          pending.delete(key);
          notify();
        },
      };
    },
    cancel() {
      for (const request of pending.values()) request.abort();
      pending.clear();
      notify();
    },
  };
}

const ScopeContext = createContext<ReturnType<typeof createScope> | null>(null);

function useScope(sessionId?: string) {
  const parent = useContext(ScopeContext);
  const scope = useMemo(
    () => parent && parent.sessionId === sessionId ? parent : createScope(sessionId),
    [parent, sessionId],
  );
  useLayoutEffect(() => {
    if (scope === parent || !sessionId) return;
    const unsubscribe = subscribeDataOwnerGeneration(scope.cancel);
    return () => {
      unsubscribe();
      scope.cancel();
    };
  }, [parent, scope, sessionId]);
  return scope;
}

export function PrLinkAddScope({ sessionId, children }: { sessionId?: string; children: ReactNode }) {
  const scope = useScope(sessionId);
  return <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>;
}

const inactive = () => () => undefined;

export function usePrLinkAdd(sessionId?: string, key?: string) {
  const scope = useScope(sessionId);
  const busy = useSyncExternalStore(
    key ? scope.subscribe : inactive,
    () => !!key && scope.has(key),
    () => false,
  );
  return { busy, begin: scope.begin };
}
