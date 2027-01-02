import { useMemo } from 'react';
import { useStableValue } from '@/utils/useStableValue';
import { sameArrayIdentity } from '@/utils/valueEquality';
import type { MobileMessageRenderItem } from './messageRenderModel';

const EMPTY_SOURCE: readonly MobileMessageRenderItem[] = [];

export function useMessageGallerySource(
  items: readonly MobileMessageRenderItem[],
  itemKeys: readonly string[],
  sourceKey: string | null,
) {
  const positions = useMemo(() => {
    if (!sourceKey) return null;
    const matches: number[] = [];
    for (let index = itemKeys.indexOf(sourceKey); index >= 0; index = itemKeys.indexOf(sourceKey, index + 1)) {
      matches.push(index);
    }
    return matches;
  }, [itemKeys, sourceKey]);
  const source = useMemo(() => {
    if (!sourceKey || !positions) return EMPTY_SOURCE;
    if (positions.length && itemKeys.length === items.length) {
      const rows = positions.map(index => items[index]!);
      if (rows.every(row => row?.key === sourceKey)) return rows;
    }
    return items.filter(item => item.key === sourceKey);
  }, [items, itemKeys.length, positions, sourceKey]);
  return useStableValue(source, sameArrayIdentity);
}
