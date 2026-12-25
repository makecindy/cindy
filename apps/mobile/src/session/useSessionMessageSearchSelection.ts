import { useCallback, useLayoutEffect, useState } from 'react';
import type { MobileMessageSearchHit } from './messageSearch';

interface SearchSelection {
  index: number;
  query: string;
  scope: string;
  sourceKey: string;
  itemKey: string;
}

function resolveIndex(
  hits: readonly MobileMessageSearchHit[],
  query: string,
  scope: string,
  selection: SearchSelection | null,
): number {
  if (hits.length === 0) return -1;
  if (selection?.query !== query || selection.scope !== scope) return 0;
  if (hits[selection.index]?.sourceKey === selection.sourceKey) return selection.index;
  const bySourceKey = hits.findIndex(hit => hit.sourceKey === selection.sourceKey);
  if (bySourceKey >= 0) return bySourceKey;
  const byItemKey = hits.findIndex(hit => hit.itemKey === selection.itemKey);
  return byItemKey >= 0 ? byItemKey : 0;
}

export function useSessionMessageSearchSelection(hits: readonly MobileMessageSearchHit[], query: string, scope: string) {
  const [selection, setSelection] = useState<SearchSelection | null>(null);
  const activeSearchIndex = resolveIndex(hits, query, scope, selection);
  const activeSearchHit = hits[activeSearchIndex] ?? null;
  const sourceKey = activeSearchHit?.sourceKey;
  const itemKey = activeSearchHit?.itemKey;

  useLayoutEffect(() => {
    setSelection(previous => {
      if (sourceKey === undefined || itemKey === undefined) return null;
      if (previous?.sourceKey === sourceKey && previous.itemKey === itemKey
        && previous.index === activeSearchIndex
        && previous.query === query && previous.scope === scope) return previous;
      return { index: activeSearchIndex, query, scope, sourceKey, itemKey };
    });
  }, [activeSearchIndex, itemKey, query, scope, sourceKey]);

  const setActiveSearchIndex = useCallback((updateIndex: (index: number) => number) => {
    setSelection(previous => {
      const index = updateIndex(resolveIndex(hits, query, scope, previous));
      const hit = hits[index];
      return hit === undefined ? null : { index, query, scope, sourceKey: hit.sourceKey, itemKey: hit.itemKey };
    });
  }, [hits, query, scope]);

  return { activeSearchHit, activeSearchIndex, setActiveSearchIndex };
}
