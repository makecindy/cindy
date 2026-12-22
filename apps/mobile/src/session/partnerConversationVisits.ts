import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { partnerTaskCompletionKey } from '@cindy/maker-shared/partner-workspace-tasks';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import {
  acknowledgeMobilePartnerTaskDone,
  markMobilePartnerTaskRelayRead,
  noteMobilePartnerTaskTurnStarted,
  useMobilePartnerTaskDoneAckMap,
} from './partnerTaskDoneAckStore';
import { remoteSessionStore } from './remoteSessionStore';
import { mobileSessionActivityAtMs, type MobileTeammateTasksSummary } from './teammateWorkspaceTasks';
import type { RemoteMessage } from './types';

interface PartnerConversationVisit {
  activeCount: number;
  seenCompletionKeys: Set<string>;
  acknowledgedKeys: Set<string>;
}

const visits = new Map<string, PartnerConversationVisit>();
const listeners = new Set<() => void>();
let revision = 0;

function visitKey(deviceId: string, botId: string): string {
  return JSON.stringify([deviceId, botId]);
}

function emit(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function readRevision(): number {
  return revision;
}

function unreadCompletionKeys(): string[] {
  const keys: string[] = [];
  for (const session of remoteSessionStore.getSessions()) {
    const activity = remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId);
    if (activity?.phase === 'completed' && activity.attention === true) {
      keys.push(partnerTaskCompletionKey(session, mobileSessionActivityAtMs(session)));
    }
  }
  return keys;
}

function relayedTaskTimes(messages: readonly RemoteMessage[], deviceId: string): Map<string, number> {
  const relays = new Map<string, number>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const origin = message.agentMeta?.origin as { kind?: unknown; senderSessionId?: unknown } | undefined;
    if (origin?.kind !== 'session' || typeof origin.senderSessionId !== 'string') continue;
    const separator = origin.senderSessionId.indexOf('::');
    if (separator >= 0 && origin.senderSessionId.slice(0, separator) !== deviceId) continue;
    const taskSessionId = separator >= 0 ? origin.senderSessionId.slice(separator + 2) : origin.senderSessionId;
    const relayedAt = Date.parse(message.createdAt);
    if (taskSessionId && Number.isFinite(relayedAt) && relayedAt > (relays.get(taskSessionId) ?? 0)) {
      relays.set(taskSessionId, relayedAt);
    }
  }
  return relays;
}

function markRelayedTasksRead(userId: string, deviceId: string, relays: ReadonlyMap<string, number>): void {
  for (const session of remoteSessionStore.getSessions()) {
    const relayedAt = relays.get(session.id);
    const turnStartedAt = session.activeTurnStartedAt;
    if (relayedAt === undefined || (session.deviceLinkDeviceId ?? '') !== deviceId) continue;
    if (typeof turnStartedAt === 'number' && turnStartedAt > 0 && relayedAt >= turnStartedAt) {
      markMobilePartnerTaskRelayRead(userId, deviceId, session.id, turnStartedAt);
    }
  }
}

export function usePartnerConversationVisit(input: {
  enabled: boolean;
  userId: string;
  deviceId: string;
  botId: string;
  messages?: readonly RemoteMessage[];
}): void {
  const { enabled, userId, deviceId, botId, messages } = input;
  useEffect(() => {
    if (!enabled || !deviceId || !botId) return undefined;
    const key = visitKey(deviceId, botId);
    const visit = visits.get(key) ?? { activeCount: 0, seenCompletionKeys: new Set<string>(), acknowledgedKeys: new Set<string>() };
    visit.activeCount += 1;
    visits.set(key, visit);
    const collect = () => {
      let changed = false;
      for (const completionKey of unreadCompletionKeys()) {
        if (visit.seenCompletionKeys.has(completionKey)) continue;
        visit.seenCompletionKeys.add(completionKey);
        changed = true;
      }
      if (changed) emit();
    };
    collect();
    const unsubscribe = remoteSessionStore.subscribeHomeStatus(collect);
    return () => {
      unsubscribe();
      visit.activeCount -= 1;
      emit();
    };
  }, [botId, deviceId, enabled]);
  const relays = useMemo(() => relayedTaskTimes(messages ?? [], deviceId), [deviceId, messages]);
  useEffect(() => {
    if (!enabled || !deviceId || relays.size === 0) return undefined;
    const mark = () => markRelayedTasksRead(userId, deviceId, relays);
    mark();
    return remoteSessionStore.subscribeHomeStatus(mark);
  }, [deviceId, enabled, relays, userId]);
}

export function usePartnerConversationVisitAcknowledgements(input: {
  userId: string;
  rows: readonly HostedRemoteCollectionItem[];
  summaries?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  keyForRow(row: HostedRemoteCollectionItem): string;
}): void {
  const { userId, rows, summaries, keyForRow } = input;
  const visitRevision = useSyncExternalStore(subscribe, readRevision, readRevision);
  const taskDoneAck = useMobilePartnerTaskDoneAckMap(userId);
  useEffect(() => {
    if (!summaries) return;
    let storeUnread: Set<string> | null = null;
    for (const row of rows) {
      if (row.item.ref.kind !== 'bot') continue;
      const partnerKey = keyForRow(row);
      const summary = summaries.get(partnerKey);
      if (!summary) continue;
      for (const task of summary.working) {
        const turnStartedAt = task.session.activeTurnStartedAt;
        if (typeof turnStartedAt === 'number') {
          noteMobilePartnerTaskTurnStarted(userId, task.session.deviceLinkDeviceId ?? '', task.session.id, turnStartedAt);
        }
      }
      const key = visitKey(row.host.deviceId, row.item.ref.id);
      const visit = visits.get(key);
      if (!visit) continue;
      const seen = summary.unreadDoneKeys.filter(completionKey =>
        visit.seenCompletionKeys.has(completionKey) && !visit.acknowledgedKeys.has(completionKey));
      if (seen.length > 0) acknowledgeMobilePartnerTaskDone(userId, partnerKey, seen);
      for (const completionKey of seen) visit.acknowledgedKeys.add(completionKey);
      if (visit.activeCount > 0) continue;
      storeUnread ??= new Set(unreadCompletionKeys());
      for (const completionKey of visit.seenCompletionKeys) {
        if (visit.acknowledgedKeys.has(completionKey) || !storeUnread.has(completionKey)) {
          visit.seenCompletionKeys.delete(completionKey);
        }
      }
      visit.acknowledgedKeys.clear();
      if (visit.seenCompletionKeys.size === 0) visits.delete(key);
    }
  }, [keyForRow, rows, summaries, taskDoneAck, userId, visitRevision]);
}

export function resetPartnerConversationVisitsForTests(): void {
  visits.clear();
  emit();
}
