import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { isProviderShareAgentDeviceId } from '@/session/providerShareAgentDevice';
import type { RemoteMessage, RemoteSession } from '@/session/types';
import { condenseWatchConclusion } from '@/watch-voice/taskProjections';
import { extractMessageText } from '@/watch-voice/projections';

export type CarPlayRecent = {
  id: string;
  title: string;
  mode?: 'listenOnly';
  status: 'phoneOnly' | 'offlineShort' | 'running' | 'conversation' | 'task';
};

export type CarPlayTarget = {
  row: CarPlayRecent;
  deviceId: string;
  sessionId: string;
};

const sensitive = /(?:https?:\/\/|www\.|[\\/][\w.-]+[\\/]|-----BEGIN|api[_ -]?key|password|secret|token|bearer\s|验证码|密码|密钥|\b\d{6,}\b|[\w.+-]@[\w.-]+\.\w+)/i;

const isSideOutput = (message: RemoteMessage): boolean => message.agentMeta?.turnScope === 'background'
  || typeof message.agentMeta?.parentToolUseId === 'string' && isSubagentParentToolUseId(message.agentMeta.parentToolUseId);

export function carPlayConclusion(newestFirst: RemoteMessage[]): string {
  const last = newestFirst.find((message) =>
    message?.role === 'user' ||
    ((message?.role === 'error' || (message?.role === 'assistant' && !message.agentMeta?.voiceCall)) && !isSideOutput(message)),
  );
  if (last?.role !== 'assistant') return '';
  const text = extractMessageText(last);
  if (!text || sensitive.test(text.normalize('NFKC'))) return '';
  return condenseWatchConclusion(text);
}

export function canUseCarPlayRow(row: CarPlayRecent, read: boolean): boolean {
  if (row.status === 'phoneOnly' || row.status === 'offlineShort') return false;
  return read ? row.status !== 'running' : row.mode !== 'listenOnly';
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
    session.status === 'active' && !('hiddenAt' in session && session.hiddenAt != null) &&
    !session.archivedAt && !session.pendingLocalCreation && !session.creationPreviewOnly &&
    !session.taskMove && isTaskListSession(session) && !session.imChannel && !session.imAttached &&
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
    const row: CarPlayRecent = { id, title, status };
    if (session.source === 'bot' || session.source === 'shared' || session.remoteHostId ||
        (session.agentDeviceId && !isProviderShareAgentDeviceId(session.agentDeviceId))) {
      row.mode = 'listenOnly';
    }
    result.push({ deviceId, sessionId: session.id, row });
    if (result.length === 8) break;
  }
  return result;
}
