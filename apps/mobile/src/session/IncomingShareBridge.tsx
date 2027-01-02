import { resolveResumeSource } from './mobileSessionResume';
import { useEffect, useRef } from 'react';
import { Alert, AppState, Linking, Platform } from 'react-native';
import { useRouter, useSegments } from 'expo-router';

import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { i18n } from '@/i18n';
import {
  currentIncomingShareBatch,
  hydrateIncomingShareLedger,
  receiveIncomingShare,
  useIncomingShareBatch,
  watchIncomingShareAccount,
} from '@/session/incomingShare';

const OPEN_FAILURE_MESSAGE_KEYS = {
  file_too_large: 'composer.incomingShare.openFailedTooLargeMessage',
  no_space: 'composer.incomingShare.openFailedNoSpaceMessage',
  unknown: 'composer.incomingShare.openFailedMessage',
} as const;

export function IncomingShareBridge() {
  const auth = useAuth();
  const router = useRouter();
  const segments = useSegments();
  const batch = useIncomingShareBatch();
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
            while (active && refreshQueued) {
              refreshQueued = false;
              const openFailure = AppState.currentState !== 'background' ? sharing.consumeOpenFileFailureReason() : null;
              if (openFailure) {
                Alert.alert(
                  i18n.t('composer.incomingShare.openFailedTitle'),
                  i18n.t(OPEN_FAILURE_MESSAGE_KEYS[openFailure]),
                );
              }
              try {
                const { cleanupExpiredIncomingShares } = await import('@/session/incomingShareCleanup');
                await cleanupExpiredIncomingShares();
              } catch { }
              if (!active) return;
              try {
                await hydrateIncomingShareLedger?.();
              } catch { }
              if (!active) return;
              const owner = getMobileAuthOwner();
              try {
                await receiveIncomingShare(sharing);
                if (active && owner.accountKey && owner === getMobileAuthOwner()) resolveResumeSource('share', !!currentIncomingShareBatch());
              } catch (error) {
                mobileDebugLog('warn', 'files', 'Incoming share read failed', {
                  message: error instanceof Error ? error.message : String(error),
                });
                if (active) resolveResumeSource('share', false);
              }
            }
          } finally { refreshing = false; }
        })();
      };
      const subscribeNativeUpdates = (listener: () => void): (() => void) => {
        try {
          if (typeof sharing.subscribeIncomingShareUpdates === 'function') {
            return sharing.subscribeIncomingShareUpdates(listener);
          }
        } catch { }
        return () => undefined;
      };
      subscriptions = [
        AppState.addEventListener('change', (state) => { if (state === 'active') refresh(); }),
        Linking.addEventListener('url', ({ url }) => {
          if (/^[a-z][a-z0-9+.-]*:\/\/expo-sharing(?:[/?#]|$)/i.test(url)) refresh();
        }),
        { remove: subscribeNativeUpdates(() => refresh()) },
        { remove: subscribeMobileAuthOwner(() => {
          if (!getMobileAuthOwner().switching && AppState.currentState === 'active') refresh();
        }) },
      ];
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
