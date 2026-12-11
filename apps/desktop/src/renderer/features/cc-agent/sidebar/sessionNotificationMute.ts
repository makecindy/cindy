import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import * as sessionService from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';

const log = createLogger('session-notification-mute');

const latestWriteSeq = new Map<string, number>();
let writeSeq = 0;

export async function setSessionNotificationsMuted(session: Session, muted: boolean): Promise<void> {
  const previous = session.notificationsMuted === true;
  const seq = ++writeSeq;
  latestWriteSeq.set(session.id, seq);
  sessionsStore.patchLocal(session.id, { notificationsMuted: muted });
  try {
    await sessionService.patchMeta(session.id, { notificationsMuted: muted });
  } catch (error) {
    if (
      latestWriteSeq.get(session.id) === seq &&
      sessionsStore.findById(session.id)?.notificationsMuted === muted
    ) {
      sessionsStore.patchLocal(session.id, { notificationsMuted: previous });
    }
    log.error('[session notification mute]', error);
    throw error;
  }
}
