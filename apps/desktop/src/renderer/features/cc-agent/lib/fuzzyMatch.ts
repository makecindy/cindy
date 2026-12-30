import { fuzzyMatch } from '../../../../shared/fuzzyMatch';

export { fuzzyMatch, type FuzzyMatchResult } from '../../../../shared/fuzzyMatch';

export interface FuzzyRanked<T> {
  item: T;
  score: number;
  indices: number[];
}

export function fuzzyFilterAndRank<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
): FuzzyRanked<T>[] {
  if (!query) {
    return items.map((item) => ({ item, score: 0, indices: [] }));
  }
  const out: FuzzyRanked<T>[] = [];
  for (const item of items) {
    const r = fuzzyMatch(getText(item), query);
    if (r) out.push({ item, score: r.score, indices: r.indices });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}
