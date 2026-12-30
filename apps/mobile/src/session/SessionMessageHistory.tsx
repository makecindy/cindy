import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react';
import { Platform } from 'react-native';
import { useCompanionThreads, type CompanionThreads } from './CompanionThreads';
import { MessageRenderer } from './MessageRenderer';
import { useMessageHistoryActive, useMessageHistoryVisible } from './messageHistoryActivity';

const IOS_LEAVING_TRANSITION_MS = 600;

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

type RendererProps = ComponentProps<typeof MessageRenderer>;
type FoldedAway = { leave: () => RendererProps['items']; from: RendererProps['items']; items: RendererProps['items'] };

function useItemsFoldedAway(items: RendererProps['items'], silentTurns: RendererProps['silentTurns']): Pick<RendererProps, 'items' | 'foldedAway'> {
  const visible = useMessageHistoryVisible();
  const leave = silentTurns?.leave;
  const [away, setAway] = useState<FoldedAway | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const foldedRef = useRef(false);
  useEffect(() => {
    if (visible || !leave) return;
    const fold = () => {
      foldedRef.current = true;
      setAway({ leave, from: itemsRef.current, items: leave() });
    };
    const timer = Platform.OS === 'ios' ? setTimeout(fold, IOS_LEAVING_TRANSITION_MS) : undefined;
    if (timer === undefined) fold();
    return () => {
      clearTimeout(timer);
      foldedRef.current = false;
    };
  }, [visible, leave]);
  const current = away && away.leave === leave && away.from === items ? away : null;
  if (away !== current) setAway(current);
  return { items: current ? current.items : items, foldedAway: foldedRef.current && !visible };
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
  const folded = useItemsFoldedAway(props.items, props.silentTurns);
  const topics = companionThreadOptions.enabled ? companionThreads?.threads : undefined;
  useLayoutEffect(() => { if (active) onCompanionTopics?.(topics); }, [active, topics, onCompanionTopics]);
  return (
    <>
      {companionThreadOptions.enabled ? (
        <CompanionThreadsObserver active={active} options={companionThreadOptions} store={store} />
      ) : null}
      <MessageRenderer {...props} {...folded} companionThreads={companionThreadOptions.enabled ? companionThreads : undefined} />
    </>
  );
}
