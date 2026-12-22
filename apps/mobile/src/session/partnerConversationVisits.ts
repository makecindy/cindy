import { useEffect, useSyncExternalStore } from 'react';
import { partnerTaskCompletionKey } from '@cindy/maker-shared/partner-workspace-tasks';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { acknowledgeMobilePartnerTaskDone } from './partnerTaskDoneAckStore';
import { remoteSessionStore } from './remoteSessionStore';
import { mobileSessionActivityAtMs, type MobileTeammateTasksSummary } from './teammateWorkspaceTasks';

interface PartnerConversationVisit {
  activeCount: number;
  seenCompletionKeys: Set<string>;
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

export function usePartnerConversationVisit(input: {
  enabled: boolean;
  deviceId: string;
  botId: string;
}): void {
  const { enabled, deviceId, botId } = input;
  useEffect(() => {
    if (!enabled || !deviceId || !botId) return undefined;
    const key = visitKey(deviceId, botId);
    const visit = visits.get(key) ?? { activeCount: 0, seenCompletionKeys: new Set<string>() };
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
}

export function usePartnerConversationVisitAcknowledgements(input: {
  userId: string;
  rows: readonly HostedRemoteCollectionItem[];
  summaries?: ReadonlyMap<string, MobileTeammateTasksSummary>;
  keyForRow(row: HostedRemoteCollectionItem): string;
}): void {
  const { userId, rows, summaries, keyForRow } = input;
  const visitRevision = useSyncExternalStore(subscribe, readRevision, readRevision);
  useEffect(() => {
    if (!summaries) return;
    let storeUnread: Set<string> | null = null;
    for (const row of rows) {
      if (row.item.ref.kind !== 'bot') continue;
      const key = visitKey(row.host.deviceId, row.item.ref.id);
      const visit = visits.get(key);
      const partnerKey = keyForRow(row);
      const summary = summaries.get(partnerKey);
      if (!visit || !summary) continue;
      const seen = summary.unreadDoneKeys.filter(completionKey => visit.seenCompletionKeys.has(completionKey));
      if (seen.length > 0) acknowledgeMobilePartnerTaskDone(userId, partnerKey, seen);
      if (visit.activeCount > 0) continue;
      storeUnread ??= new Set(unreadCompletionKeys());
      for (const completionKey of visit.seenCompletionKeys) {
        if (seen.includes(completionKey) || !storeUnread.has(completionKey)) visit.seenCompletionKeys.delete(completionKey);
      }
      if (visit.seenCompletionKeys.size === 0) visits.delete(key);
    }
  }, [keyForRow, rows, summaries, userId, visitRevision]);
}

export function resetPartnerConversationVisitsForTests(): void {
  visits.clear();
  emit();
}
