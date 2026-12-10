import {
  aggregateTeammateStatus,
  resolveTeammateStatus,
  teammateGroupActivity,
  type TeammateStatus,
} from '@cindy/maker-shared/teammate-status';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import { canonicalBotSessionId, type BotProfile } from './botStore';
import type { RemoteBot } from './remoteBotRoster';

export interface NestedTaskStatusSummary {
  sidebarTasks: readonly unknown[];
  errorCount: number;
  awaitingCount: number;
  workingCount: number;
  unreadDoneCount: number;
}

export function mergeTeammateNestedStatus(
  base: TeammateStatus,
  summary?: NestedTaskStatusSummary,
): TeammateStatus {
  if (!summary || summary.sidebarTasks.length === 0) return base;
  const taskStatuses: TeammateStatus[] = [];
  if (summary.errorCount > 0) taskStatuses.push('error');
  if (summary.awaitingCount > 0) taskStatuses.push('awaiting');
  if (summary.workingCount > 0) taskStatuses.push('running');
  if (summary.unreadDoneCount > 0) taskStatuses.push('done');
  if (taskStatuses.length === 0) return base;
  return aggregateTeammateStatus([base, ...taskStatuses]);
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

export function groupTeammateStatus(group: BotGroupSummary, bots: readonly BotProfile[],
  activities: ReadonlyMap<string, AgentIslandSessionActivity>, unread: boolean) {
  return resolveTeammateStatus({ unread, activities: [teammateGroupActivity(group),
    ...(!group.archived ? bots.flatMap(bot => bot.sessions.filter(session => session.groupId === group.id)
      .map(session => activities.get(session.id))
      .filter(activity => activity?.phase !== 'running'
        && !(group.serverBacked && group.teammateActivity && activity?.phase === 'error'))) : [])] });
}
