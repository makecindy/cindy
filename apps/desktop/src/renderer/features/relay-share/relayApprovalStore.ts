import { useSyncExternalStore } from 'react';

export interface RelayApprovalSelection {
  requestId: string;
  trigger: HTMLElement | null;
}

let selection: RelayApprovalSelection | null = null;
const listeners = new Set<() => void>();

function publish(next: RelayApprovalSelection | null): void {
  selection = next;
  for (const listener of listeners) listener();
}

export function presentRelayApproval(requestId: string, trigger: HTMLElement | null): void {
  publish({ requestId, trigger });
}

export function closeRelayApproval(requestId: string): void {
  if (selection?.requestId === requestId) publish(null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const read = () => selection;

export function useRelayApprovalSelection(): RelayApprovalSelection | null {
  return useSyncExternalStore(subscribe, read, read);
}
