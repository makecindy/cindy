import { resolveTeammateStatus } from '@cindy/maker-shared/teammate-status';
import {
  getRemoteLiveGeneration,
  getRemoteSessionLifecycle,
  type RemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { BotFailureReason } from '../../../shared/botFailureReason';
import { readWorkingPhase } from '../../../shared/workingStatus';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import { liveCompanionActivity, type CompanionAvatarActivity } from './animated-avatar/companionAvatarState';
import { isBotGroupLaneSession, withoutBotHiddenLanes } from './botGroupLane';
import { canonicalBotSessionId, type BotProfile } from './botStore';
import type { DecisionProblemCause, OwnCompanionProblem } from './companionDecisions';
import type { RemoteBot } from './remoteBotRoster';

export function localBotActivitySessionIds(bots: readonly BotProfile[]): string[] {
  const ids: string[] = [];
  for (const bot of bots) {
    const canonical = canonicalBotSessionId(bot);
    if (canonical) ids.push(canonical);
    for (const session of bot.sessions) ids.push(session.id);
  }
  return ids;
}

export function groupActivitySessionIds(groupId: string, bots: readonly BotProfile[]): string[] {
  const ids: string[] = [];
  for (const bot of bots) {
    for (const session of bot.sessions) {
      if (session.groupId === groupId || (!session.groupId && isBotGroupLaneSession(session))) ids.push(session.id);
    }
  }
  return ids;
}

export function localCompanionAvatarActivity(
  bot: BotProfile,
  activities: ReadonlyMap<string, AgentIslandSessionActivity>,
): AgentIslandSessionActivity | null {
  return liveCompanionActivity([
    activities.get(canonicalBotSessionId(bot) ?? ''),
    ...withoutBotHiddenLanes(bot.sessions).map((session) => activities.get(session.id)),
  ]);
}

export interface RemoteCompanionAvatarIdentity {
  deviceId: string;
  sessionId: string | null;
  ownerId: string;
}

function liveCompanionAvatarActivity(
  entry: RemoteSessionActivity,
  identity: RemoteCompanionAvatarIdentity,
): CompanionAvatarActivity | null {
  const liveGeneration = getRemoteLiveGeneration(identity.deviceId);
  if (entry.phase === 'running') {
    const workingPhase = readWorkingPhase(entry.workingPhase);
    return { ...identity, stream: 'live', liveGeneration, phase: 'running', ...(workingPhase ? { workingPhase } : {}) };
  }
  if (entry.phase === 'completed' || entry.phase === 'error') {
    return { ...identity, stream: 'live', liveGeneration, phase: entry.phase, eventId: entry.completionToken ?? null };
  }
  return null;
}

export function resolveRemoteCompanionAvatarActivity(
  identity: RemoteCompanionAvatarIdentity,
  snapshot: CompanionAvatarActivity | null,
): CompanionAvatarActivity | null {
  if (identity.sessionId) {
    const live = getRemoteSessionLifecycle(identity.sessionId, identity.deviceId);
    if (live) return liveCompanionAvatarActivity(live, identity);
  }
  return snapshot && snapshot.sessionId === identity.sessionId ? snapshot : null;
}

export function remoteCompanionAvatarActivity(bot: RemoteBot): CompanionAvatarActivity | null {
  return resolveRemoteCompanionAvatarActivity(
    { deviceId: bot.deviceId, sessionId: bot.sessionId, ownerId: bot.id },
    remoteCompanionSnapshotActivity(bot),
  );
}

export function remoteCompanionSnapshotActivity(bot: RemoteBot): CompanionAvatarActivity | null {
  const identity = { deviceId: bot.deviceId, sessionId: bot.sessionId, ownerId: bot.id, stream: 'snapshot' as const };
  if (bot.generation) return { ...identity, phase: 'running', workingPhase: bot.generation.phase };
  const phase = bot.teammateActivity?.phase;
  if (phase === 'running') return { ...identity, phase: 'running' };
  if (phase !== 'completed' && phase !== 'error') return null;
  const lastActivityAtMs = remoteActivityAtMs(bot);
  const lastReplyAt = typeof bot.lastReplyAt === 'number' && Number.isFinite(bot.lastReplyAt) && bot.lastReplyAt > 0
    ? bot.lastReplyAt
    : null;
  const terminal = lastActivityAtMs === null ? { ...identity, phase } : { ...identity, phase, lastActivityAtMs };
  return lastReplyAt === null ? terminal : { ...terminal, eventId: `r${lastReplyAt}` };
}

function remoteActivityAtMs(bot: RemoteBot): number | null {
  const candidates = [bot.activityAt, bot.lastReplyAt]
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

export function localTeammateStatus(bot: BotProfile, activities: ReadonlyMap<string, AgentIslandSessionActivity>, unread: boolean) {
  const canonical = activities.get(canonicalBotSessionId(bot) ?? '');
  return resolveTeammateStatus({ unread, failed: bot.needsAttention,
    activities: [canonical ?? (bot.lastMessageRole === 'assistant' ? { phase: 'completed' } : undefined),
      ...bot.sessions.filter(session => session.role === 'delegation' && session.status !== 'archived' && session.status !== 'deleted')
        .map(session => activities.get(session.id))] });
}

export function remoteTeammateStatus(bot: RemoteBot, unread: boolean, quietOffline = false) {
  return resolveTeammateStatus({ unread, quietOffline, online: bot.connectionKnown === false ? null : bot.online,
    working: !!bot.generation, failed: bot.needsAttention, activities: [bot.teammateActivity] });
}

const FAILURE_CAUSES: Partial<Record<BotFailureReason, DecisionProblemCause>> = {
  agent_blocked: 'blocked',
  missing_config: 'config',
  provider_auth_or_access: 'signIn',
  provider_quota_limit: 'quota',
};

export function ownCompanionProblem(bot: BotProfile | RemoteBot): OwnCompanionProblem {
  if ('deviceId' in bot) {
    return {
      sessionId: bot.sessionId ?? bot.id,
      deviceId: bot.deviceId,
      deviceName: bot.deviceName || null,
      cause: !bot.online && bot.connectionKnown !== false ? 'offline' : bot.needsAttention ? 'attention' : null,
    };
  }
  return {
    sessionId: canonicalBotSessionId(bot) ?? bot.id,
    deviceId: null,
    deviceName: null,
    cause: bot.needsAttention ? (bot.failureReason && FAILURE_CAUSES[bot.failureReason]) ?? 'attention' : null,
  };
}

export function groupTeammateStatus(group: BotGroupSummary, _bots: readonly BotProfile[],
  _activities: ReadonlyMap<string, AgentIslandSessionActivity>, unread: boolean) {
  return resolveTeammateStatus({ unread: !group.archived && unread });
}
