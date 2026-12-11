import type { ChatActor } from '@/chat/chatServerClient';

export function selectCarPlayCompanion(actors: readonly ChatActor[], saved: string | null, cindyIds: readonly string[]): ChatActor | null {
  const companions = actors.filter(actor => actor.kind === 'bot' && actor.externalId);
  return companions.find(actor => actor.id === saved)
    ?? companions.find(actor => cindyIds.includes(actor.externalId)) ?? null;
}
