import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

let restored = { owner: getDataOwnerGeneration(), ids: new Set<string>() };
const listeners = new Set<() => void>();
let started = false;

function refresh(): void {
  const owner = getDataOwnerGeneration();
  void window.electronAPI?.agentIsland?.listRestoredAwaitingQuestions?.().then((ids) => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    restored = { owner, ids: new Set(ids) };
    for (const listener of listeners) listener();
  }, () => undefined);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!started) {
    started = true;
    window.electronAPI?.agentIsland?.onRestoredAwaitingQuestionsChanged?.(refresh);
    subscribeDataOwnerGeneration(refresh);
    refresh();
  }
  return () => listeners.delete(listener);
}

export const isRestoredAwaitingQuestion = (sessionId: string): boolean =>
  restored.owner === getDataOwnerGeneration() && restored.ids.has(sessionId);

export const useRestoredAwaitingQuestions = (): unknown => useSyncExternalStore(subscribe, () => restored);
