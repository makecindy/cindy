import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { crashDiagnosticInput } from '@/lib/structuredDiagnostics';
import { extractIpcError } from '@/utils/ipcError';
import type { StructuredDiagnosticMetaInput } from '../../../shared/logUpload';

export type CrashReceiptState =
  | { kind: 'hidden' }
  | { kind: 'auto-sending' }
  | { kind: 'auto-sent'; batchId: string }
  | { kind: 'auto-queued' }
  | { kind: 'manual-idle' }
  | { kind: 'manual-sending' }
  | { kind: 'manual-sent'; uploadCode: string }
  | { kind: 'manual-failed'; reason: 'consent' | 'unavailable' | 'failed' };

export function manualFailureReason(error: unknown): 'consent' | 'unavailable' | 'failed' {
  const code = extractIpcError(error)?.code;
  if (code === 'PRIVACY_CONSENT_REQUIRED') return 'consent';
  if (code === 'LOG_UPLOAD_UNAVAILABLE') return 'unavailable';
  return 'failed';
}

export function CrashDiagnosticsReceipt({
  code,
  message,
  stack,
  meta,
}: {
  code: string;
  message: string;
  stack?: string;
  meta?: StructuredDiagnosticMetaInput;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<CrashReceiptState>({ kind: 'hidden' });
  const startedRef = useRef(false);
  const mountedRef = useRef(false);
  const sendingRef = useRef(false);
  const inputRef = useRef(crashDiagnosticInput(code, { message, stack }, meta));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const api = window.electronAPI;
    if (startedRef.current || typeof api?.getStructuredDiagnosticsStatus !== 'function') return;
    startedRef.current = true;
    const update = (next: CrashReceiptState) => {
      if (mountedRef.current) setState(next);
    };
    void (async () => {
      try {
        const status = await api.getStructuredDiagnosticsStatus();
        if (!status || !status.targetConfigured) return;
        if (!status.enabled) {
          update({ kind: 'manual-idle' });
          return;
        }
        update({ kind: 'auto-sending' });
        const receipt = await api.reportStructuredDiagnosticCrash(inputRef.current);
        if (receipt.state === 'sent') update({ kind: 'auto-sent', batchId: receipt.batchId });
        else if (receipt.state === 'queued') update({ kind: 'auto-queued' });
        else update({ kind: 'manual-idle' });
      } catch {
        update({ kind: 'hidden' });
      }
    })();
  }, []);

  const handleSend = useCallback(async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setState({ kind: 'manual-sending' });
    try {
      const result = await window.electronAPI.sendCrashSummaryOnce(inputRef.current);
      setState({ kind: 'manual-sent', uploadCode: result.uploadCode });
    } catch (error) {
      setState({ kind: 'manual-failed', reason: manualFailureReason(error) });
    } finally {
      sendingRef.current = false;
    }
  }, []);

  if (state.kind === 'hidden') return null;

  const line = (() => {
    switch (state.kind) {
      case 'auto-sending':
        return t('appError.diagnostics.autoSending');
      case 'auto-sent':
        return t('appError.diagnostics.autoSent', { batchId: state.batchId });
      case 'auto-queued':
        return t('appError.diagnostics.autoQueued');
      case 'manual-sending':
        return t('appError.diagnostics.summarySending');
      case 'manual-sent':
        return t('appError.diagnostics.summarySent', { code: state.uploadCode });
      case 'manual-failed':
        return state.reason === 'consent'
          ? t('appError.diagnostics.summaryConsentRequired')
          : state.reason === 'unavailable'
            ? t('appError.diagnostics.summaryUnavailable')
            : t('appError.diagnostics.summaryFailed');
      default:
        return t('appError.diagnostics.sendSummaryHint');
    }
  })();

  const canSend = state.kind === 'manual-idle' || (state.kind === 'manual-failed' && state.reason === 'failed');

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="crash-diagnostics-receipt"
      className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1 text-12 leading-[1.5] text-[var(--text-tertiary)]"
    >
      <span className="min-w-0 break-words">{line}</span>
      {canSend && (
        <Button type="button" size="sm" compact tone="quiet" onClick={() => void handleSend()}>
          {t('appError.diagnostics.sendSummary')}
        </Button>
      )}
    </div>
  );
}
