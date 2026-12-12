import type { RemoteSession } from '@/session/types';

export type SessionRetentionKind = 'regular' | 'schedule';

export function classifySessionRetention(
  session: Pick<RemoteSession, 'source'> | null | undefined,
  openedInDetail = false,
): SessionRetentionKind {
  return session?.source === 'scheduler' && !openedInDetail ? 'schedule' : 'regular';
}
