import { useEffect, useMemo, useState } from 'react';
import { aggregateTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Message } from '@/lib/ccAgent.types';
import { listMessagesFor } from '@/lib/makerTransport';
import { useBotFollowScopes, type BotFollowScope } from './botFollowScopes';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary, SidebarPartnerDescriptor } from './useBotWorkspaceData';

export const PARTNER_RETURN_GRACE_MS = 120_000;
const RETURN_HISTORY_LIMIT = 100;

type TaskReturn = {
  id: string;
  deviceId?: string;
  since: number;
};

type PartnerReturns = {
  sessionId: string;
  deviceId?: string;
  tasks: TaskReturn[];
};

type RowTaskAlert = { item: BotWorkspaceTaskItem; status: 'awaiting' | 'error' | 'done' };

function taskOwner(item: BotWorkspaceTaskItem, partner: SidebarPartnerDescriptor['bot'], scope?: BotFollowScope) {
  const task = item.session;
  const ref = task.deviceLinkDeviceId ? `${task.deviceLinkDeviceId}::${task.id}` : task.id;
  if (scope?.delegatedSessionIds?.includes(ref) && !scope.sessionIds?.includes(ref)) return null;
  const creator = task.createdBySession;
  if (creator?.botId === partner.id && !creator.groupId) {
    const deviceId = creator.deviceId ?? task.deviceLinkDeviceId;
    if (deviceId === partner.deviceId) return creator.sessionId;
  }
  return scope?.sessionIds?.includes(ref) ? partner.sessionId : null;
}

export function hasPartnerTaskReturn(
  history: readonly Message[], parent: Pick<PartnerReturns, 'sessionId' | 'deviceId'>, task: TaskReturn,
) {
  const qualifiedTask = task.deviceId ? `${task.deviceId}::${task.id}` : task.id;
  return history.some(message => {
    if (!(Date.parse(message.createdAt) >= task.since)) return false;
    const origin = message.agentMeta?.origin;
    const fromTask = origin?.kind === 'session' && !origin.groupThread
      && (origin.senderSessionId === qualifiedTask
        || (task.deviceId === parent.deviceId && origin.senderSessionId === task.id));
    if (message.role === 'user' && fromTask) return true;
    return [message.agentMeta?.botCollaboration, ...(message.agentMeta?.botTaskResults ?? [])]
      .some(card => card?.role === 'delegation-result'
        && card.parentSessionId === parent.sessionId && card.childSessionId === task.id
        && task.deviceId === parent.deviceId);
  });
}

export function partnerRowStatus(base: TeammateStatus, taskAlert: RowTaskAlert | undefined) {
  const status = aggregateTeammateStatus([base, taskAlert?.status ?? 'idle']);
  const mainChatHasResult = base === 'done' || base === 'unread';
  return mainChatHasResult && taskAlert?.status !== 'awaiting' ? base : status;
}

export function usePartnerRowTaskAlerts(
  partners: readonly SidebarPartnerDescriptor[],
  summaries: ReadonlyMap<string, BotWorkspaceTasksSummary>,
  readRevision: string,
  enabled: boolean,
) {
  const scopes = useBotFollowScopes();
  const [now, setNow] = useState(Date.now);
  const [receiptState, setReceiptState] = useState<{ key: string; missing: Set<string> } | null>(null);
  const owner = getDataOwnerGeneration();
  const { direct, fallback, checks, wakeAt } = useMemo(() => {
    const direct = new Map<string, RowTaskAlert>();
    const fallback = new Map<string, Array<RowTaskAlert & { key: string }>>();
    const checks = new Map<string, PartnerReturns>();
    let wakeAt = Infinity;
    const nowMs = Math.max(now, Date.now());
    if (!enabled) return { direct, fallback, checks, wakeAt };
    for (const { rowKey, bot } of partners) {
      const scope = bot.deviceId ? undefined : scopes.find(entry => entry.botId === bot.id);
      for (const item of summaries.get(rowKey)?.sidebarTasks ?? []) {
        if (item.status === 'awaiting') {
          direct.set(rowKey, { item, status: 'awaiting' });
          break;
        }
        const status = item.status === 'error' ? 'error' : item.unreadDone ? 'done' : null;
        if (!status || item.isRunning) continue;
        const sessionId = taskOwner(item, bot, scope);
        if (!sessionId) {
          if (!direct.has(rowKey)) direct.set(rowKey, { item, status });
          continue;
        }
        const deadline = (item.session.lastTurnEndedAt || item.activityAt) + PARTNER_RETURN_GRACE_MS;
        if (deadline > nowMs) {
          wakeAt = Math.min(wakeAt, deadline);
          continue;
        }
        const parentKey = JSON.stringify([bot.deviceId ?? null, sessionId]);
        const parent = checks.get(parentKey) ?? { sessionId, deviceId: bot.deviceId, tasks: [] };
        const task = {
          id: item.session.id, deviceId: item.session.deviceLinkDeviceId,
          since: Date.parse(item.session.userSendAt ?? item.session.createdAt) || 0,
        };
        parent.tasks.push(task);
        checks.set(parentKey, parent);
        const rows = fallback.get(rowKey) ?? [];
        rows.push({ item, status, key: JSON.stringify([parentKey, task]) });
        fallback.set(rowKey, rows);
      }
    }
    return { direct, fallback, checks, wakeAt };
  }, [enabled, now, partners, scopes, summaries]);

  useEffect(() => {
    if (!Number.isFinite(wakeAt)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2 ** 31 - 1, Math.max(0, wakeAt - Date.now())));
    return () => clearTimeout(timer);
  }, [wakeAt]);

  const serializedChecks = JSON.stringify([...checks]);
  const key = JSON.stringify([owner, serializedChecks, readRevision]);
  useEffect(() => {
    const groups = JSON.parse(serializedChecks) as Array<[string, PartnerReturns]>;
    if (!groups.length) return;
    let current = true;
    void Promise.all(groups.map(async ([parentKey, parent]) => {
      let history: Message[] = [];
      if (remoteProjectsStore.getSessionDeviceId(parent.sessionId) === parent.deviceId) {
        history = await listMessagesFor(parent.sessionId, { limit: RETURN_HISTORY_LIMIT }).catch(() => []);
      }
      return parent.tasks.filter(task => !hasPartnerTaskReturn(history, parent, task))
        .map(task => JSON.stringify([parentKey, task]));
    })).then(results => {
      if (current && isDataOwnerGenerationCurrent(owner)) setReceiptState({ key, missing: new Set(results.flat()) });
    });
    return () => { current = false; };
  }, [key, owner, serializedChecks]);

  return useMemo(() => {
    const alerts = new Map(direct);
    if (receiptState?.key !== key) return alerts;
    for (const [rowKey, rows] of fallback) {
      const missing = rows.find(row => receiptState.missing.has(row.key));
      if (missing && !alerts.has(rowKey)) alerts.set(rowKey, missing);
    }
    return alerts;
  }, [direct, fallback, key, receiptState]);
}
