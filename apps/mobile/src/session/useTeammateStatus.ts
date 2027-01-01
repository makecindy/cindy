import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { resolveTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { resolveRemoteText } from '@cindy/device-link';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { remoteSessionStore } from './remoteSessionStore';

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_ACTIVITIES: ReadonlyMap<string, string> = new Map();

function readSessionActivityPhase(sessionId: string | null, deviceId?: string): string {
  if (!sessionId) return '';
  return remoteSessionStore.getPendingInteractions(sessionId, deviceId).length
    ? 'needs-interaction'
    : remoteSessionStore.getSessionLiveActivity(sessionId, deviceId)?.phase ?? '';
}

export function useRosterActivities(items: readonly HostedRemoteCollectionItem[]): ReadonlyMap<string, string> {
  const targets = useMemo(() => {
    const byKey = new Map<string, { key: string; sessionId: string | null; deviceId: string }>();
    for (const row of items) {
      const target = row.item.links.find(link => link.rel === 'conversation' && link.target.kind === 'session')?.target;
      byKey.set(row.key, {
        key: row.key,
        sessionId: target?.kind === 'session' ? target.sessionId : null,
        deviceId: row.host.deviceId,
      });
    }
    return [...byKey.values()];
  }, [items]);
  const snapshotRef = useRef<ReadonlyMap<string, string>>(EMPTY_ACTIVITIES);
  const snapshot = useCallback((): ReadonlyMap<string, string> => {
    if (targets.length === 0) {
      snapshotRef.current = EMPTY_ACTIVITIES;
      return EMPTY_ACTIVITIES;
    }
    const previous = snapshotRef.current;
    let changed = previous.size !== targets.length;
    if (!changed) {
      for (const entry of targets) {
        if (!previous.has(entry.key) || previous.get(entry.key) !== readSessionActivityPhase(entry.sessionId, entry.deviceId)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return previous;
    const next = new Map<string, string>();
    for (const entry of targets) {
      next.set(entry.key, readSessionActivityPhase(entry.sessionId, entry.deviceId));
    }
    snapshotRef.current = next;
    return next;
  }, [targets]);
  const hasSessionTarget = targets.some(entry => entry.sessionId !== null);
  const subscribe = hasSessionTarget ? remoteSessionStore.subscribeHomeStatus : NOOP_SUBSCRIBE;
  return useSyncExternalStore(subscribe, snapshot);
}

export function teammateAttention(row: HostedRemoteCollectionItem, online: boolean,
  activities: ReadonlyMap<string, string>, language: string) {
  const display = row.item.display;
  const attention = display.status?.tone === 'warning' || display.status?.tone === 'critical'
    ? resolveRemoteText(display.status.label, language) : '';
  const waiting = resolveTeammateStatus({ online, working: !!display.generation, failed: !!attention,
    activities: [display.teammateActivity, { phase: activities.get(row.key) ?? '' }] }) === 'awaiting';
  return { attention, waiting };
}

export function useTeammateStatus(input: Parameters<typeof resolveTeammateStatus>[0] & {
  sessionId?: string | null; deviceId?: string;
}): TeammateStatus {
  const { sessionId, deviceId } = input;
  const snapshot = useCallback(() => readSessionActivityPhase(sessionId ?? null, deviceId), [sessionId, deviceId]);
  const subscribe = sessionId ? remoteSessionStore.subscribeHomeStatus : NOOP_SUBSCRIBE;
  const phase = useSyncExternalStore(subscribe, snapshot);
  return resolveTeammateStatus({ ...input, activities: [...(input.activities ?? []), ...(phase ? [{ phase }] : [])] });
}
