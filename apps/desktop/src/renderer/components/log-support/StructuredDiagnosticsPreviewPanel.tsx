import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import type {
  StructuredDiagnosticPreviewEvent,
  StructuredDiagnosticsPreviewPayload,
} from '../../../shared/logUpload';

function formatEventTime(ts: number): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatMeta(meta: StructuredDiagnosticPreviewEvent['meta']): string {
  if (!meta) return '';
  return Object.entries(meta)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join('  ');
}

export function StructuredDiagnosticsPreviewPanel({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [preview, setPreview] = useState<StructuredDiagnosticsPreviewPayload | null>(null);
  const requestIdRef = useRef(0);
  const previewRef = useRef<StructuredDiagnosticsPreviewPayload | null>(null);

  const load = useCallback(async (options: { quiet?: boolean } = {}) => {
    const requestId = ++requestIdRef.current;
    const quiet = options.quiet === true && previewRef.current !== null;
    if (!quiet) {
      setLoading(true);
      setLoadError(false);
    }
    try {
      const result = await window.electronAPI.previewStructuredDiagnostics();
      if (requestIdRef.current !== requestId) return;
      previewRef.current = result;
      setPreview(result);
      setLoadError(false);
    } catch {
      if (requestIdRef.current !== requestId) return;
      if (!quiet) {
        previewRef.current = null;
        setPreview(null);
        setLoadError(true);
      }
    } finally {
      if (requestIdRef.current === requestId) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) {
      requestIdRef.current += 1;
      return;
    }
    void load();
  }, [active, load]);

  useEffect(() => {
    if (!active || typeof window.electronAPI.onStructuredDiagnosticsStatusChange !== 'function') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = window.electronAPI.onStructuredDiagnosticsStatusChange(() => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void load({ quiet: true });
      }, 300);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, [active, load]);

  if (loading && preview === null) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-4 text-13 text-[var(--text-secondary)]"
      >
        <Spinner className="text-[var(--text-secondary)]" />
        <span>{t('settings.about.logUpload.preview.loading')}</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <ErrorNotice
        message={t('settings.about.logUpload.preview.eventsLoadFailed')}
        actions={
          <Button type="button" size="sm" variant="secondary" onClick={() => void load()}>
            <RefreshCw size={13} />
            {t('settings.about.logUpload.preview.refresh')}
          </Button>
        }
      />
    );
  }

  if (!preview) return null;

  return (
    <div className="flex flex-col gap-3" data-testid="structured-diagnostics-preview">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1 text-12 leading-normal text-[var(--text-secondary)]">
          <p>{t('settings.about.logUpload.preview.eventsDescription', { topic: preview.topic })}</p>
          <p className="text-[var(--text-tertiary)]">{t('settings.about.logUpload.preview.eventsContextNote')}</p>
        </div>
      </div>

      {!preview.enabled && (
        <p role="status" className="text-12 leading-normal text-[var(--confirm-desc)]">
          {t('settings.about.logUpload.preview.eventsDisabledNotice')}
        </p>
      )}

      {preview.events.length === 0 ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-5 text-center text-13 text-[var(--text-secondary)]">
          {t('settings.about.logUpload.preview.eventsEmpty')}
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
          {preview.events.map((event, index) => {
            const metaText = [event.peerId ? `peer=${event.peerId}` : '', formatMeta(event.meta)].filter(Boolean).join('  ');
            return (
              <div key={`${event.ts}-${event.code ?? event.category}-${index}`} className="flex flex-col gap-1 px-3 py-2">
                <div className="flex flex-wrap items-center gap-1.5 text-11 text-[var(--text-tertiary)]">
                  <span className="tabular-nums">{formatEventTime(event.ts)}</span>
                  <Badge tone="neutral" size="xs" mono>
                    {event.level}
                  </Badge>
                  <Badge tone="outline" size="xs" mono>
                    {event.category}
                  </Badge>
                  {event.repeatCount > 1 && (
                    <Badge tone="outline" size="xs">
                      {t('settings.about.logUpload.preview.eventRepeat', { count: event.repeatCount })}
                    </Badge>
                  )}
                  <Badge tone="outline" size="xs">
                    {event.delivery === 'sent'
                      ? t('settings.about.logUpload.preview.eventSent')
                      : t('settings.about.logUpload.preview.eventPending')}
                  </Badge>
                </div>
                <p className="break-words whitespace-pre-wrap font-mono text-12 leading-relaxed text-[var(--text-primary)]">
                  {event.code ? `${event.code} · ${event.message}` : event.message}
                </p>
                {(event.route || metaText) && (
                  <p className="break-words font-mono text-11 leading-normal text-[var(--text-tertiary)]">
                    {[event.route, metaText].filter(Boolean).join('  ')}
                  </p>
                )}
                {event.stack && (
                  <pre
                    data-testid="structured-diagnostics-preview-stack"
                    className="max-h-24 overflow-auto whitespace-pre-wrap break-words font-mono text-11 leading-normal text-[var(--text-tertiary)]"
                  >
                    {event.stack}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
