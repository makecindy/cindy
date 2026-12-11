import { useMatch } from 'react-router-dom';

import { canonicalBotSessionId, useBotProfiles } from './botStore';
import { useRemoteBots } from './useRemoteBots';

export function useViewedBotSessionId(): string | undefined {
  const sessionMatch = useMatch('/bots/:botId/session/:sessionId');
  const historyMatch = useMatch('/bots/:botId/history/:sessionId');
  const remoteMatch = useMatch('/bots/remote/:deviceId/:botId');
  const botMatch = useMatch('/bots/:botId');
  const bots = useBotProfiles();
  const remoteBots = useRemoteBots();
  const explicit = sessionMatch?.params.sessionId ?? historyMatch?.params.sessionId;
  if (explicit) return explicit;
  if (remoteMatch) {
    const { deviceId, botId } = remoteMatch.params;
    return remoteBots.find((bot) => bot.deviceId === deviceId && bot.id === botId)?.sessionId ?? undefined;
  }
  const botId = botMatch?.params.botId;
  if (!botId) return undefined;
  const bot = bots.find((candidate) => candidate.id === botId);
  return bot ? canonicalBotSessionId(bot) : undefined;
}
