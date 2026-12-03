import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, Pause, Play, Trash2, Upload, X } from 'lucide-react';
import type { DownloadProgress, DownloadProgressPhase } from '../../../shared/downloadProgress';
import type { DesktopFileTransferRecord } from '../../../shared/resumableFileTransfer';
import { Button } from '@/components/ui/button';
import { DownloadMeter } from '@/components/ui/download-meter';

function toDownloadProgress(record: DesktopFileTransferRecord): DownloadProgress {
  const phaseMap: Record<DesktopFileTransferRecord['state'], DownloadProgressPhase> = {
    pending: 'preparing',
    active: 'downloading',
    paused: 'paused',
    verifying: 'verifying',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'cancelled',
  };
  const percent =
    record.size > 0
      ? Math.min(100, (record.transferredBytes / record.size) * 100)
      : record.state === 'completed'
        ? 100
        : 0;
  return {
    phase: phaseMap[record.state],
    loaded: record.transferredBytes,
    total: record.size,
    percent,
    speedBps: record.speedBps,
    etaSeconds: record.etaSeconds,
  };
}

export interface FileTransferPanelProps {
  peerDeviceId: string;
  disabled?: boolean;
}

/**
 * Compact resumable cross-device file transfer panel.
 * Reuses Cindy's standard `DownloadMeter` and `Button` with semantic tokens only (Light + Dark).
 */
export function FileTransferPanel({ peerDeviceId, disabled = false }: FileTransferPanelProps) {
  const { t } = useTranslation();
  const bridge = window.electronAPI.resumableFileTransfer;
  const [records, setRecords] = useState<DesktopFileTransferRecord[]>([]);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!bridge || !peerDeviceId) return;
    let active = true;
    void bridge
      .list(peerDeviceId)
      .then((list) => {
        if (active) setRecords(list);
      })
      .catch(() => {});
    const off = bridge.onChanged((all) => {
      if (active) {
        setRecords(all.filter((item) => item.peerDeviceId === peerDeviceId));
      }
    });
    return () => {
      active = false;
      off();
    };
  }, [bridge, peerDeviceId]);

  const handlePickAndSend = async () => {
    if (!bridge || disabled || sending) return;
    setSending(true);
    try {
      await bridge.pickAndSend({
        peerDeviceId,
        target: { kind: 'inbox' },
        conflictPolicy: 'rename',
      });
    } finally {
      setSending(false);
    }
  };

  const hasFinished = records.some(
    (item) =>
      item.state === 'completed' || item.state === 'failed' || item.state === 'cancelled',
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <Button
          variant="secondary"
          disabled={disabled || sending || !bridge}
          onClick={() => void handlePickAndSend()}
        >
          <Upload size={14} className="mr-1.5" aria-hidden="true" />
          {t('remoteDesktop.fileTransfer.sendFile')}
        </Button>
        {hasFinished && bridge && (
          <Button
            variant="secondary"
            tone="quiet"
            size="sm"
            compact
            onClick={() => void bridge.clearFinished()}
            aria-label={t('remoteDesktop.fileTransfer.clearFinished')}
          >
            <Trash2 size={14} aria-hidden="true" />
          </Button>
        )}
      </div>

      {records.length === 0 ? (
        <p className="text-12 text-[var(--text-secondary)]">
          {t('remoteDesktop.fileTransfer.emptyHint')}
        </p>
      ) : (
        <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto">
          {records.map((record) => {
            const isActive = record.state === 'active' || record.state === 'pending';
            const isResumable = record.state === 'paused' || record.state === 'failed';
            const isCancellable = isActive || record.state === 'paused';
            const errorLabel =
              record.state === 'failed'
                ? t(
                    record.errorCode === 'FILE_TRANSFER_INTEGRITY'
                      ? 'remoteDesktop.fileTransfer.errorIntegrity'
                      : record.errorCode === 'FILE_TRANSFER_DENIED'
                        ? 'remoteDesktop.fileTransfer.errorDenied'
                        : 'remoteDesktop.fileTransfer.errorFailed',
                  )
                : null;
            return (
              <li
                key={record.id}
                className="flex flex-col gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                    {record.direction === 'upload' ? (
                      <ArrowUpFromLine size={12} className="shrink-0" aria-hidden="true" />
                    ) : (
                      <ArrowDownToLine size={12} className="shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">
                      {record.direction === 'upload'
                        ? t('remoteDesktop.fileTransfer.sending')
                        : t('remoteDesktop.fileTransfer.receiving')}
                    </span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {isActive && bridge && (
                      <Button
                        variant="secondary"
                        tone="quiet"
                        size="sm"
                        compact
                        aria-label={t('remoteDesktop.fileTransfer.pause')}
                        onClick={() => void bridge.pause(record.id)}
                      >
                        <Pause size={13} aria-hidden="true" />
                      </Button>
                    )}
                    {isResumable && bridge && (
                      <Button
                        variant="secondary"
                        tone="quiet"
                        size="sm"
                        compact
                        aria-label={t('remoteDesktop.fileTransfer.resume')}
                        onClick={() => void bridge.resume(record.id)}
                      >
                        <Play size={13} aria-hidden="true" />
                      </Button>
                    )}
                    {isCancellable && bridge && (
                      <Button
                        variant="secondary"
                        tone="quiet"
                        size="sm"
                        compact
                        aria-label={t('remoteDesktop.fileTransfer.cancel')}
                        onClick={() => void bridge.cancel(record.id)}
                      >
                        <X size={13} aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                </div>
                <DownloadMeter
                  label={record.fileName || t('remoteDesktop.fileTransfer.unnamedFile')}
                  progress={toDownloadProgress(record)}
                  error={errorLabel}
                />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
