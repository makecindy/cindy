import type { Session } from '@/lib/ccAgent.types';
import { fuzzyFilterAndRank } from './fuzzyMatch';

export interface SessionSearchView {
  filtered: readonly Session[];
  matchMap: ReadonlyMap<string, readonly number[]>;
  isFiltering: boolean;
}

const EMPTY_MATCH_MAP: ReadonlyMap<string, readonly number[]> = new Map();

export function computeSessionSearchView(
  sessions: readonly Session[],
  query: string,
): SessionSearchView {
  const trimmed = query.trim();
  const isFiltering = trimmed.length > 0;

  if (!isFiltering) {
    return { filtered: sessions, matchMap: EMPTY_MATCH_MAP, isFiltering: false };
  }

  const ranked = fuzzyFilterAndRank(sessions, trimmed, (s) => s.title);
  const matchMap = new Map<string, readonly number[]>();
  for (let i = 0; i < ranked.length; i += 1) {
    matchMap.set(ranked[i].item.id, ranked[i].indices);
  }
  const filtered: readonly Session[] = ranked.map((r) => r.item);
  return { filtered, matchMap, isFiltering: true };
}
