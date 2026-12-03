import type { ChatActor } from '@/chat/chatServerClient';

/** A saved choice wins; the default is preset identity, never the phone's last task or a display name. */
export function selectCarPlayCompanion(actors: readonly ChatActor[], saved: string | null, cindyIds: readonly string[]): ChatActor | null {
  const companions = actors.filter(actor => actor.kind === 'bot' && actor.externalId);
  return companions.find(actor => actor.id === saved)
    ?? companions.find(actor => cindyIds.includes(actor.externalId)) ?? null;
}
