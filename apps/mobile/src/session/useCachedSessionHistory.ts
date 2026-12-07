import { useEffect, useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { hasCachedSessionMessages, replaceCachedSessionMessages } from './mobileSessionMessageCache';
import { clearHistoryDisk, hasHistoryDisk, historyDiskAuthority, peekHistoryDiskCached } from './remoteHistoryDiskCache';
import { clearRemoteHistoryViews, findRemoteHistoryView } from './remoteHistoryViews';

/**
 * Locally cached history for an exact (account, deviceId, sessionId) tuple lets
 * a previously opened task mount its chat surface immediately while metadata
 * verification runs in the background. Never grants dispatch or file-route access.
 */
export function useCachedSessionHistory(deviceId: string, sessionId: string, enabled = true): boolean {
  const { user, accountGeneration } = useAuth();
  const owner = getMobileAuthOwner();
  const revoked = useRevokedDevices();
  const userId = user?.id ?? '';
  const eligible = enabled && !!userId && isMobileAuthOwnerCurrent(owner)
    && owner.accountId === userId && !!deviceId && !!sessionId && !revoked.has(deviceId);
  const scope = eligible ? JSON.stringify([accountGeneration, userId, deviceId, sessionId]) : '';
  const syncCached = eligible && (
    findRemoteHistoryView(deviceId, sessionId)?.getSnapshot().ready === true
    || peekHistoryDiskCached(historyDiskAuthority(deviceId, sessionId))
  );
  const [diskHitScope, setDiskHitScope] = useState<string | null>(null);

  useEffect(() => {
    if (!eligible || !scope || syncCached) return;
    let cancelled = false;
    const authority = historyDiskAuthority(deviceId, sessionId);
    void (async () => {
      const inHistoryDisk = await hasHistoryDisk(authority);
      if (cancelled || !authority.current()) return;
      if (inHistoryDisk) {
        setDiskHitScope(scope);
        return;
      }
      const inMessageCache = await hasCachedSessionMessages(deviceId, sessionId);
      if (cancelled || !authority.current()) return;
      if (inMessageCache) setDiskHitScope(scope);
    })();
    return () => { cancelled = true; };
  }, [eligible, scope, syncCached, deviceId, sessionId]);

  return eligible && (syncCached || diskHitScope === scope);
}

/** Drop local cached history for a task that remote verification denied, deleted, or hid. */
export function forgetCachedSessionHistory(deviceId: string, sessionId: string): void {
  if (!deviceId || !sessionId) return;
  clearRemoteHistoryViews(deviceId, sessionId);
  void clearHistoryDisk(deviceId, sessionId);
  void replaceCachedSessionMessages(deviceId, sessionId, []);
}
