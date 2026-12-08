import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DiagnosticUploadButton } from '@/components/log-support/DiagnosticUploadButton';

export function CredentialStoreHelpDialog({
  open,
  onOpenChange,
  reason = 'credentials',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reason?: 'credentials' | 'rate-limit' | 'subagent-boundary';
}) {
  const { t } = useTranslation();
  const [logsFailed, setLogsFailed] = useState(false);
  const [subagentDirFailed, setSubagentDirFailed] = useState(false);
  const platform = window.electronAPI?.platform;

  useEffect(() => {
    if (!open) {
      setLogsFailed(false);
      setSubagentDirFailed(false);
    }
  }, [open]);

  const openLogs = async () => {
    try {
      const result = await window.electronAPI.openLogsDir();
      setLogsFailed(!result.success);
    } catch {
      setLogsFailed(true);
    }
  };

  const openSubagentRuns = async () => {
    try {
      const opener = window.electronAPI?.openSubagentRunsDir;
      if (!opener) {
        setSubagentDirFailed(true);
        return;
      }
      const result = await opener();
      setSubagentDirFailed(!result.success);
    } catch {
      setSubagentDirFailed(true);
    }
  };

  const rateLimited = reason === 'rate-limit';
  const subagentBoundary = reason === 'subagent-boundary';
  const steps = rateLimited
    ? [t('login.rateLimit.guidance'), t('login.rateLimit.support')]
    : subagentBoundary
      ? [
          t('login.subagentBoundary.stepRetry'),
          t('login.subagentBoundary.stepBackup'),
          t('login.subagentBoundary.stepSupport'),
        ]
      : [
          ...(platform === 'darwin' ? [t('credentialStore.dialog.stepMacKeychain')] : []),
          ...(platform === 'linux' ? [t('credentialStore.dialog.stepLinuxKeyring')] : []),
          t(
            platform === 'darwin'
              ? 'credentialStore.dialog.stepRestartMac'
              : 'credentialStore.dialog.stepRestart',
          ),
          t('credentialStore.dialog.stepSupport'),
        ];

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t(
        rateLimited
          ? 'login.errors.RATE_LIMITED'
          : subagentBoundary
            ? 'login.subagentBoundary.title'
            : 'credentialStore.dialog.title',
      )}
      description={t(
        rateLimited
          ? 'login.rateLimit.intro'
          : subagentBoundary
            ? 'login.subagentBoundary.intro'
            : 'credentialStore.dialog.intro',
      )}
      contentSelectable
      content={
        <div className="space-y-3 text-13 leading-relaxed text-[var(--confirm-desc)]">
          <ol className="list-decimal space-y-2 pl-5">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          {subagentBoundary && <p>{t('login.subagentBoundary.preserveData')}</p>}
          {!rateLimited && !subagentBoundary && <p>{t('credentialStore.dialog.preserveData')}</p>}
          <p className="break-words">
            {rateLimited
              ? 'RATE_LIMITED'
              : subagentBoundary
                ? 'SUBAGENT_BOUNDARY_BLOCKED'
                : 'CREDENTIAL_STORE_UNAVAILABLE'}
          </p>
          {subagentDirFailed && <p role="alert">{t('login.subagentBoundary.openDirFailed')}</p>}
          {logsFailed && <p role="alert">{t('credentialStore.dialog.logsFailed')}</p>}
          <DiagnosticUploadButton palette="confirmation" />
        </div>
      }
      confirmText={t('credentialStore.dialog.confirm')}
      showCancel={false}
      onConfirm={() => onOpenChange(false)}
      tertiaryText={t(
        subagentBoundary ? 'login.subagentBoundary.openDir' : 'credentialStore.dialog.openLogs',
      )}
      onTertiary={() => void (subagentBoundary ? openSubagentRuns() : openLogs())}
    />
  );
}
