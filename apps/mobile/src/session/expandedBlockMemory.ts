import { useCallback, useState, useSyncExternalStore } from 'react';
import { createExpandedBlockStore } from '@cindy/maker-shared/expanded-block-memory';

const store = createExpandedBlockStore({
  onSubscriberError: (error) => console.warn('[expanded-block-memory] subscriber error:', error),
});

export function useFoldableExpandedState(
  blockId: string | null | undefined,
  defaultExpanded: boolean,
): [boolean, () => void] {
  const [localExpanded, setLocalExpanded] = useState(defaultExpanded);
  const subscribe = useCallback(
    (listener: () => void) => (blockId ? store.subscribe(listener) : () => {}),
    [blockId],
  );
  const rememberedExpanded = useSyncExternalStore(
    subscribe,
    () => (blockId ? store.isExpanded(blockId) : false),
  );
  const expanded = blockId ? rememberedExpanded : localExpanded;
  const toggleExpanded = useCallback(() => {
    if (blockId) {
      store.setExpanded(blockId, !store.isExpanded(blockId));
    } else {
      setLocalExpanded((value) => !value);
    }
  }, [blockId]);
  return [expanded, toggleExpanded];
}

export const subscribeFoldableBlocks = store.subscribe;

export function setFoldableBlocksExpanded(blockIds: readonly string[], expanded: boolean): void {
  for (const blockId of blockIds) store.setExpanded(blockId, expanded);
}

export function isFoldableBlockExpanded(blockId: string): boolean {
  return store.isExpanded(blockId);
}

export function useFoldableExpandedBlocksSnapshot(
  blockIds: readonly string[],
): string {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(listener),
    [],
  );
  const getSnapshot = useCallback(
    () => blockIds.map((blockId) => (store.isExpanded(blockId) ? '1' : '0')).join(''),
    [blockIds],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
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
