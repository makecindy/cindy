import { useMemo } from 'react';
import { aggregateTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { useBotFollowScopes, type BotFollowScope } from './botFollowScopes';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary, SidebarPartnerDescriptor } from './useBotWorkspaceData';

type RowTaskAlert = { item: BotWorkspaceTaskItem; status: 'awaiting' | 'error' | 'result' };

function isPartnerOwnedTask(item: BotWorkspaceTaskItem, { bot, followingSessionIds, releasedSessionIds }: SidebarPartnerDescriptor, scope?: BotFollowScope) {
  const task = item.session;
  const ref = task.deviceLinkDeviceId ? `${task.deviceLinkDeviceId}::${task.id}` : task.id;
  if (scope?.delegatedSessionIds?.includes(ref) && !scope.sessionIds?.includes(ref)) return false;
  const sameRemoteDevice = Boolean(task.deviceLinkDeviceId) && task.deviceLinkDeviceId === bot.deviceId;
  if (sameRemoteDevice && releasedSessionIds?.includes(task.id)) return false;
  const creator = task.createdBySession;
  if (creator?.botId === bot.id && !creator.groupId) {
    const deviceId = creator.deviceId ?? task.deviceLinkDeviceId;
    if (deviceId === bot.deviceId) return true;
  }
  return scope?.sessionIds?.includes(ref) === true || (sameRemoteDevice && followingSessionIds?.includes(task.id) === true);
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

    for (const partner of partners) {
      const { rowKey, bot } = partner;
      const scope = bot.deviceId ? undefined : scopes.find(entry => entry.botId === bot.id);
      for (const item of summaries.get(rowKey)?.sidebarTasks ?? []) {
        if (item.status === 'awaiting') {
          alerts.set(rowKey, { item, status: 'awaiting' });
          break;
        }
        const current = alerts.get(rowKey);
        if (current?.status === 'error' || item.isRunning || (item.status !== 'error' && !item.unreadDone)) continue;
        const task = item.session;
        if (task.deviceLinkDeviceId && task.deviceLinkConnectionStatus !== 'connected') continue;
        if (isPartnerOwnedTask(item, partner, scope)) continue;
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
