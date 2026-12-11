import type { AutoDiagnosticsState, DiagnosticActionResult } from '@/debug/structuredDiagnostics';

type Translate = (key: string, options?: Record<string, unknown>) => string;

export function formatAutoDiagnosticsStatus(
  state: Pick<AutoDiagnosticsState, 'pendingCount' | 'uploading' | 'online' | 'lastUploadedAt' | 'lastUploadCode'>,
  t: Translate,
  formatTime: (timestamp: number) => string,
): string {
  if (state.uploading) return t('settings.autoDiagnostics.status.uploading');
  const parts: string[] = [];
  if (state.pendingCount > 0) parts.push(t('settings.autoDiagnostics.status.pending', { n: state.pendingCount }));
  if (state.pendingCount > 0 && !state.online) parts.push(t('settings.autoDiagnostics.status.waitingNetwork'));
  if (state.lastUploadedAt !== null) {
    const time = formatTime(state.lastUploadedAt);
    parts.push(state.lastUploadCode
      ? t('settings.autoDiagnostics.status.lastUploadCode', { time, code: state.lastUploadCode })
      : t('settings.autoDiagnostics.status.lastUpload', { time }));
  }
  return parts.length > 0 ? parts.join(' · ') : t('settings.autoDiagnostics.status.idle');
}

const RESULT_KEYS: Record<Exclude<DiagnosticActionResult['kind'], 'uploaded'>, string> = {
  'queued-offline': 'settings.autoDiagnostics.result.queuedOffline',
  'queued-retry': 'settings.autoDiagnostics.result.queuedRetry',
  offline: 'settings.autoDiagnostics.result.offline',
  unconfigured: 'settings.autoDiagnostics.result.unconfigured',
  'consent-required': 'settings.autoDiagnostics.result.consentRequired',
  'consent-unknown': 'settings.autoDiagnostics.result.consentUnknown',
  'auth-pending': 'settings.autoDiagnostics.result.authPending',
  busy: 'settings.autoDiagnostics.result.busy',
  disabled: 'settings.autoDiagnostics.result.disabled',
  failed: 'settings.autoDiagnostics.result.failed',
};

export function describeDiagnosticActionResult(
  result: DiagnosticActionResult,
  t: Translate,
  copied: boolean,
): string {
  if (result.kind !== 'uploaded') return t(RESULT_KEYS[result.kind]);
  if (!result.uploadCode) return t('settings.autoDiagnostics.result.uploadedNoCode');
  return t(
    copied ? 'settings.autoDiagnostics.result.uploadedCopied' : 'settings.autoDiagnostics.result.uploaded',
    { code: result.uploadCode },
  );
}

export function formatDiagnosticsTime(timestamp: number, language: string, now: number, formatters: {
  time(date: Date, language: string): string;
  dateTime(timestamp: number, language: string): string;
}): string {
  const date = new Date(timestamp);
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate();
  return sameDay ? formatters.time(date, language) : formatters.dateTime(timestamp, language);
}
