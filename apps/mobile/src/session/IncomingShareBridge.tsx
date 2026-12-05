import { resolveResumeSource } from './mobileSessionResume';
import { useEffect, useRef } from 'react';
import { AppState, Linking, Platform } from 'react-native';
import { useRouter, useSegments } from 'expo-router';

import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import {
  currentIncomingShareBatch,
  hydrateIncomingShareLedger,
  receiveIncomingShare,
  useIncomingShareBatch,
  watchIncomingShareAccount,
} from '@/session/incomingShare';

/**
 * 根级系统分享桥（iOS Share Extension / Android 分享入口）：未登录时先保留原生槽位；
 * 登录、路由都就绪后再选择任务或伙伴。目标编辑器领取成功后才清除原生 payload。
 */
export function IncomingShareBridge() {
  const auth = useAuth();
  const router = useRouter();
  const segments = useSegments();
  const batch = useIncomingShareBatch();
  // Each staged batch owns a fresh stageToken even if a legacy binary repeats
  // identical content; removing an item or restoring auth keeps that token.
  const presentedTokens = useRef(new WeakSet<object>());
  const presentedIds = useRef(new Set<string>());
  useEffect(() => {
    if (Platform.OS !== 'ios' && Platform.OS !== 'android') { resolveResumeSource('share', false); return; }
    let active = true;
    const initialOwner = getMobileAuthOwner();
    let stopWatchingAccount: (() => void) | undefined;
    let subscriptions: Array<{ remove(): void }> = [];
    void import('@/session/incomingShareNative').then((sharing) => {
      if (!active) return;
      stopWatchingAccount = watchIncomingShareAccount(sharing, initialOwner);
      let refreshing = false;
      let refreshQueued = false;
      const refresh = () => {
        refreshQueued = true;
        if (refreshing) return;
        refreshing = true;
        void (async () => {
          try {
            // Foreground and URL are notifications of the same native inbox.
            // Serialize them; neither event can reset a user's chosen target.
            while (active && refreshQueued) {
              refreshQueued = false;
              try {
                const { cleanupExpiredIncomingShares } = await import('@/session/incomingShareCleanup');
                await cleanupExpiredIncomingShares();
              } catch { /* Older binaries may not expose the shared container. */ }
              if (!active) return;
              try {
                await hydrateIncomingShareLedger?.();
              } catch { /* Keep in-memory ledger active if storage is unavailable. */ }
              if (!active) return;
              const owner = getMobileAuthOwner();
              try {
                await receiveIncomingShare(sharing);
                if (active && owner.accountKey && owner === getMobileAuthOwner()) resolveResumeSource('share', !!currentIncomingShareBatch());
              } catch (error) {
                mobileDebugLog('warn', 'files', 'Incoming share read failed', {
                  message: error instanceof Error ? error.message : String(error),
                });
                // A broken share read must not permanently block cold-start session resume.
                if (active) resolveResumeSource('share', false);
              }
            }
          } finally { refreshing = false; }
        })();
      };
      subscriptions = [
        AppState.addEventListener('change', (state) => { if (state === 'active') refresh(); }),
        Linking.addEventListener('url', ({ url }) => {
          if (/^[a-z][a-z0-9+.-]*:\/\/expo-sharing(?:[/?#]|$)/i.test(url)) refresh();
        }),
        { remove: subscribeMobileAuthOwner(() => {
          if (!getMobileAuthOwner().switching && AppState.currentState === 'active') refresh();
        }) },
      ];
      // A push or background fetch can launch the app straight into the background, where iOS
      // suspends it within seconds. The native read holds a file lock in the App Group while it
      // waits on the shared preferences, and being suspended with that lock held ends the
      // process (0xdead10cc). The 'active' listener above picks the inbox up on first foreground.
      if (AppState.currentState !== 'background') refresh();
    }).catch(() => { if (active) resolveResumeSource('share', false); });
    return () => {
      active = false;
      stopWatchingAccount?.();
      subscriptions.forEach((subscription) => subscription.remove());
    };
  }, []);

  useEffect(() => {
    if (!batch) {
      presentedIds.current.clear();
      return;
    }
    resolveResumeSource('share', true);
    const alreadyPresented = batch.stageToken
      ? presentedTokens.current.has(batch.stageToken)
      : presentedIds.current.has(batch.id);
    if (
      !auth.initialized
      || !auth.isAuthenticated
      || segments[0] === '(auth)'
      || segments[0] === 'add-account'
      || !!batch.destination
      || alreadyPresented
    ) {
      return;
    }
    if (batch.stageToken) presentedTokens.current.add(batch.stageToken);
    else presentedIds.current.add(batch.id);
    if (segments.join('/') !== 'incoming-share') router.navigate('/incoming-share');
  }, [auth.initialized, auth.isAuthenticated, batch, router, segments]);

  return null;
}
