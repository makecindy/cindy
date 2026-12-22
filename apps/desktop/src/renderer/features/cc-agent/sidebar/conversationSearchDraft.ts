import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { consumeConversationSearchRequest } from '@/state/conversationSearchRequest';

export type ProjectSelection = 'all' | 'pinned' | string[];

type ProjectScope = ProjectSelection
  | {
      kind: 'project';
      key: string;
      name: string | null;
      sessionIds: string[];
      workingDir: string | null;
      deviceId: string | null;
    }
  | { kind: 'session-group'; name: string; sessionIds: string[]; machineSelectionKey: string };

let query = '';
let matchAll = false;
let projectScope: ProjectScope = 'all';
let catalogBackedLockKey: string | null = null;
const listeners = new Set<() => void>();

let draftOwner = getDataOwnerGeneration().dataOwnerId;
subscribeDataOwnerGeneration(() => {
  const nextOwner = getDataOwnerGeneration().dataOwnerId;
  if (nextOwner === draftOwner) return;
  draftOwner = nextOwner;
  query = '';
  matchAll = false;
  projectScope = 'all';
  catalogBackedLockKey = null;
  consumeConversationSearchRequest();
  for (const listener of listeners) listener();
});

export const getSearchDraft = () => query;
export const getSearchProjectScope = () => projectScope;
export const getCatalogBackedLockKey = () => catalogBackedLockKey;
export function setCatalogBackedLockKey(next: string | null): void {
  catalogBackedLockKey = next;
}
export function setSearchProjectScope(next: ProjectScope): void {
  if (projectScope === next) return;
  projectScope = next;
  for (const listener of listeners) listener();
}
export const getSearchMatchAll = () => matchAll;
export function setSearchMatchAll(next: boolean): void {
  if (matchAll === next) return;
  matchAll = next;
  for (const listener of listeners) listener();
}
export function setSearchDraft(next: string): void {
  if (query === next) return;
  query = next;
  for (const listener of listeners) listener();
}
export function subscribeSearchDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
