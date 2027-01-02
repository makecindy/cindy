import { REMOTE_RESOURCE_GET_CHANNEL, type RemoteResourceGetRequest } from '@cindy/device-link';
import { parseRemoteBots, type RemoteBot } from './remoteBotRoster';

export async function resolveRemoteCompanion(
  deviceId: string,
  bot: Pick<RemoteBot, 'id' | 'deviceName'>,
) {
  const request: RemoteResourceGetRequest = {
    client: { protocolVersion: 1, primitives: ['status', 'session-link'] },
    ref: { collectionId: 'teammates', kind: 'bot', id: bot.id },
  };
  const resource = await window.electronAPI.deviceLink.invoke(
    deviceId,
    REMOTE_RESOURCE_GET_CHANNEL,
    [request],
  );
  if (!resource) return null;
  const [resolved] = parseRemoteBots(
    { collectionId: 'teammates', items: [resource] },
    deviceId,
    bot.deviceName,
  );
  return resolved?.id === bot.id && resolved.sessionId ? resolved : null;
}
