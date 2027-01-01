import { Button } from '@/components/ui/button';

import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { Eye, EyeOff } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { Checkbox } from '@/components/ui/checkbox';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/segmented-control';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { exportSessionMarkdown } from '@/lib/sessionMarkdownExport';

const log = createLogger('SessionShareExportDialog');

type ExportFormat = 'bundle' | 'markdown';

export interface SessionShareExportDialogProps {
  open: boolean;
  sessionId: string;
  onOpenChange: (open: boolean) => void;
}

export function SessionShareExportDialog({
  open,
  sessionId,
  onOpenChange,
}: SessionShareExportDialogProps) {
  const { t } = useTranslation();
  const [format, setFormat] = useState<ExportFormat>('bundle');
  const [encrypt, setEncrypt] = useState(false);
  const [pass, setPass] = useState('');
  const [passConfirm, setPassConfirm] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [excludeMedia, setExcludeMedia] = useState(false);
  const [oversizeMediaMb, setOversizeMediaMb] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef(sessionId);
  const openRef = useRef(open);
  const exportSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const changedSession = activeSessionIdRef.current !== sessionId;
    activeSessionIdRef.current = sessionId;
    openRef.current = open;
    if (changedSession || !open) {
      exportSeqRef.current += 1;
      if (changedSession) {
        setExporting(false);
        setExcludeMedia(false);
        setOversizeMediaMb(null);
      }
    }
  }, [sessionId, open]);

  const isMarkdown = format === 'markdown';
  const formatOptions = useMemo<readonly SegmentedOption<ExportFormat>[]>(
    () => [
      { value: 'bundle', label: t('sessionShare.export.formatBundle') },
      { value: 'markdown', label: t('sessionShare.export.formatMarkdown') },
    ],
    [t],
  );

  const mismatch = encrypt && pass.length > 0 && passConfirm.length > 0 && pass !== passConfirm;
  const tooShort = encrypt && pass.length > 0 && pass.length < 4;
  const canSubmit =
    !exporting && (isMarkdown || !encrypt || (pass.length >= 4 && pass === passConfirm));

  const resetAndClose = useCallback(() => {
    exportSeqRef.current += 1;
    setFormat('bundle');
    setEncrypt(false);
    setPass('');
    setPassConfirm('');
    setShowPass(false);
    setExporting(false);
    setExcludeMedia(false);
    setOversizeMediaMb(null);
    onOpenChange(false);
  }, [onOpenChange]);

  const handleExport = useCallback(async () => {
    const runSeq = ++exportSeqRef.current;
    const targetSessionId = sessionId;
    const owner = getDataOwnerGeneration();
    const isSameDialogSession = (): boolean =>
      mountedRef.current &&
      openRef.current &&
      activeSessionIdRef.current === targetSessionId &&
      exportSeqRef.current === runSeq;

    setExporting(true);
    if (isMarkdown) {
      try {
        const status = await exportSessionMarkdown(targetSessionId, t, isSameDialogSession);
        if (!isSameDialogSession()) return;
        if (status === 'aborted' || !isDataOwnerGenerationCurrent(owner)) {
          resetAndClose();
          return;
        }
        if (status === 'canceled') {
          setExporting(false);
          return;
        }
        if (status === 'empty') {
          toast.warning(
            t('settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.empty'),
          );
          setExporting(false);
          return;
        }
        toast.success(t('sessionShare.export.doneMarkdown'));
        resetAndClose();
      } catch (err) {
        if (!isSameDialogSession()) return;
        if (!isDataOwnerGenerationCurrent(owner)) {
          resetAndClose();
          return;
        }
        log.warn('session markdown export failed', err);
        const ipcError = extractIpcError(err);
        toast.error(
          ipcError
            ? t(`sessionShare.error.${ipcError.code}`, t('sessionShare.export.failed'))
            : t('sessionShare.export.failed'),
        );
        setExporting(false);
      }
      return;
    }

    try {
      const result = await window.electronAPI.localDb.sessionShare.export({
        sessionId: targetSessionId,
        ...(encrypt && pass ? { password: pass } : {}),
        ...(excludeMedia ? { excludeMedia: true } : {}),
      });
      if (!isSameDialogSession()) return;
      if (!isDataOwnerGenerationCurrent(owner)) {
        resetAndClose();
        return;
      }
      if (result.status === 'canceled') {
        setExporting(false);
        return;
      }
      if (result.status === 'oversize') {
        setExporting(false);
        if (result.mediaBytes > 0 && !excludeMedia) {
          setExcludeMedia(true);
          setOversizeMediaMb(Math.round(result.mediaBytes / (1024 * 1024)));
        } else {
          toast.error(
            t('sessionShare.export.tooLarge', {
              limitMb: Math.round(result.limitBytes / (1024 * 1024)),
            }),
          );
        }
        return;
      }
      const fidelityKey =
        result.fidelity === 'full'
          ? 'sessionShare.export.doneFull'
          : result.fidelity === 'partial'
            ? 'sessionShare.export.donePartial'
            : 'sessionShare.export.doneDbOnly';
      if (result.fidelity === 'full') toast.success(t(fidelityKey));
      else toast.warning(t(fidelityKey));
      resetAndClose();
    } catch (err) {
      if (!isSameDialogSession()) return;
      if (!isDataOwnerGenerationCurrent(owner)) {
        resetAndClose();
        return;
      }
      log.warn('session share export failed', err);
      const ipcError = extractIpcError(err);
      toast.error(
        ipcError
          ? t(`sessionShare.error.${ipcError.code}`, t('sessionShare.export.failed'))
          : t('sessionShare.export.failed'),
      );
      setExporting(false);
    }
  }, [isMarkdown, sessionId, encrypt, pass, excludeMedia, resetAndClose, t]);

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !exporting) resetAndClose();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay
          className={cn(
            'modal-scrim fixed inset-0 z-modal',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        />
        <AlertDialog.Content
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'w-[calc(100%-2rem)] max-w-[440px] p-4',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onEscapeKeyDown={(e) => {
            if (exporting) e.preventDefault();
          }}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <AlertDialog.Title className="text-lg font-medium text-[var(--confirm-title)]">
            {t('sessionShare.export.title')}
          </AlertDialog.Title>
          <AlertDialog.Description className="mt-2 text-sm text-[var(--confirm-desc)]">
            {t('sessionShare.export.sensitiveWarning')}
          </AlertDialog.Description>

          <div className="mt-4">
            <SegmentedControl
              value={format}
              options={formatOptions}
              onValueChange={setFormat}
              aria-label={t('sessionShare.export.formatLabel')}
              disabled={exporting}
              fullWidth
            />
          </div>

          {isMarkdown ? (
            <p className="mt-3 text-sm text-[var(--confirm-desc)]">
              {t('sessionShare.export.markdownHint')}
            </p>
          ) : (
            <>
              {oversizeMediaMb !== null && (
                <p className="mt-2 text-sm text-[var(--confirm-desc)]">
                  {t('sessionShare.export.oversizeHint', { mediaMb: oversizeMediaMb })}
                </p>
              )}

              <label className="mt-4 flex items-start gap-2 cursor-pointer">
                <Checkbox
                  checked={encrypt}
                  onChange={(e) => setEncrypt(e.target.checked)}
                  disabled={exporting}
                  className="mt-0.5"
                />
                <span className="text-sm text-[var(--confirm-title)]">
                  {t('sessionShare.export.encryptLabel')}
                </span>
              </label>

              {encrypt && (
                <div className="mt-3 flex flex-col gap-2">
                  <div className="relative">
                    <input
                      type={showPass ? 'text' : 'password'}
                      value={pass}
                      onChange={(e) => setPass(e.target.value)}
                      placeholder={t('sessionShare.export.passwordPlaceholder')}
                      disabled={exporting}
                      autoFocus
                      className="h-8 w-full rounded-full border bg-transparent px-2 pr-8 text-sm outline-none"
                      style={{
                        borderColor: 'var(--border-default)',
                        color: 'var(--confirm-title)',
                      }}
                    />
                    <Tip
                      text={t(
                        showPass
                          ? 'sessionShare.export.hidePassword'
                          : 'sessionShare.export.showPassword',
                      )}
                      side="bottom"
                    >
                      <button
                        type="button"
                        onClick={() => setShowPass((v) => !v)}
                        aria-label={t(
                          showPass
                            ? 'sessionShare.export.hidePassword'
                            : 'sessionShare.export.showPassword',
                        )}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                      >
                        {showPass ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </Tip>
                  </div>
                  <input
                    type={showPass ? 'text' : 'password'}
                    value={passConfirm}
                    onChange={(e) => setPassConfirm(e.target.value)}
                    placeholder={t('sessionShare.export.passwordConfirmPlaceholder')}
                    disabled={exporting}
                    className="h-8 w-full rounded-full border bg-transparent px-2 text-sm outline-none"
                    style={{
                      borderColor: mismatch ? 'var(--error-border)' : 'var(--border-default)',
                      color: 'var(--confirm-title)',
                    }}
                  />
                  {(mismatch || tooShort) && (
                    <p className="text-xs" style={{ color: 'var(--error-fg)' }}>
                      {t(
                        mismatch
                          ? 'sessionShare.export.passwordMismatch'
                          : 'sessionShare.export.passwordTooShort',
                      )}
                    </p>
                  )}
                </div>
              )}
            </>
          )}

          <div className="mt-5 flex justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button
                variant="secondary"
                size="md"
                compact
                palette="confirmation"
                type="button"
                disabled={exporting}
              >
                {t('sessionShare.export.cancel')}
              </Button>
            </AlertDialog.Cancel>
            <Button
              variant="cta"
              size="md"
              compact
              palette="confirmation"
              loading={exporting}
              type="button"
              disabled={!canSubmit}
              onClick={() => void handleExport()}
            >
              {exporting && <Spinner size={14} />}
              {t(
                !isMarkdown && oversizeMediaMb !== null
                  ? 'sessionShare.export.confirmExcludeMedia'
                  : 'sessionShare.export.confirm',
              )}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
