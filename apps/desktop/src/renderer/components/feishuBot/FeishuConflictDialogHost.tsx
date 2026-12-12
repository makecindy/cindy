import { useCallback, useEffect, useState } from 'react';

import { FeishuConflictDialog } from './FeishuConflictDialog';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';

const OPEN_PLATFORM_URLS = {
  feishu: 'https://open.feishu.cn/app?lang=zh-CN',
  lark: 'https://open.larksuite.com/app',
} as const;

export function FeishuConflictDialogHost() {
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  const [open, setOpen] = useState(false);
  const [appId, setAppId] = useState<string | null>(null);
  const [service, setService] = useState<'feishu' | 'lark'>('feishu');

  useEffect(() => {
    const unsub = window.electronAPI.feishuBot.onConflict((payload) => {
      setAppId(payload.appId);
      setService('feishu');
      void window.electronAPI.feishuBot
        .getState()
        .then((state) => setService(state.service ?? 'feishu'))
        .catch(() => undefined)
        .finally(() => setOpen(true));
    });
    return unsub;
  }, []);

  const handleDismiss = useCallback(() => {
    setOpen(false);
  }, []);

  const handleCreateOwnApp = useCallback(() => {
    setOpen(false);
    window.electronAPI.openExternal?.(OPEN_PLATFORM_URLS[service]);
  }, [service]);

  return (
    <FeishuConflictDialog
      open={open && !legalTermsGateBlocking}
      appId={appId}
      service={service}
      onDismiss={handleDismiss}
      onCreateOwnApp={handleCreateOwnApp}
    />
  );
}
