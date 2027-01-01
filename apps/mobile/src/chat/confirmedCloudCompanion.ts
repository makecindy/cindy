import { useSyncExternalStore } from 'react';
import type { ChatActor } from './chatServerClient';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';

const NO_ACTORS: readonly ChatActor[] = [];
type CloudHomeReply = { owner: ReturnType<typeof getMobileAuthOwner>; connectionEpoch: number; actors: readonly ChatActor[] };
let latestReply: CloudHomeReply | null = null;
const replyListeners = new Set<() => void>();

export function publishCloudHomeReply(reply: CloudHomeReply | null): void {
  if (latestReply === reply) return;
  latestReply = reply;
  replyListeners.forEach(listener => listener());
}

function subscribeCloudHomeReply(listener: () => void): () => void {
  replyListeners.add(listener);
  return () => { replyListeners.delete(listener); };
}

function readCloudHomeReply(): CloudHomeReply | null {
  return latestReply;
}

function confirmedActorsFor(reply: CloudHomeReply | null, connectionEpoch: number): readonly ChatActor[] {
  return reply?.connectionEpoch === connectionEpoch && isMobileAuthOwnerCurrent(reply.owner) ? reply.actors : NO_ACTORS;
}

export function getConfirmedCloudCompanionActors(connectionEpoch: number): readonly ChatActor[] {
  return confirmedActorsFor(latestReply, connectionEpoch);
}

export function useConfirmedCloudCompanionActors(connectionEpoch: number): readonly ChatActor[] {
  return confirmedActorsFor(useSyncExternalStore(subscribeCloudHomeReply, readCloudHomeReply), connectionEpoch);
}
