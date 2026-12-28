import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { DownloadProgress } from '../../../shared/downloadProgress';
import { modernLocaleOf, type SupportedLocale } from '../../../shared/locale';

export interface DownloadMeterProps {
  label: string;
  progress: DownloadProgress;
  error?: string | null;
}

export function formatDownloadBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return kb >= 10 ? `${Math.round(kb)} KB` : `${Math.max(kb, 0.1).toFixed(1)} KB`;
}

export function formatDownloadSpeed(bytesPerSecond?: number | null): string {
  const formatted = formatDownloadBytes(bytesPerSecond);
  return formatted ? `${formatted}/s` : '';
}

export function downloadPercentLabel(percent: number | null): number | null {
  if (percent === null || !Number.isFinite(percent)) return null;
  return percent >= 100 ? 100 : Math.min(99, Math.max(0, Math.round(percent)));
}

export function formatDownloadEta(seconds: number, locale: string): string {
  const total = Math.max(1, Math.round(seconds));
  const minutes = Math.round(total / 60);
  const parts: Array<[number, 'hour' | 'minute' | 'second']> =
    total >= 600
      ? minutes >= 60
        ? [
            [Math.floor(minutes / 60), 'hour'],
            [minutes % 60, 'minute'],
          ]
        : [[minutes, 'minute']]
      : total >= 60
        ? [
            [Math.floor(total / 60), 'minute'],
            [total % 60, 'second'],
          ]
        : [[total, 'second']];
  return parts
    .filter(([value], index) => index === 0 || value > 0)
    .map(([value, unit]) =>
      new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow' }).format(value),
    )
    .join(' ');
}

function useDownloadText(progress: DownloadProgress, error?: string | null) {
  const { t, i18n } = useTranslation();
  const transferring = progress.phase === 'downloading';

  let status: string;
  if (error) status = error;
  else if (progress.phase === 'retrying')
    status = t(`downloadProgress.retry.${progress.retryReason ?? 'network'}`);
  else if (transferring)
    status =
      progress.total !== null && progress.total > 0
        ? t('downloadProgress.bytes', {
            done: formatDownloadBytes(progress.loaded) || '0 KB',
            total: formatDownloadBytes(progress.total),
          })
        : formatDownloadBytes(progress.loaded);
  else status = t(`downloadProgress.phase.${progress.phase}`);

  const detail: string[] = [];
  if (transferring && progress.speedBps > 0) {
    detail.push(formatDownloadSpeed(progress.speedBps));
    if (progress.etaSeconds !== null) {
      const locale = modernLocaleOf((i18n?.language ?? 'en') as SupportedLocale);
      detail.push(
        t('downloadProgress.eta', { time: formatDownloadEta(progress.etaSeconds, locale) }),
      );
    }
  }
  if (progress.phase === 'retrying' && progress.attempt)
    detail.push(t('downloadProgress.attempt', { attempt: progress.attempt }));
  return { status, detail };
}

export function DownloadMeter({ label, progress, error }: DownloadMeterProps) {
  const failed = Boolean(error) || progress.phase === 'failed';
  const percent = downloadPercentLabel(progress.percent);
  const { status, detail } = useDownloadText(progress, error);

  return (
    <div className="flex flex-col gap-1.5" role="status">
      <div className="flex items-baseline justify-between gap-3">
        <span className="truncate text-12" style={{ color: 'var(--text-secondary)' }}>
          {label}
        </span>
        {percent !== null && !failed ? (
          <span className="shrink-0 text-12 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {percent}%
          </span>
        ) : null}
      </div>
      <div
        className="h-1 overflow-hidden rounded-full"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={[status, ...detail].filter(Boolean).join(' · ') || undefined}
        aria-label={label}
        style={{ backgroundColor: 'var(--surface-chip)' }}
      >
        <div
          className="h-full rounded-full transition-[width] duration-[var(--motion-fast)]"
          style={{
            width: `${percent ?? 0}%`,
            backgroundColor: failed ? 'var(--remote-status-failed)' : 'var(--text-primary)',
          }}
        />
      </div>
      {status || detail.length ? (
        <div
          className="flex items-baseline justify-between gap-3 text-11 tabular-nums"
          style={{ color: 'var(--text-tertiary)' }}
        >
          <span
            className={failed ? 'min-w-0 leading-snug' : 'min-w-0 truncate'}
            style={failed ? { color: 'var(--error-flat)' } : undefined}
          >
            {status}
          </span>
          {detail.length ? <span className="shrink-0">{detail.join(' · ')}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

const RING_STROKE = 2.5;

export interface DownloadRingProps {
  label: string;
  progress: DownloadProgress;
  size?: 16 | 20 | 24;
  status?: string;
  explainRetry?: boolean;
  note?: string;
  className?: string;
}

export function DownloadRing({
  label,
  progress,
  size = 20,
  status,
  explainRetry = false,
  note,
  className,
}: DownloadRingProps) {
  const { t } = useTranslation();
  const text = useDownloadText(progress);
  const failed = progress.phase === 'failed';
  const done = progress.phase === 'completed';
  const arrived = done || progress.phase === 'verifying' || progress.phase === 'installing';
  const fraction = arrived ? 1 : Math.min(1, Math.max(0, (progress.percent ?? 0) / 100));
  const percent = downloadPercentLabel(arrived ? 100 : progress.percent);
  const words =
    status ??
    (progress.phase === 'retrying' && explainRetry
      ? text.status
      : t(`downloadProgress.phase.${progress.phase}`));
  const radius = (size - RING_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;

  return (
    <span
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      aria-valuetext={[words, ...(status ? [] : [text.status]), ...text.detail, ...(note ? [note] : [])]
        .filter((part, index, parts) => part && parts.indexOf(part) === index)
        .join(' · ')}
      className={cn(
        'inline-flex min-w-0 items-center gap-1.5 text-12',
        failed
          ? 'text-[var(--error-flat)]'
          : done
            ? 'text-[var(--card-status-done)]'
            : 'text-[var(--text-secondary)]',
        className,
      )}
    >
      {done ? (
        <Check size={Math.round(size * 0.7)} className="shrink-0" aria-hidden="true" />
      ) : (
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="shrink-0"
          aria-hidden="true"
          focusable="false"
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--msg-tool-card-border)"
            strokeWidth={RING_STROKE}
          />
          {fraction > 0 ? (
            <circle
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={failed ? 'var(--remote-status-failed)' : 'var(--text-primary)'}
              strokeWidth={RING_STROKE}
              strokeDasharray={circumference}
              strokeDashoffset={circumference * (1 - fraction)}
              strokeLinecap="round"
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
              className="transition-[stroke-dashoffset] duration-[var(--motion-fast)] motion-reduce:transition-none"
            />
          ) : null}
        </svg>
      )}
      <span className="min-w-0 truncate" title={note && note !== words ? note : words}>
        {words}
      </span>
    </span>
  );
}
