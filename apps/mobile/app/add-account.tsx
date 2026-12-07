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
    // 新的外部扫码在当前页覆盖旧流时，解除上一次取消的防抖锁。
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
      // Android 系统返回键可以直接移除路由。取消动作必须从卸载路径兜底，
      // 让验证码校验、账号选择等迟到结果在提交前失效；不在此处盲清
      // qrAddAccountSession，以免 <Stack key={accountGeneration}> 重建时冲掉扫码来源。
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
            // 如果取消在途时又有新扫码深链接管，不得关闭新扫码页或清除新会话标记。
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
