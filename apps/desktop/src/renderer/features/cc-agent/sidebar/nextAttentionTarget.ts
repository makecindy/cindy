import type { Session } from '@/lib/ccAgent.types';
import { sessionRowKey } from './sessionRowKey';

export function nextAttentionTarget(
  sessions: ReadonlyMap<string, Session>, visibleIds: readonly string[], activeId: string | null | undefined,
  urgent: ReadonlySet<string>, notifications: ReadonlySet<string>, remoteWaiting: ReadonlySet<string>,
) {
  const hasAttention = (session: Session) => urgent.has(session.id) ||
    notifications.has(session.id) || remoteWaiting.has(sessionRowKey(session));
  let candidates = visibleIds.filter(id => {
    const session = sessions.get(id);
    return session && hasAttention(session);
  });
  if (!candidates.length) {
    candidates = [...sessions.values()].filter(session => session.status !== 'archived' && hasAttention(session))
      .map(session => session.id);
  }
  if (!candidates.length) return undefined;
  const current = activeId ? candidates.indexOf(activeId) : -1;
  return candidates[(current + 1) % candidates.length];
}
