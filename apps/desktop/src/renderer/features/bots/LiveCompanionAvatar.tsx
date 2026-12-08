import { useMemo } from 'react';
import { resolveTeammateStatus } from '@cindy/maker-shared/teammate-status';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { useBotProfiles, useBotUnreadCounts, type BotProfile } from './botStore';
import { withoutBotHiddenLanes } from './botGroupLane';
import { useCompanionCloud } from './companionCloudStore';
import { cloudRemoteBots } from './companionCloudPresentation';
import { useRemoteBots } from './useRemoteBots';
import { isRemoteBotUnread } from './remoteBotRoster';
import { resolveCompanionCatState, type CompanionCatState } from './companionCatState';
import {
  isCompanionTypingActive,
  isCompanionVoiceActive,
  useCompanionTypingActiveIds,
  useCompanionVoiceActiveIds,
} from './companionVoiceActivity';
import { BotAvatar, type BotAvatarSize } from './BotAvatar';
import type { BotChatIdentity } from './BotSessionContentHeader';

function readCanonicalSessionId(bot: BotProfile): string | null {
  if (bot.canonicalSessionId) return bot.canonicalSessionId;
  const sessions = Array.isArray(bot.sessions) ? bot.sessions : [];
  return sessions.find((s) => s.role === 'canonical' && s.status !== 'archived' && s.status !== 'deleted')?.id ?? null;
}

function resolveLocalRunningActivity(
  bot: BotProfile,
  islandActivity: ReturnType<typeof useAgentIslandActivityMap>,
) {
  const canonicalSessionId = readCanonicalSessionId(bot);
  const canonicalActivity = canonicalSessionId ? islandActivity.get(canonicalSessionId) : undefined;
  if (canonicalActivity?.phase === 'running') return canonicalActivity;
  const sessions = Array.isArray(bot.sessions) ? bot.sessions : [];
  const delegatedRunning = withoutBotHiddenLanes(sessions)
    .map((session) => islandActivity.get(session.id))
    .find((activity) => activity?.phase === 'running');
  return delegatedRunning ?? canonicalActivity;
}

function useCompanionLiveCatState(bot: BotChatIdentity): CompanionCatState {
  const islandActivity = useAgentIslandActivityMap();
  const voiceActiveIds = useCompanionVoiceActiveIds();
  const typingActiveIds = useCompanionTypingActiveIds();
  const localBots = useBotProfiles();
  const unreadByBotId = useBotUnreadCounts();
  const cloud = useCompanionCloud();
  const rosterRemoteBots = useRemoteBots();
  const remoteBots = useMemo(
    () => cloudRemoteBots(cloud, rosterRemoteBots),
    [cloud, rosterRemoteBots],
  );

  if (bot.deviceId) {
    const remote = remoteBots.find((candidate) => candidate.id === bot.id && candidate.deviceId === bot.deviceId);
    const sessionId = bot.sessionId ?? remote?.sessionId ?? null;
    const directActivity = sessionId ? islandActivity.get(sessionId) : undefined;
    const unread = remote ? isRemoteBotUnread(remote) : false;
    const status = remote
      ? resolveTeammateStatus({
          unread,
          online: remote.connectionKnown === false ? null : remote.online,
          working: !!remote.generation,
          failed: remote.needsAttention,
          activities: [remote.teammateActivity],
        })
      : undefined;
    const online = remote ? remote.online : true;
    return resolveCompanionCatState({
      status,
      activity: directActivity ?? remote?.teammateActivity,
      workingPhase: directActivity?.workingPhase ?? remote?.generation?.phase,
      online,
      voiceActive: isCompanionVoiceActive(voiceActiveIds, sessionId, bot.id),
      typingActive: isCompanionTypingActive(typingActiveIds, sessionId),
    });
  }

  const localBot = localBots.find((candidate) => candidate.id === bot.id);
  const sessionId = bot.sessionId ?? (localBot ? readCanonicalSessionId(localBot) : null);
  const unread = (unreadByBotId[bot.id] ?? 0) > 0;
  const sessions = localBot && Array.isArray(localBot.sessions) ? localBot.sessions : [];
  const canonicalActivity = sessionId ? islandActivity.get(sessionId) : undefined;
  const status = localBot
    ? resolveTeammateStatus({
        unread,
        failed: localBot.needsAttention,
        activities: [
          canonicalActivity ?? (localBot.lastMessageRole === 'assistant' ? { phase: 'completed' } : undefined),
          ...sessions
            .filter((session) => session.role === 'delegation' && session.status !== 'archived' && session.status !== 'deleted')
            .map((session) => islandActivity.get(session.id)),
        ],
      })
    : undefined;
  const activity = localBot
    ? resolveLocalRunningActivity(localBot, islandActivity)
    : canonicalActivity;

  return resolveCompanionCatState({
    status,
    activity,
    workingPhase: activity?.workingPhase,
    online: true,
    voiceActive: isCompanionVoiceActive(voiceActiveIds, sessionId, bot.id),
    typingActive: isCompanionTypingActive(typingActiveIds, sessionId),
  });
}

/** Subscribe to conversation activity only while a selected live portrait is on screen. */
export function LiveCompanionAvatar({ bot, size }: { bot: BotChatIdentity; size: BotAvatarSize }) {
  const state = useCompanionLiveCatState(bot);
  return <BotAvatar bot={bot} size={size} liveState={state} livePriority="high" interactive />;
}
