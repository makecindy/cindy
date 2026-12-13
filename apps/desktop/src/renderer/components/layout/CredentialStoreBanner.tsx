import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TriangleAlert, X } from 'lucide-react';

import { useAuth } from '@/contexts/AuthContext';
import { CredentialStoreHelpDialog } from '@/components/auth/CredentialStoreHelpDialog';
import { Tip } from '@/components/ui/tooltip';

let dismissedInProcess = false;

export function __resetCredentialStoreBannerDismissForTest(): void {
  dismissedInProcess = false;
}

export function CredentialStoreBanner() {
  const { t } = useTranslation();
  const { credentialStoreUnavailable } = useAuth();
  const [helpOpen, setHelpOpen] = useState(false);
  const [, setDismissTick] = useState(0);

  useEffect(() => {
    if (!credentialStoreUnavailable) dismissedInProcess = false;
  }, [credentialStoreUnavailable]);

  if (!credentialStoreUnavailable || dismissedInProcess) return null;

  const handleDismiss = () => {
    dismissedInProcess = true;
    setDismissTick((n) => n + 1);
  };

  return (
    <>
      <div
        role="alert"
        className="flex shrink-0 select-none items-center gap-2 border-b border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-4 py-2"
      >
        <TriangleAlert
          className="h-4 w-4 shrink-0 text-[var(--warning-fg)]"
          strokeWidth={2}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-primary)]">
          {t('credentialStore.banner.message')}
        </span>
        <button
          type="button"
          onClick={() => setHelpOpen(true)}
          className="shrink-0 rounded-full text-xs underline underline-offset-2 text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          {t('credentialStore.banner.viewHelp')}
        </button>
        <Tip text={t('credentialStore.banner.dismiss')}>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label={t('credentialStore.banner.dismiss')}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </Tip>
      </div>
      <CredentialStoreHelpDialog open={helpOpen} onOpenChange={setHelpOpen} />
    </>
  );
}
