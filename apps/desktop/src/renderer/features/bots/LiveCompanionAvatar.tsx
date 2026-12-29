import { useMemo, useSyncExternalStore } from 'react';
import { resolveTeammateStatus } from '@cindy/maker-shared/teammate-status';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { useBotProfiles, useBotUnreadCounts, type BotProfile } from './botStore';
import { botTopicUnreadCount } from './botTopicUnread';
import { withoutBotHiddenLanes } from './botGroupLane';
import { useCompanionCloud } from './companionCloudStore';
import { cloudRemoteBots } from './companionCloudPresentation';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';
import { useBotGroupList } from './botGroupStore';
import { useCompanionNestedTasks } from './useCompanionNestedTasks';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { usePartnerTaskDoneAckMap } from './partnerTaskDoneAckStore';
import { isRemoteBotUnread } from './remoteBotRoster';
import { resolveCompanionCatState, type CompanionCatState } from './companionCatState';
import { companionCatTaskStatus } from './companionCatTaskStatus';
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

const subscribeDataOwner = (listener: () => void) =>
  typeof subscribeDataOwnerGeneration === 'function'
    ? subscribeDataOwnerGeneration(listener)
    : () => {};

const readDataOwnerId = () => getDataOwnerGeneration()?.dataOwnerId ?? null;

function useCompanionLiveCatState(bot: BotChatIdentity): CompanionCatState {
  const dataOwnerId = useSyncExternalStore(subscribeDataOwner, readDataOwnerId);
  const taskDoneAckByKey = usePartnerTaskDoneAckMap(dataOwnerId);
  const islandActivity = useAgentIslandActivityMap();
  const voiceActiveIds = useCompanionVoiceActiveIds();
  const typingActiveIds = useCompanionTypingActiveIds();
  const localBots = useBotProfiles();
  const unreadByBotId = useBotUnreadCounts();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const rosterRemoteBots = useRemoteBots();
  const remoteBots = useMemo(
    () => cloudRemoteBots(cloud, rosterRemoteBots),
    [cloud, rosterRemoteBots],
  );

  const remote = bot.deviceId ? remoteBots.find(candidate => candidate.id === bot.id && candidate.deviceId === bot.deviceId) : undefined;
  const localBot = bot.deviceId ? undefined : localBots.find(candidate => candidate.id === bot.id);
  const canonicalSession = localBot ? readCanonicalSessionId(localBot) : remote?.sessionId;
  const sessionId = bot.sessionId ?? canonicalSession ?? null;
  const partnerSessionId = canonicalSession ?? sessionId;
  const templateId = localBot?.templateId ?? remote?.templateId ?? bot.templateId;
  const normalizedTemplateId = cindyIds.has(bot.id) ? 'cindy' : templateId;
  const taskDoneAck = {
    acknowledgements: taskDoneAckByKey,
    partnerKey: taskCreatorFilterKey({ id: bot.id, deviceId: bot.deviceId, templateId: normalizedTemplateId }, cloud),
  };
  const partners = useMemo(() => [{
    rowKey: bot.id,
    bot: { id: bot.id, deviceId: bot.deviceId, sessionId: partnerSessionId, templateId },
  }], [bot.id, bot.deviceId, partnerSessionId, templateId]);
  const { groups } = useBotGroupList();
  const { nestedTasksByPartner } = useCompanionNestedTasks(partners, groups);
  const nestedSummary = nestedTasksByPartner.get(bot.id);

  if (bot.deviceId) {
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
      hasPendingChoice: remote?.hasPendingChoice,
      status: companionCatTaskStatus(status ?? 'idle', nestedSummary, { taskDoneAck }),
      activity: directActivity ?? remote?.teammateActivity,
      workingPhase: directActivity?.workingPhase ?? remote?.generation?.phase,
      online,
      voiceActive: isCompanionVoiceActive(voiceActiveIds, sessionId, bot.id),
      typingActive: isCompanionTypingActive(typingActiveIds, sessionId),
    });
  }

  const sessions = localBot && Array.isArray(localBot.sessions) ? localBot.sessions : [];
  const unread = (unreadByBotId[bot.id] ?? 0) + botTopicUnreadCount({ sessions }) > 0;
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
    hasPendingChoice: localBot?.hasPendingChoice,
    status: companionCatTaskStatus(status ?? 'idle', nestedSummary, { taskDoneAck }),
    activity,
    workingPhase: activity?.workingPhase,
    online: true,
    voiceActive: isCompanionVoiceActive(voiceActiveIds, sessionId, bot.id),
    typingActive: isCompanionTypingActive(typingActiveIds, sessionId),
  });
}

export function LiveCompanionAvatar({ bot, size }: { bot: BotChatIdentity; size: BotAvatarSize }) {
  const state = useCompanionLiveCatState(bot);
  return <BotAvatar miniSessionId={bot.sessionId} bot={bot} size={size} liveState={state} livePriority="high" interactive />;
}
