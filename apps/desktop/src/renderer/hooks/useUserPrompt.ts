import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getUserPromptSnapshot, setUserPrompt, subscribeUserPromptSnapshot } from '@/lib/userPromptStore';

export function useUserPrompt() {
  const snapshot = useSyncExternalStore(subscribeUserPromptSnapshot, getUserPromptSnapshot, getUserPromptSnapshot);
  const owner = getDataOwnerGeneration();
  return { value: snapshot.value, revision: snapshot.revision, ready: snapshot.status === 'ready',
    unavailable: snapshot.status === 'unavailable', legacyConflict: snapshot.legacyConflict, ownerKey: `${owner.dataOwnerId}:${owner.generation}`, setValue: setUserPrompt };
}
