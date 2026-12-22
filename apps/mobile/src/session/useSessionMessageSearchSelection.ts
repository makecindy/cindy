import { useCallback, useLayoutEffect, useState } from 'react';
import type { MobileMessageSearchHit } from './messageSearch';

interface SearchSelection {
  index: number;
  query: string;
  scope: string;
  sourceKey: string;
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
  return Math.max(0, hits.findIndex(hit => hit.sourceKey === selection.sourceKey));
}

export function useSessionMessageSearchSelection(hits: readonly MobileMessageSearchHit[], query: string, scope: string) {
  const [selection, setSelection] = useState<SearchSelection | null>(null);
  const activeSearchIndex = resolveIndex(hits, query, scope, selection);
  const activeSearchHit = hits[activeSearchIndex] ?? null;
  const sourceKey = activeSearchHit?.sourceKey;

  useLayoutEffect(() => {
    setSelection(previous => {
      if (sourceKey === undefined) return null;
      if (previous?.sourceKey === sourceKey && previous.index === activeSearchIndex
        && previous.query === query && previous.scope === scope) return previous;
      return { index: activeSearchIndex, query, scope, sourceKey };
    });
  }, [activeSearchIndex, query, scope, sourceKey]);

  const setActiveSearchIndex = useCallback((updateIndex: (index: number) => number) => {
    setSelection(previous => {
      const index = updateIndex(resolveIndex(hits, query, scope, previous));
      const sourceKey = hits[index]?.sourceKey;
      return sourceKey === undefined ? null : { index, query, scope, sourceKey };
    });
  }, [hits, query, scope]);

  return { activeSearchHit, activeSearchIndex, setActiveSearchIndex };
}
