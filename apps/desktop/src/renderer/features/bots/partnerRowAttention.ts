import { useMemo } from 'react';
import { aggregateTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { useBotFollowScopes, type BotFollowScope } from './botFollowScopes';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary, SidebarPartnerDescriptor, SidebarPartnerMember } from './useBotWorkspaceData';

type RowTaskAlert = { item: BotWorkspaceTaskItem; status: 'awaiting' | 'error' | 'result' };

const responsibilityIndex = new WeakMap<readonly string[], ReadonlySet<string>>();

function hasResponsibilityId(ids: readonly string[] | undefined, id: string): boolean {
  if (!ids?.length) return false;
  let index = responsibilityIndex.get(ids);
  if (!index) {
    index = new Set(ids);
    responsibilityIndex.set(ids, index);
  }
  return index.has(id);
}

function isPartnerOwnedTask(
  task: BotWorkspaceTaskItem['session'],
  member: SidebarPartnerMember,
  scope?: BotFollowScope,
) {
  const taskDeviceId = task.deviceLinkDeviceId;
  const ref = taskDeviceId ? `${taskDeviceId}::${task.id}` : task.id;
  const follows = hasResponsibilityId(scope?.sessionIds, ref);
  if (!follows && hasResponsibilityId(scope?.delegatedSessionIds, ref)) return false;
  const onTaskDevice = taskDeviceId === member.deviceId;
  if (onTaskDevice && hasResponsibilityId(member.releasedSessionIds, task.id)) return false;
  const creator = task.createdBySession;
  return follows || (onTaskDevice && (hasResponsibilityId(member.followingSessionIds, task.id)
    || hasResponsibilityId(member.delegatedSessionIds, task.id)))
    || (creator?.botId === member.id && !creator.groupId && (creator.deviceId ?? taskDeviceId) === member.deviceId);
}

export function partnerRowStatus(base: TeammateStatus, taskAlert: RowTaskAlert | undefined) {
  if (!taskAlert || taskAlert.status === 'result') return base;
  const status = aggregateTeammateStatus([base, taskAlert.status]);
  const mainChatHasResult = base === 'done' || base === 'unread';
  return mainChatHasResult && taskAlert.status !== 'awaiting' ? base : status;
}

export function usePartnerRowTaskAlerts(
  partners: readonly SidebarPartnerDescriptor[],
  summaries: ReadonlyMap<string, BotWorkspaceTasksSummary>,
  enabled: boolean,
) {
  const scopes = useBotFollowScopes();
  return useMemo(() => {
    const alerts = new Map<string, RowTaskAlert>();
    if (!enabled) return alerts;

    const scopeByBotId = new Map(scopes.map(scope => [scope.botId, scope]));
    for (const { rowKey, bot, members = [bot] } of partners) {
      for (const item of summaries.get(rowKey)?.sidebarTasks ?? []) {
        if (item.status === 'awaiting') {
          alerts.set(rowKey, { item, status: 'awaiting' });
          break;
        }
        const current = alerts.get(rowKey);
        if (current?.status === 'error' || item.isRunning || (item.status !== 'error' && !item.unreadDone)) continue;
        const task = item.session;
        if (task.deviceLinkDeviceId && task.deviceLinkConnectionStatus !== 'connected') continue;
        if (members.some(member => isPartnerOwnedTask(task, member, member.deviceId ? undefined : scopeByBotId.get(member.id)))) continue;
        if (item.status === 'error') {
          alerts.set(rowKey, { item, status: 'error' });
        } else if (!current) {
          alerts.set(rowKey, { item, status: 'result' });
        }
      }
    }
    return alerts;
  }, [enabled, partners, scopes, summaries]);
}
