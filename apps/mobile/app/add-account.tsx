import { useEffect, useRef } from 'react';
import { useRouter } from 'expo-router';

import { useAuth } from '@/auth/AuthContext';
import {
  clearQrAddAccountSession,
  getQrAddAccountSessionId,
  useQrAddAccountSessionId,
} from '@/auth/qrLoginIntent';
import { goBackGuarded } from '@/utils/backGuard';
import { dismissStackToRoot } from '@/utils/navigationReset';
import { LoginScreen } from './(auth)/login';

export default function AddAccountScreen() {
  const auth = useAuth();
  const router = useRouter();
  const flowFinishedRef = useRef(false);
  const closeStartedRef = useRef(false);
  const qrSessionId = useQrAddAccountSessionId();
  const fromQr = qrSessionId > 0;

  useEffect(() => {
    closeStartedRef.current = false;
  }, [qrSessionId]);

  useEffect(() => {
    if (auth.loginState?.step !== 'completed') return;
    flowFinishedRef.current = true;
    const isFromQr = getQrAddAccountSessionId() > 0;
    clearQrAddAccountSession();
    if (isFromQr) dismissStackToRoot(router);
    router.replace(isFromQr ? '/' : '/devices');
  }, [auth.loginState?.step, router]);

  useEffect(
    () => () => {
      if (flowFinishedRef.current || closeStartedRef.current) return;
      void auth.cancelAddAccount().catch(() => undefined);
    },
    [auth.cancelAddAccount],
  );

  return (
    <LoginScreen
      additionalAccount
      closeOnQrCancel={fromQr}
      onClose={() => {
        if (closeStartedRef.current) return;
        closeStartedRef.current = true;
        const closingQrSessionId = getQrAddAccountSessionId();
        const isFromQr = closingQrSessionId > 0;
        void auth.cancelAddAccount().then(
          () => {
            if (getQrAddAccountSessionId() !== closingQrSessionId) {
              closeStartedRef.current = false;
              return;
            }
            clearQrAddAccountSession(closingQrSessionId);
            if (isFromQr) goBackGuarded(router);
            else router.replace('/devices');
          },
          () => { closeStartedRef.current = false; },
        );
      }}
    />
  );
}
