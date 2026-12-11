import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { hostProfileHoldI18nKey } from '@/utils/ipcError';
import { LoginPage } from './LoginPage';

interface AddAccountLocationState {
  returnTo?: string;
}

export function AddAccountLoginPage() {
  const { loginState, beginAddAccount, cancelAddAccount } = useAuth();
  const { reportLocalDbGate } = useAppShellCover();
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();
  const initializedRef = useRef(false);
  const flowFinishedRef = useRef(false);
  const closeStartedRef = useRef(false);
  const [flowInitialized, setFlowInitialized] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const returnTo = (location.state as AddAccountLocationState | null)?.returnTo ?? '/cc-agent';

  useEffect(() => {
    if (!initializing) return;
    const progressToast = toast.loading(t('sidebar.accountSwitcher.adding'));
    return () => toast.dismiss(progressToast);
  }, [initializing, t]);

  useEffect(() => {
    reportLocalDbGate('ready');
    return () => reportLocalDbGate('pending');
  }, [reportLocalDbGate]);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;
    void beginAddAccount()
      .then(() => setFlowInitialized(true))
      .catch((error) => {
        const holdKey = hostProfileHoldI18nKey(error);
        toast.error(t(holdKey ?? 'sidebar.accountSwitcher.startFailed'));
        navigate(returnTo, { replace: true });
      })
      .finally(() => setInitializing(false));
  }, [beginAddAccount, navigate, returnTo, t]);

  useEffect(() => {
    if (!flowInitialized || loginState?.step !== 'completed') return;
    flowFinishedRef.current = true;
    navigate(returnTo, { replace: true });
  }, [flowInitialized, loginState?.step, navigate, returnTo]);

  useEffect(
    () => () => {
      if (flowFinishedRef.current || closeStartedRef.current) return;
      void cancelAddAccount();
    },
    [cancelAddAccount],
  );

  const cancel = async () => {
    closeStartedRef.current = true;
    try {
      await cancelAddAccount();
    } finally {
      navigate(returnTo, { replace: true });
    }
  };

  return <LoginPage intent="add-account" onClose={() => void cancel()} />;
}
