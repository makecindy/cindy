import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { AgentNetCredentialResetOutcome } from '../../../shared/selfHostedRelay';

export function AgentNetCredentialsRecoveryDialog({
  open,
  onOpenChange,
  onlyEncrypted = false,
  identityMismatch = false,
  onConfirmReset,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onlyEncrypted?: boolean;
  identityMismatch?: boolean;
  onConfirmReset: () => Promise<AgentNetCredentialResetOutcome | void>;
}) {
  const { t } = useTranslation();
  const [resetting, setResetting] = useState(false);
  const [logsFailed, setLogsFailed] = useState(false);

  useEffect(() => {
    if (!open) {
      setLogsFailed(false);
    }
  }, [open]);

  const handleOpenLogs = async () => {
    try {
      const opener = window.electronAPI?.openLogsDir;
      if (!opener) {
        setLogsFailed(true);
        return;
      }
      const result = await opener();
      setLogsFailed(!result.success);
    } catch {
      setLogsFailed(true);
    }
  };

  const handleConfirm = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      const outcome = await onConfirmReset();
      onOpenChange(false);
      if (outcome === 'requires-approval') {
        toast.warning(t('settings.remoteControl.v2.refusedRejoinRequiresRemoval'));
      } else {
        toast.success(t('settings.remoteControl.v2.unreadableCredentials.resetDone'));
      }
    } catch (error) {
      const code = extractIpcError(error)?.code;
      toast.error(
        t(
          code === 'CREDENTIAL_STORAGE_UNAVAILABLE'
            ? 'settings.remoteControl.relay.errors.SECURE_STORAGE_UNAVAILABLE'
            : 'settings.remoteControl.v2.unreadableCredentials.resetFailed',
        ),
      );
    } finally {
      setResetting(false);
    }
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('settings.remoteControl.v2.unreadableCredentials.dialogTitle')}
      description={t(
        identityMismatch
          ? 'settings.remoteControl.v2.unreadableCredentials.dialogIntroIdentityMismatch'
          : 'settings.remoteControl.v2.unreadableCredentials.dialogIntro',
      )}
      contentSelectable
      content={
        <div className="space-y-3 text-13 leading-relaxed text-[var(--confirm-desc)]">
          <ul className="flex list-disc flex-col gap-1.5 pl-5">
            <li>
              {t(
                identityMismatch
                  ? 'settings.remoteControl.v2.unreadableCredentials.dialogStepBackupIdentityMismatch'
                  : 'settings.remoteControl.v2.unreadableCredentials.dialogStepBackup',
              )}
            </li>
            <li>{t('settings.remoteControl.v2.unreadableCredentials.dialogStepRegenerate')}</li>
            <li>{t('settings.remoteControl.v2.unreadableCredentials.dialogStepReshare')}</li>
          </ul>
          {onlyEncrypted ? (
            <p>{t('settings.remoteControl.v2.unreadableCredentials.dialogOnlyEncryptedNote')}</p>
          ) : null}
          {logsFailed ? <p role="alert">{t('credentialStore.dialog.logsFailed')}</p> : null}
        </div>
      }
      confirmText={t(
        resetting
          ? 'settings.remoteControl.v2.unreadableCredentials.resetting'
          : 'settings.remoteControl.v2.unreadableCredentials.confirmAction',
      )}
      loading={resetting}
      confirmDisabled={resetting}
      onConfirm={() => void handleConfirm()}
      tertiaryText={t('credentialStore.dialog.openLogs')}
      onTertiary={() => void handleOpenLogs()}
    />
  );
}
