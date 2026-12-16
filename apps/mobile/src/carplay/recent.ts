import type { RemoteMessage, RemoteSession } from '@/session/types';
import { condenseWatchConclusion } from '@/watch-voice/taskProjections';
import { projectWatchSessionMessages } from '@/watch-voice/projections';

export type CarPlayRecent = {
  id: string;
  title: string;
  status: 'phoneOnly' | 'offlineShort' | 'running' | 'conversation' | 'task';
};

export type CarPlayTarget = {
  row: CarPlayRecent;
  deviceId: string;
  sessionId: string;
};

const sensitive = /(?:https?:\/\/|www\.|[\\/][\w.-]+[\\/]|-----BEGIN|api[_ -]?key|password|secret|token|bearer\s|验证码|密码|密钥|\b\d{6,}\b|[\w.+-]+@[\w.-]+\.\w+)/i;

export function carPlayConclusion(newestFirst: RemoteMessage[]): string {
  const last = newestFirst.find((message) =>
    message?.role === 'assistant' || message?.role === 'user' || message?.role === 'error',
  );
  if (last?.role !== 'assistant') return '';
  const text = projectWatchSessionMessages([last])[0]?.text;
  if (!text || sensitive.test(text.normalize('NFKC'))) return '';
  return condenseWatchConclusion(text);
}

export function carPlayTargets(
  sessions: readonly RemoteSession[],
  getID: (deviceId: string, sessionId: string) => string,
  blocked: (deviceId: string, sessionId: string) => boolean,
  running: (deviceId: string, sessionId: string) => boolean,
  offline: (deviceId: string) => boolean,
): CarPlayTarget[] {
  const result: CarPlayTarget[] = [];
  const seen = new Set<string>();
  const sorted = sessions.filter((session) =>
    session?.id && (session.canonicalDeviceId || session.deviceLinkDeviceId) &&
    session.status !== 'archived' && session.status !== 'deleted' &&
    !session.archivedAt && !session.pendingLocalCreation && !session.creationPreviewOnly &&
    !session.taskMove && session.orcaRole !== 'worker' && !session.imChannel && !session.imAttached &&
    !session.imInboxBound && session.source !== 'plugin-page',
  ).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  for (const session of sorted) {
    const deviceId = session.canonicalDeviceId || session.deviceLinkDeviceId;
    if (!deviceId) continue;
    const title = condenseWatchConclusion(session.title || '', 26);
    if (!title || sensitive.test(session.title.normalize('NFKC'))) continue;
    const id = getID(deviceId, session.id);
    if (seen.has(id)) continue;
    const status = blocked(deviceId, session.id) ? 'phoneOnly'
      : offline(deviceId) ? 'offlineShort'
        : running(deviceId, session.id) ? 'running'
          : session.workspaceKind === 'dialogue' ? 'conversation' : 'task';
    seen.add(id);
    result.push({ deviceId, sessionId: session.id, row: { id, title, status } });
    if (result.length === 8) break;
  }
  return result;
}
