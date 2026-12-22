import { useEffect, useSyncExternalStore } from 'react';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { acknowledgeMobilePartnerTaskDone } from './partnerTaskDoneAckStore';
import type { MobileTeammateTasksSummary } from './teammateWorkspaceTasks';

interface PartnerConversationVisit {
  activeCount: number;
  seenThroughMs: number;
}

const visits = new Map<string, PartnerConversationVisit>();
const listeners = new Set<() => void>();
let revision = 0;

function visitKey(userId: string, deviceId: string, botId: string): string {
  return JSON.stringify([userId, deviceId, botId]);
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

function completionEndedAtMs(completionKey: string): number | null {
  try {
    const parsed: unknown = JSON.parse(completionKey);
    const endedAt = Array.isArray(parsed) ? parsed[2] : null;
    return typeof endedAt === 'number' && Number.isFinite(endedAt) ? endedAt : null;
  } catch {
    return null;
  }
}

export function usePartnerConversationVisit(input: {
  enabled: boolean;
  userId: string;
  deviceId: string;
  botId: string;
}): void {
  const { enabled, userId, deviceId, botId } = input;
  useEffect(() => {
    if (!enabled || !userId || !deviceId || !botId) return undefined;
    const key = visitKey(userId, deviceId, botId);
    const visit = visits.get(key) ?? { activeCount: 0, seenThroughMs: 0 };
    visit.activeCount += 1;
    visits.set(key, visit);
    emit();
    return () => {
      visit.activeCount -= 1;
      visit.seenThroughMs = Math.max(visit.seenThroughMs, Date.now());
      emit();
    };
  }, [botId, deviceId, enabled, userId]);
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
    for (const row of rows) {
      if (row.item.ref.kind !== 'bot') continue;
      const visit = visits.get(visitKey(userId, row.host.deviceId, row.item.ref.id));
      const partnerKey = keyForRow(row);
      const summary = summaries.get(partnerKey);
      if (!visit || !summary) continue;
      const seenThroughMs = visit.activeCount > 0 ? Date.now() : visit.seenThroughMs;
      const seen = summary.unreadDoneKeys.filter(completionKey => {
        const endedAtMs = completionEndedAtMs(completionKey);
        return endedAtMs !== null && endedAtMs <= seenThroughMs;
      });
      if (seen.length > 0) acknowledgeMobilePartnerTaskDone(userId, partnerKey, seen);
    }
  }, [keyForRow, rows, summaries, userId, visitRevision]);
}

export function resetPartnerConversationVisitsForTests(): void {
  visits.clear();
  emit();
}
