import { useEffect, useMemo, useState } from 'react';
import { aggregateTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { useBotFollowScopes, type BotFollowScope } from './botFollowScopes';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary, SidebarPartnerDescriptor } from './useBotWorkspaceData';

export const PARTNER_RETURN_GRACE_MS = 120_000;
type RowTaskAlert = { item: BotWorkspaceTaskItem; status: 'awaiting' | 'error' | 'result' };

function isPartnerOwnedTask(item: BotWorkspaceTaskItem, partner: SidebarPartnerDescriptor['bot'], scope?: BotFollowScope) {
  const task = item.session;
  const ref = task.deviceLinkDeviceId ? `${task.deviceLinkDeviceId}::${task.id}` : task.id;
  if (scope?.delegatedSessionIds?.includes(ref) && !scope.sessionIds?.includes(ref)) return false;
  const creator = task.createdBySession;
  if (creator?.botId === partner.id && !creator.groupId) {
    const deviceId = creator.deviceId ?? task.deviceLinkDeviceId;
    if (deviceId === partner.deviceId) return true;
  }
  return scope?.sessionIds?.includes(ref) === true;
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
  const [now, setNow] = useState(Date.now);
  const { alerts, wakeAt } = useMemo(() => {
    const alerts = new Map<string, RowTaskAlert>();
    let wakeAt = Infinity;
    if (!enabled) return { alerts, wakeAt };
    const nowMs = Math.max(now, Date.now());

    for (const { rowKey, bot } of partners) {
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
        const owned = isPartnerOwnedTask(item, bot, scope);
        if (item.status === 'error' && !owned) {
          alerts.set(rowKey, { item, status: 'error' });
          continue;
        }
        if (current) continue;
        if (owned) {
          const deadline = (task.lastTurnEndedAt || item.activityAt) + PARTNER_RETURN_GRACE_MS;
          if (deadline > nowMs) {
            wakeAt = Math.min(wakeAt, deadline);
            continue;
          }
        }
        alerts.set(rowKey, { item, status: 'result' });
      }
    }
    return { alerts, wakeAt };
  }, [enabled, now, partners, scopes, summaries]);

  useEffect(() => {
    if (!Number.isFinite(wakeAt)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2 ** 31 - 1, Math.max(0, wakeAt - Date.now())));
    return () => clearTimeout(timer);
  }, [wakeAt]);

  return alerts;
}
