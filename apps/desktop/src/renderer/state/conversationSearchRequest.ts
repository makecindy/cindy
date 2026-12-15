import { useSyncExternalStore } from 'react';

export interface ConversationSearchProjectRequest {
  kind?: 'project';
  projectKey: string;
  projectName: string;
  sessionIds: string[];
  workingDir?: string | null;
  deviceLinkDeviceId?: string | null;
  requestId: number;
}

export interface ConversationSearchSessionGroupRequest {
  kind: 'session-group';
  groupName: string;
  sessionIds: string[];
  requestId: number;
}

export type ConversationSearchScopeRequest =
  ConversationSearchProjectRequest | ConversationSearchSessionGroupRequest;

let current: ConversationSearchScopeRequest | null = null;
let nextRequestId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function requestConversationSearch(
  req:
    | Omit<ConversationSearchProjectRequest, 'requestId'>
    | Omit<ConversationSearchSessionGroupRequest, 'requestId'>,
): void {
  current = { ...req, requestId: nextRequestId++ };
  emit();
}

export function getConversationSearchRequest(): ConversationSearchScopeRequest | null {
  return current;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useConversationSearchRequest(): ConversationSearchScopeRequest | null {
  return useSyncExternalStore(
    subscribe,
    getConversationSearchRequest,
    getConversationSearchRequest,
  );
}

export function consumeConversationSearchRequest(): void {
  if (current === null) return;
  current = null;
  emit();
}
