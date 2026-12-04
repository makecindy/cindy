import { resolveResumeSource } from './mobileSessionResume';
import { useEffect, useRef } from 'react';
import { AppState, Linking, Platform } from 'react-native';
import { useRouter, useSegments } from 'expo-router';

import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  currentIncomingShareBatch,
  expireStaleIncomingShare,
  receiveIncomingShare,
  useIncomingShareBatch,
  watchIncomingShareAccount,
} from '@/session/incomingShare';
import { markIncomingSharePresented } from '@/session/incomingSharePresented';

/**
 * 根级系统分享桥（iOS Share Extension / Android 分享入口）：未登录时先保留原生槽位；
 * 登录、路由都就绪后再选择任务或伙伴。目标编辑器领取成功后才清除原生 payload。
 */
export function IncomingShareBridge() {
  const auth = useAuth();
  const router = useRouter();
  const segments = useSegments();
  const batch = useIncomingShareBatch();
  const presentedBatchIds = useRef(new Set<string>());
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
              const owner = getMobileAuthOwner();
              try {
                // Only a share that was already shown to the user can expire;
                // a snapshot waiting for sign-in is never touched here.
                await expireStaleIncomingShare(sharing);
              } catch { /* Keep it available; the next foreground retries. */ }
              if (!active) return;
              try {
                await receiveIncomingShare(sharing);
                if (active && owner.accountKey && owner === getMobileAuthOwner()) resolveResumeSource('share', !!currentIncomingShareBatch());
              } catch { if (active) resolveResumeSource('share', true); }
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
    }).catch(() => { if (active) resolveResumeSource('share', true); });
    return () => {
      active = false;
      stopWatchingAccount?.();
      subscriptions.forEach((subscription) => subscription.remove());
    };
  }, []);

  useEffect(() => {
    if (!batch) {
      presentedBatchIds.current.clear();
      return;
    }
    resolveResumeSource('share', true);
    if (
      !auth.initialized
      || !auth.isAuthenticated
      || segments[0] === '(auth)'
      || segments[0] === 'add-account'
      || !!batch.destination
      || presentedBatchIds.current.has(batch.id)
    ) {
      return;
    }
    if (segments.join('/') === 'incoming-share') {
      presentedBatchIds.current.add(batch.id);
      void markIncomingSharePresented(batch.id);
      return;
    }
    // A storage error leaves the batch pending. Let the user leave the error
    // screen and return to retry instead of repeatedly forcing it back open.
    presentedBatchIds.current.add(batch.id);
    void markIncomingSharePresented(batch.id);
    router.navigate('/incoming-share');
  }, [auth.initialized, auth.isAuthenticated, batch, router, segments]);

  return null;
}
