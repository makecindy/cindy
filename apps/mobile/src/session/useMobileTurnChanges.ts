import { useCallback, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { GIT_REVIEW_REMOTE_OP_CHANNEL, isScopedPeer } from '@cindy/device-link';
import { isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { subscribeRemoteTurnChangesUpdated } from '@/device-link/DeviceLinkContext';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { decodeGzipBase64TextBounded } from '@/utils/gzipBase64';
import { parseMobileTurnChanges, type MobileTurnChanges } from './mobileTurnChanges';

const EMPTY: readonly MobileTurnChanges[] = [];

export function useMobileTurnChanges({
  deviceId, sessionId, owner, syncKey, enabled, invoke,
}: {
  deviceId: string;
  sessionId: string;
  owner: MobileAuthOwnerGeneration;
  syncKey: string | null;
  enabled: boolean;
  invoke: RemoteInvoke;
}): readonly MobileTurnChanges[] {
  const [snapshot, setSnapshot] = useState<{
    key: string;
    summaries: readonly MobileTurnChanges[];
  }>();
  const key = enabled && owner.accountKey && !isScopedPeer(deviceId)
    ? JSON.stringify([owner.accountKey, owner.generation, deviceId, sessionId]) : null;

  useFocusEffect(useCallback(() => {
    if (!key || !syncKey) return;
    let active = true;
    let history: readonly MobileTurnChanges[] | null = null;
    const updates = new Map<string, MobileTurnChanges>();
    const current = () => active && isMobileAuthOwnerCurrent(owner);
    const publish = () => {
      if (!current()) return;
      setSnapshot((previous) => {
        const base = history ?? (previous?.key === key ? previous.summaries : EMPTY);
        const merged = new Map(base.map((summary) => [summary.id, summary]));
        for (const [id, summary] of updates) merged.set(id, summary);
        return { key, summaries: [...merged.values()] };
      });
    };
    const listen = (source: string, payload: unknown) => {
      if (!current() || source !== deviceId || !payload || typeof payload !== 'object') return;
      const pushed = payload as { sessionId?: unknown; summary?: unknown };
      if (pushed.sessionId !== sessionId) return;
      const summary = parseMobileTurnChanges(pushed.summary, sessionId);
      if (summary) {
        updates.set(summary.id, summary);
        publish();
      }
    };
    const unsubscribe = subscribeRemoteTurnChangesUpdated(listen);
    void invoke<{ ok?: boolean; result?: unknown; resultGz?: string }>(
      deviceId, GIT_REVIEW_REMOTE_OP_CHANNEL, [{ op: 'turn-list', payload: { sessionId } }],
    ).then((response) => {
      if (!current() || !response?.ok) return;
      const result = typeof response.resultGz === 'string'
        ? JSON.parse(decodeGzipBase64TextBounded(response.resultGz, 16 * 1024 * 1024)) as unknown
        : response.result;
      if (!Array.isArray(result)) return;
      history = result.flatMap((value: unknown) => {
        const summary = parseMobileTurnChanges(value, sessionId);
        return summary ? [summary] : [];
      });
      publish();
    }).catch(() => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, [deviceId, invoke, key, owner, sessionId, syncKey]));

  return key && snapshot?.key === key ? snapshot.summaries : EMPTY;
}
