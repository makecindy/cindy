import { useEffect, useState, useSyncExternalStore } from 'react';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { acknowledgeMobilePartnerTaskDone } from './partnerTaskDoneAckStore';
import { remoteSessionStore, useRemoteSessionStoreVisibility } from './remoteSessionStore';
import type { MobileTeammateTasksSummary } from './teammateWorkspaceTasks';

export const PARTNER_PENDING_VISIT_TTL_MS = 30_000;

const activeVisits = new Map<string, number>();
const pendingVisits = new Map<string, { leftAtMs: number; isCurrent(): boolean }>();
const visitListeners = new Set<() => void>();
let visitVersion = 0;

function emitVisits(): void {
  visitVersion += 1;
  for (const listener of visitListeners) listener();
}

function subscribeVisits(listener: () => void): () => void {
  visitListeners.add(listener);
  return () => { visitListeners.delete(listener); };
}

const getVisitVersion = () => visitVersion;

function visitKey(userId: string, deviceId: string, botId: string): string {
  return JSON.stringify([userId, deviceId, botId]);
}

function takePendingVisit(key: string): boolean {
  const pending = pendingVisits.get(key);
  if (!pending) return false;
  pendingVisits.delete(key);
  const elapsed = Date.now() - pending.leftAtMs;
  return elapsed >= 0 && elapsed <= PARTNER_PENDING_VISIT_TTL_MS && pending.isCurrent();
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
    const owner = getMobileAuthOwner();
    const relayGeneration = getSelfHostedRelayRouteGeneration();
    const isCurrent = () => isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;
    const key = visitKey(userId, deviceId, botId);
    activeVisits.set(key, (activeVisits.get(key) ?? 0) + 1);
    pendingVisits.delete(key);
    emitVisits();
    return () => {
      const remaining = (activeVisits.get(key) ?? 1) - 1;
      if (remaining > 0) {
        activeVisits.set(key, remaining);
        return;
      }
      activeVisits.delete(key);
      pendingVisits.set(key, { leftAtMs: Date.now(), isCurrent });
      emitVisits();
    };
  }, [botId, deviceId, enabled, userId]);
}

export function usePartnerConversationVisitAcknowledgements(input: {
  userId: string;
  rows: readonly HostedRemoteCollectionItem[];
  summaries: ReadonlyMap<string, MobileTeammateTasksSummary> | undefined;
  keyForRow(row: HostedRemoteCollectionItem): string;
}): void {
  const { userId, rows, summaries, keyForRow } = input;
  const version = useSyncExternalStore(subscribeVisits, getVisitVersion, getVisitVersion);
  const { isActive, onResume } = useRemoteSessionStoreVisibility();
  const [settleTick, setSettleTick] = useState(0);
  useEffect(() => {
    const settle = () => { if (pendingVisits.size > 0) setSettleTick(value => value + 1); };
    const stopResume = onResume(settle);
    const stopLoaded = remoteSessionStore.onSessionHistoryPrefetchRequested?.((_deviceId, sessionId) => { if (sessionId === undefined) settle(); });
    return () => { stopResume(); stopLoaded?.(); };
  }, [onResume]);
  useEffect(() => {
    if (!summaries || !userId) return;
    const hasSettleablePendingVisit = () => {
      for (const row of rows) {
        if (row.item.ref.kind !== 'bot') continue;
        const key = visitKey(userId, row.host.deviceId, row.item.ref.id);
        const pending = pendingVisits.get(key);
        if (!pending || !pending.isCurrent()) continue;
        const elapsed = Date.now() - pending.leftAtMs;
        if (elapsed < 0 || elapsed > PARTNER_PENDING_VISIT_TTL_MS) continue;
        const summary = summaries.get(keyForRow(row));
        if (!summary && !remoteSessionStore.hasLoadedDeviceSessions?.(row.host.deviceId)) continue;
        return true;
      }
      return false;
    };
    if (isActive() && hasSettleablePendingVisit() && remoteSessionStore.flushHomeList?.()) {
      setSettleTick(value => value + 1);
      return;
    }
    for (const row of rows) {
      if (row.item.ref.kind !== 'bot') continue;
      const partnerKey = keyForRow(row);
      const summary = summaries.get(partnerKey);
      if (!summary && !remoteSessionStore.hasLoadedDeviceSessions?.(row.host.deviceId)) continue;
      const key = visitKey(userId, row.host.deviceId, row.item.ref.id);
      if (activeVisits.has(key) || (isActive() && takePendingVisit(key))) {
        acknowledgeMobilePartnerTaskDone(userId, partnerKey, summary?.unreadDoneKeys ?? []);
      }
    }
  }, [isActive, keyForRow, settleTick, rows, summaries, userId, version]);
}

export function resetPartnerConversationVisitsForTests(): void {
  activeVisits.clear();
  pendingVisits.clear();
  emitVisits();
}
