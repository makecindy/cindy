import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Tip } from '@/components/ui/tooltip';

export const CLOUD_RETRY_DELAYS_MS = [0, 2_000, 5_000] as const;

export const errorCode = (error: unknown) =>
  error instanceof Error && error.message ? error.message : 'CLOUD_SETTINGS_UNAVAILABLE';

export function useBlockRetry({
  failed,
  failures,
  retry,
  paused = false,
}: {
  failed: boolean;
  failures: number;
  retry(): void;
  paused?: boolean;
}) {
  const attempts = useRef(0);
  const [exhausted, setExhausted] = useState(false);
  const retryRef = useRef(retry);
  retryRef.current = retry;
  useEffect(() => {
    if (!failed) {
      attempts.current = 0;
      setExhausted(false);
      return;
    }
    if (paused) return;
    if (attempts.current >= CLOUD_RETRY_DELAYS_MS.length) {
      setExhausted(true);
      return;
    }
    const delay = CLOUD_RETRY_DELAYS_MS[attempts.current]!;
    const timer = setTimeout(() => retryRef.current(), delay);
    attempts.current += 1;
    return () => clearTimeout(timer);
  }, [failed, failures, paused]);
  return {
    exhausted: failed && exhausted && !paused,
    reload() {
      attempts.current = CLOUD_RETRY_DELAYS_MS.length;
      retryRef.current();
    },
  };
}

export function BlockReadFailure({
  title,
  code,
  disabled,
  onReload,
  bare = false,
}: {
  title: string;
  code?: string;
  disabled: boolean;
  onReload(): void;
  bare?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ErrorNotice
      role="alert"
      message={title}
      details={code}
      className={bare ? 'border-0 bg-transparent p-0' : undefined}
      actions={
        <Button size="sm" disabled={disabled} onClick={onReload}>
          {t('cloudSettings.reload')}
        </Button>
      }
    />
  );
}

export function InlineRetry({
  onRetry,
  disabled = false,
  loading = false,
}: {
  onRetry(): void;
  disabled?: boolean;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Tip text={t('commonUi.retry')} side="top">
      <Button
        variant="secondary"
        tone="quiet"
        size="sm"
        type="button"
        className="-my-2 w-7 shrink-0 px-0"
        disabled={disabled}
        loading={loading}
        onClick={onRetry}
        aria-label={t('commonUi.retry')}
        data-cloud-inline-retry
      >
        <RefreshCw size={15} aria-hidden />
      </Button>
    </Tip>
  );
}
