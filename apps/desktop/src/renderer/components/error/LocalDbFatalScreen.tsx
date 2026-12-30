import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useUpdateStatus } from '@/hooks/useUpdateStatus';
import { DownloadMeter } from '@/components/ui/download-meter';
import { localDbFatalDetailsText } from '../../../shared/localDbFatalDetails';
import { resolveLocalDbFatalView } from './localDbFatalView';
import { useBetaRollback } from '@/components/beta-recovery/BetaRecovery';

export function LocalDbFatalScreen({
  code,
  message,
  onBackToLogin,
  onRetry,
  retryInPlace = false,
}: {
  code?: string;
  message?: string;
  onBackToLogin?: () => void;
  onRetry?: () => void;
  retryInPlace?: boolean;
}) {
  const { t } = useTranslation();
  const { status, progress, download } = useUpdateStatus();
  const [installing, setInstalling] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const view = resolveLocalDbFatalView(status, code, retryInPlace);
  const rollback = useBetaRollback(installing);

  const handleConfirm = () => {
    if (view === 'retry-local-db' || view === 'runtime-corrupt') {
      onRetry?.();
      return;
    }
    if (view === 'init-failed' || view === 'corrupt') {
      if (retryInPlace && onRetry) {
        onRetry();
        return;
      }
      window.location.reload();
      return;
    }
    if (view === 'install-update') {
      if (installing) return;
      setInstalling(true);
      const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
      window.electronAPI.relaunchToUpdate(theme);
      return;
    }
    if (view === 'no-update') {
      void window.electronAPI.checkForUpdate().catch(() => {});
    }
  };

  const title =
    view === 'runtime-corrupt'
      ? t('localDbFatal.runtimeCorrupt.title')
      : view === 'retry-local-db'
      ? t('localDbFatal.schemaLease.title')
      : view === 'corrupt'
        ? t('localDbFatal.corrupt.title')
        : view === 'init-failed'
          ? t('localDbFatal.initFailed.title')
          : view === 'no-update'
            ? t('localDbFatal.noUpdate.title')
            : t('localDbFatal.updateReady.title');
  const description =
    view === 'runtime-corrupt'
      ? t('localDbFatal.runtimeCorrupt.description')
      : view === 'retry-local-db'
      ? (message ?? t('localDbFatal.schemaLease.lock-unreadable'))
      : view === 'corrupt'
        ? t('localDbFatal.corrupt.description')
        : view === 'init-failed'
          ? t('localDbFatal.initFailed.description')
          : view === 'install-update'
            ? t('localDbFatal.updateReady.description')
            : view === 'preparing-update'
              ? t('localDbFatal.preparing.description')
              : t('localDbFatal.noUpdate.description');
  const confirmText =
    view === 'retry-local-db' || view === 'runtime-corrupt'
      ? t('localDbFatal.schemaLease.retry')
      : view === 'init-failed' || view === 'corrupt'
        ? t('localDbFatal.initFailed.retry')
      : view === 'install-update'
        ? t('localDbFatal.updateReady.confirm')
        : t('localDbFatal.noUpdate.checkUpdate');

  return (
    <div
      className="fixed inset-0 z-fullscreen"
      style={{ background: 'var(--surface)', WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title={title}
        description={description}
        showCancel={onBackToLogin !== undefined}
        cancelText={t('localDbGate.backToLogin')}
        onCancel={onBackToLogin}
        autoFocusConfirm
        confirmDisabled={rollback.busy}
        loading={(installing && view === 'install-update') || view === 'preparing-update'}
        confirmText={confirmText}
        onConfirm={handleConfirm}
        content={
          <>
            {view === 'preparing-update' && download ? (
              <DownloadMeter label={t('downloadProgress.phase.downloading')} progress={download} />
            ) : (
              view === 'preparing-update' &&
              typeof progress === 'number' && (
                <p className="text-13 text-[var(--confirm-desc)]">
                  {t('localDbFatal.preparing.progress', { progress: Math.round(progress) })}
                </p>
              )
            )}
            <div className="flex flex-wrap items-center gap-2">
              {(view === 'corrupt' || view === 'runtime-corrupt' || view === 'init-failed') && (message || code) && (
                <Button
                  variant="secondary"
                  size="sm"
                  style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                  onClick={() => {
                    const text = localDbFatalDetailsText({ code, message });
                    void window.electronAPI.copyTextToClipboard({ text }).then(() => setCopyFailed(false)).catch(() => setCopyFailed(true));
                  }}
                >
                  {t('localDbFatal.corrupt.copy')}
                </Button>
              )}
              {rollback.entry}
            </div>
            {(message || code) && (
              <details className="mt-1 w-full" open={copyFailed || undefined}>
                <summary className="cursor-pointer text-12 text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-secondary)]">
                  {t('localDbFatal.details')}
                </summary>
                <pre className="mt-2 max-h-40 select-text overflow-auto rounded-lg bg-[var(--surface-chip)] p-3 font-mono text-11 leading-relaxed whitespace-pre-wrap break-all text-[var(--text-secondary)]">
                  {localDbFatalDetailsText({ code, message })}
                </pre>
              </details>
            )}
          </>
        }
      />
      {rollback.dialog}
    </div>
  );
}
