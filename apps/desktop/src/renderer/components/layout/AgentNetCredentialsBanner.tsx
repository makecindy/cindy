import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TriangleAlert, X } from 'lucide-react';

import { useAuth } from '@/contexts/AuthContext';
import { Tip } from '@/components/ui/tooltip';
import { AgentNetCredentialsRecoveryDialog } from '@/features/remote-connection-v2/AgentNetCredentialsRecoveryDialog';
import { useRemoteConnectionV2 } from '@/features/remote-connection-v2/useRemoteConnectionV2';

let dismissedInProcess = false;

export function __resetAgentNetCredentialsBannerDismissForTest(): void {
  dismissedInProcess = false;
}

export function AgentNetCredentialsBanner() {
  const { t } = useTranslation();
  const { credentialStoreUnavailable } = useAuth();
  const {
    onlyEncrypted,
    localCredentialsUnreadable,
    resetUnreadableCredentials,
  } = useRemoteConnectionV2();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [, setDismissTick] = useState(0);

  useEffect(() => {
    if (!localCredentialsUnreadable) dismissedInProcess = false;
  }, [localCredentialsUnreadable]);

  if (credentialStoreUnavailable || !localCredentialsUnreadable || dismissedInProcess) {
    return null;
  }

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
          {t(
            localCredentialsUnreadable.identityMismatch
              ? 'settings.remoteControl.v2.unreadableCredentials.bannerMessageIdentityMismatch'
              : onlyEncrypted
                ? 'settings.remoteControl.v2.unreadableCredentials.bannerMessageOnlyEncrypted'
                : 'settings.remoteControl.v2.unreadableCredentials.bannerMessage',
          )}
        </span>
        <button
          type="button"
          onClick={() => setDialogOpen(true)}
          className="shrink-0 rounded-full text-xs underline underline-offset-2 text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          {t('settings.remoteControl.v2.unreadableCredentials.bannerAction')}
        </button>
        <Tip text={t('settings.remoteControl.v2.unreadableCredentials.bannerDismiss')}>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label={t('settings.remoteControl.v2.unreadableCredentials.bannerDismiss')}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </Tip>
      </div>
      <AgentNetCredentialsRecoveryDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onlyEncrypted={onlyEncrypted}
        identityMismatch={localCredentialsUnreadable.identityMismatch === true}
        onConfirmReset={resetUnreadableCredentials}
      />
    </>
  );
}
