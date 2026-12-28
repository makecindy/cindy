import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ComponentProps } from 'react';
import { useCompanionThreads, type CompanionThreads } from './CompanionThreads';
import { MessageRenderer } from './MessageRenderer';
import { useMessageHistoryActive } from './messageHistoryActivity';

interface CompanionThreadsStore {
  getSnapshot(): CompanionThreads | undefined;
  publish(next: CompanionThreads | undefined): void;
  subscribe(listener: () => void): () => void;
}

function createCompanionThreadsStore(): CompanionThreadsStore {
  let current: CompanionThreads | undefined;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    publish: (next) => {
      if (Object.is(current, next)) return;
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function CompanionThreadsObserver({
  active,
  options,
  store,
}: {
  active: boolean;
  options: Parameters<typeof useCompanionThreads>[0];
  store: CompanionThreadsStore;
}) {
  const companionThreads = useCompanionThreads({ ...options, active });
  useLayoutEffect(() => {
    store.publish(companionThreads);
  }, [companionThreads, store]);
  useLayoutEffect(() => () => {
    store.publish(undefined);
  }, [store]);
  return null;
}

export function SessionMessageHistory({ companionThreadOptions, onCompanionTopics, ...props }: Omit<ComponentProps<typeof MessageRenderer>, 'companionThreads'> & {
  companionThreadOptions: Parameters<typeof useCompanionThreads>[0];
  onCompanionTopics?: (topics: CompanionThreads['threads'] | undefined) => void;
}) {
  const active = useMessageHistoryActive();
  const storeRef = useRef<CompanionThreadsStore | null>(null);
  if (!storeRef.current) storeRef.current = createCompanionThreadsStore();
  const store = storeRef.current;
  const companionThreads = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const topics = companionThreadOptions.enabled ? companionThreads?.threads : undefined;
  useEffect(() => { if (active) onCompanionTopics?.(topics); }, [active, topics, onCompanionTopics]);
  return (
    <>
      {companionThreadOptions.enabled ? (
        <CompanionThreadsObserver active={active} options={companionThreadOptions} store={store} />
      ) : null}
      <MessageRenderer {...props} companionThreads={companionThreadOptions.enabled ? companionThreads : undefined} />
    </>
  );
}
