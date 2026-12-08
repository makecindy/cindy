import { useSyncExternalStore } from 'react';
import type { MarketSkill } from './useMarketList';

let selected: MarketSkill | null = null;
const listeners = new Set<() => void>();

export function setMarketSelected(skill: MarketSkill | null): void {
  if (selected === skill) return;
  selected = skill;
  for (const l of listeners) l();
}

export function getMarketSelected(): MarketSkill | null {
  return selected;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getSnapshot(): MarketSkill | null {
  return selected;
}

export function useMarketSelection(): {
  selectedSkill: MarketSkill | null;
  setSelected: (s: MarketSkill | null) => void;
} {
  const selectedSkill = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { selectedSkill, setSelected: setMarketSelected };
}
