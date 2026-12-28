import { useCallback, useSyncExternalStore } from 'react';
import { createExpandedBlockStore } from '@cindy/maker-shared/expanded-block-memory';
import { createLogger } from '@/lib/logger';

const log = createLogger('UseExpandedBlockMemory');

const store = createExpandedBlockStore({
  onSubscriberError: (err) => log.warn('subscriber error:', err),
});

export interface UseExpandedBlockMemoryReturn {
  expanded: boolean;
  setExpanded: (next: boolean | ((prev: boolean) => boolean)) => void;
}

const skipSubscription = () => () => undefined;

export function useExpandedBlockMemory(blockId: string | undefined): UseExpandedBlockMemoryReturn {
  const read = () => blockId !== undefined && store.isExpanded(blockId);
  const expanded = useSyncExternalStore(
    blockId === undefined ? skipSubscription : store.subscribe,
    read,
    read,
  );

  const setExpanded = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (blockId === undefined) return;
      const current = store.isExpanded(blockId);
      const resolved = typeof next === 'function' ? next(current) : next;
      store.setExpanded(blockId, resolved);
    },
    [blockId],
  );

  return { expanded, setExpanded };
}

export const __test_internals = {
  reset(): void {
    store.reset();
  },
  setExpanded(blockId: string, expanded: boolean): void {
    store.setExpanded(blockId, expanded);
  },
  isExpanded(blockId: string): boolean {
    return store.isExpanded(blockId);
  },
};
