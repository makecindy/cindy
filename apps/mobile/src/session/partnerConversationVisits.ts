import { useEffect } from 'react';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import {
  acknowledgeMobilePartnerTaskDone,
  getMobilePartnerConversationSeenAt,
  recordMobilePartnerConversationSeen,
  useMobilePartnerConversationSeenSignature,
} from './partnerTaskDoneAckStore';
import type { MobileTeammateTasksSummary } from './teammateWorkspaceTasks';

const activeVisits = new Map<string, number>();

function visitKey(userId: string, deviceId: string, botId: string): string {
  return JSON.stringify([userId, deviceId, botId]);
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
    activeVisits.set(key, (activeVisits.get(key) ?? 0) + 1);
    recordMobilePartnerConversationSeen(userId, deviceId, botId, Date.now());
    return () => {
      const remaining = (activeVisits.get(key) ?? 1) - 1;
      if (remaining > 0) activeVisits.set(key, remaining);
      else activeVisits.delete(key);
      recordMobilePartnerConversationSeen(userId, deviceId, botId, Date.now());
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
  const seenSignature = useMobilePartnerConversationSeenSignature(userId);
  useEffect(() => {
    if (!summaries || !userId) return;
    for (const row of rows) {
      if (row.item.ref.kind !== 'bot') continue;
      const deviceId = row.host.deviceId;
      const botId = row.item.ref.id;
      const partnerKey = keyForRow(row);
      const summary = summaries.get(partnerKey);
      if (!summary) continue;
      const active = activeVisits.has(visitKey(userId, deviceId, botId));
      const seenThroughMs = active ? Date.now() : getMobilePartnerConversationSeenAt(userId, deviceId, botId);
      if (seenThroughMs <= 0) continue;
      const seen = summary.unreadDoneKeys.filter(completionKey => {
        const endedAtMs = completionEndedAtMs(completionKey);
        return endedAtMs !== null && endedAtMs <= seenThroughMs;
      });
      if (seen.length > 0) acknowledgeMobilePartnerTaskDone(userId, partnerKey, seen);
    }
  }, [keyForRow, rows, seenSignature, summaries, userId]);
}

export function resetPartnerConversationVisitsForTests(): void {
  activeVisits.clear();
}
