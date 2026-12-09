export interface ExpandedBlockStoreOptions {
  maxEntries?: number;
  onSubscriberError?: (error: unknown) => void;
}

export interface ExpandedBlockStore {
  isExpanded(blockId: string): boolean;
  setExpanded(blockId: string, expanded: boolean): void;
  subscribe(listener: () => void): () => void;
  reset(): void;
}

export function createExpandedBlockStore(
  options: ExpandedBlockStoreOptions = {},
): ExpandedBlockStore {
  const maxEntries = options.maxEntries ?? 500;
  const expanded = new Set<string>();
  const subscribers = new Set<() => void>();

  const notify = (): void => {
    for (const listener of subscribers) {
      try {
        listener();
      } catch (error) {
        options.onSubscriberError?.(error);
      }
    }
  };

  return {
    isExpanded(blockId) {
      return expanded.has(blockId);
    },
    setExpanded(blockId, next) {
      const prev = expanded.has(blockId);
      if (next === prev) return;
      if (next) {
        expanded.add(blockId);
        if (expanded.size > maxEntries) {
          const oldest = expanded.values().next().value;
          if (oldest !== undefined) expanded.delete(oldest);
        }
      } else {
        expanded.delete(blockId);
      }
      notify();
    },
    subscribe(listener) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    reset() {
      expanded.clear();
      subscribers.clear();
    },
  };
}
