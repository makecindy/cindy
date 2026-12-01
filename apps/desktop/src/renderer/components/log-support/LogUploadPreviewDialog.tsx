import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SearchInput } from '@/components/ui/search-input';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import type { LogUploadPreviewPayload, LogUploadPreviewRecord } from '../../../shared/logUpload';
import type { ManualLogUploadOutcome } from './useManualLogUpload';

type LevelFilter = 'all' | 'warn' | 'error';

const PAGE_SIZE = 100;

function normalizeLevel(level: string): 'error' | 'warn' | 'info' {
  const upper = level.trim().toUpperCase();
  if (upper === 'ERROR' || upper === 'FATAL') return 'error';
  if (upper === 'WARN' || upper === 'WARNING') return 'warn';
  return 'info';
}

function formatRecordTimestamp(ts: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)/.exec(ts);
  return match ? `${match[1]} ${match[2]}` : ts;
}

export interface LogUploadPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  uploadAvailable: boolean;
  unavailableReason: string | null;
  uploading: boolean;
  nested?: boolean;
  onConfirmUpload: (previewToken: string) => Promise<ManualLogUploadOutcome>;
}

/**
 * 发送前预览将上传的脱敏诊断数据（环境元数据 + 经四层白名单与脱敏处理后的运行记录）。
 * 确认上传时携带 `previewToken`，确保主进程发出的正是用户刚审阅的那一份快照。
 */
export function LogUploadPreviewDialog({
  open,
  onOpenChange,
  uploadAvailable,
  unavailableReason,
  uploading,
  nested = false,
  onConfirmUpload,
}: LogUploadPreviewDialogProps) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [preview, setPreview] = useState<LogUploadPreviewPayload | null>(null);
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const requestIdRef = useRef(0);
  // Radix AlertDialog.Action clicks invoke onOpenChange(false) synchronously before the parent
  // re-renders with uploading=true; hold dismissal while a confirmed upload is settling.
  const confirmInFlightRef = useRef(false);

  const loadPreview = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setLoadError(false);
    try {
      const result = await window.electronAPI.previewManualLogUpload();
      if (requestIdRef.current !== requestId) return;
      setPreview(result);
      setVisibleCount(PAGE_SIZE);
    } catch {
      if (requestIdRef.current !== requestId) return;
      setPreview(null);
      setLoadError(true);
    } finally {
      if (requestIdRef.current === requestId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      requestIdRef.current += 1;
      setLoading(false);
      setLoadError(false);
      setPreview(null);
      setLevelFilter('all');
      setQuery('');
      setVisibleCount(PAGE_SIZE);
      return;
    }
    void loadPreview();
  }, [open, loadPreview]);

  const newestFirstRecords = useMemo<LogUploadPreviewRecord[]>(
    () => (preview ? [...preview.records].reverse() : []),
    [preview],
  );

  const levelCounts = useMemo(() => {
    let warn = 0;
    let error = 0;
    for (const record of newestFirstRecords) {
      const normalized = normalizeLevel(record.level);
      if (normalized === 'warn') warn += 1;
      else if (normalized === 'error') error += 1;
    }
    return { all: newestFirstRecords.length, warn, error };
  }, [newestFirstRecords]);

  const filteredRecords = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return newestFirstRecords.filter((record) => {
      if (levelFilter !== 'all' && normalizeLevel(record.level) !== levelFilter) return false;
      if (!trimmed) return true;
      return (
        record.scope.toLowerCase().includes(trimmed) ||
        record.msg.toLowerCase().includes(trimmed) ||
        record.level.toLowerCase().includes(trimmed) ||
        record.ts.toLowerCase().includes(trimmed)
      );
    });
  }, [newestFirstRecords, levelFilter, query]);

  const visibleRecords = useMemo(
    () => filteredRecords.slice(0, visibleCount),
    [filteredRecords, visibleCount],
  );
  const remainingCount = Math.max(0, filteredRecords.length - visibleRecords.length);

  const filterOptions = useMemo<SegmentedOption<LevelFilter>[]>(
    () => [
      {
        value: 'all',
        label: t('settings.about.logUpload.preview.filterAll', { count: levelCounts.all }),
      },
      {
        value: 'warn',
        label: t('settings.about.logUpload.preview.filterWarn', { count: levelCounts.warn }),
      },
      {
        value: 'error',
        label: t('settings.about.logUpload.preview.filterError', { count: levelCounts.error }),
      },
    ],
    [t, levelCounts.all, levelCounts.warn, levelCounts.error],
  );

  const canUploadThisPreview = Boolean(
    uploadAvailable && preview && preview.records.length > 0 && preview.previewToken,
  );

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && (uploading || confirmInFlightRef.current)) return;
    onOpenChange(nextOpen);
  };

  const handleConfirm = async () => {
    if (!canUploadThisPreview || !preview) {
      onOpenChange(false);
      return;
    }
    confirmInFlightRef.current = true;
    try {
      const outcome = await onConfirmUpload(preview.previewToken);
      if (outcome === 'uploaded') {
        confirmInFlightRef.current = false;
        onOpenChange(false);
      } else if (outcome === 'preview-expired') {
        void loadPreview();
      }
    } finally {
      confirmInFlightRef.current = false;
    }
  };

  const metaItems = preview
    ? [
        { label: t('settings.about.logUpload.preview.metaAppVersion'), value: preview.meta.appVersion },
        {
          label: t('settings.about.logUpload.preview.metaPlatform'),
          value: `${preview.meta.platform} (${preview.meta.arch})`,
        },
        { label: t('settings.about.logUpload.preview.metaOsVersion'), value: preview.meta.osVersion },
        { label: t('settings.about.logUpload.preview.metaRegion'), value: preview.meta.region },
        { label: t('settings.about.logUpload.preview.metaLanguage'), value: preview.meta.uiLanguage },
        { label: t('settings.about.logUpload.preview.metaDeviceId'), value: preview.meta.deviceId },
        {
          label: t('settings.about.logUpload.preview.metaUserId'),
          value: preview.meta.userId || t('settings.about.logUpload.preview.metaSignedOut'),
        },
      ]
    : [];

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={handleDialogOpenChange}
      title={t('settings.about.logUpload.preview.title')}
      description={t('settings.about.logUpload.preview.description')}
      maxWidth={600}
      contentSelectable
      zIndex={nested ? Z_INDEX_LAYERS['modal-nested'] : undefined}
      loading={uploading}
      showCancel={canUploadThisPreview}
      cancelText={t('logSupport.close')}
      confirmText={
        canUploadThisPreview
          ? t('settings.about.logUpload.preview.confirmUpload')
          : t('logSupport.close')
      }
      confirmDisabled={loading && canUploadThisPreview}
      onConfirm={() => void handleConfirm()}
      content={
        open ? (
          <div className="flex flex-col gap-3">
            {loading ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-4 text-13 text-[var(--text-secondary)]"
              >
                <Spinner className="text-[var(--text-secondary)]" />
                <span>{t('settings.about.logUpload.preview.loading')}</span>
              </div>
            ) : loadError ? (
              <ErrorNotice
                message={t('settings.about.logUpload.preview.loadFailed')}
                actions={
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void loadPreview()}
                  >
                    <RefreshCw size={13} />
                    {t('settings.about.logUpload.preview.refresh')}
                  </Button>
                }
              />
            ) : preview ? (
              <>
                <div className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="neutral" size="sm">
                        {t('settings.about.logUpload.preview.summaryKept', {
                          count: preview.stats.kept,
                        })}
                      </Badge>
                      <Badge tone="outline" size="sm">
                        {t('settings.about.logUpload.preview.summaryLookback', {
                          days: preview.stats.lookbackDays,
                        })}
                      </Badge>
                      {preview.stats.droppedBySource > 0 && (
                        <Badge tone="outline" size="sm">
                          {t('settings.about.logUpload.preview.summaryFiltered', {
                            count: preview.stats.droppedBySource,
                          })}
                        </Badge>
                      )}
                      {preview.stats.droppedByCap > 0 && (
                        <Badge tone="outline" size="sm">
                          {t('settings.about.logUpload.preview.summaryTrimmed', {
                            count: preview.stats.droppedByCap,
                          })}
                        </Badge>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={loading || uploading}
                      onClick={() => void loadPreview()}
                      className="px-2.5"
                    >
                      <RefreshCw size={12} />
                      {t('settings.about.logUpload.preview.refresh')}
                    </Button>
                  </div>

                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 border-t border-[var(--border-default)] pt-2.5 text-12">
                    {metaItems.map((item) => (
                      <div key={item.label} className="flex min-w-0 flex-col gap-0.5">
                        <dt className="text-11 text-[var(--text-tertiary)]">{item.label}</dt>
                        <dd className="truncate font-mono text-12 text-[var(--text-primary)]" title={item.value}>
                          {item.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>

                {!uploadAvailable && (
                  <p role="status" className="text-12 leading-normal text-[var(--confirm-desc)]">
                    {unavailableReason ?? t('settings.about.logUpload.preview.readOnlyNotice')}
                  </p>
                )}

                {preview.records.length === 0 ? (
                  <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-5 text-center text-13 text-[var(--text-secondary)]">
                    {t('settings.about.logUpload.preview.empty')}
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="min-w-[180px] flex-1">
                        <SearchInput
                          value={query}
                          onChange={(nextValue) => {
                            setQuery(nextValue);
                            setVisibleCount(PAGE_SIZE);
                          }}
                          onClear={() => {
                            setQuery('');
                            setVisibleCount(PAGE_SIZE);
                          }}
                          placeholder={t('settings.about.logUpload.preview.searchPlaceholder')}
                          aria-label={t('settings.about.logUpload.preview.searchPlaceholder')}
                        />
                      </div>
                      <SegmentedControl
                        density="sm"
                        role="radiogroup"
                        aria-label={t('settings.about.logUpload.preview.levelFilterAria')}
                        value={levelFilter}
                        options={filterOptions}
                        onValueChange={(next) => {
                          setLevelFilter(next);
                          setVisibleCount(PAGE_SIZE);
                        }}
                      />
                    </div>

                    {filteredRecords.length === 0 ? (
                      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-5 text-center text-13 text-[var(--text-secondary)]">
                        {t('settings.about.logUpload.preview.noMatches')}
                      </div>
                    ) : (
                      <div className="flex flex-col divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
                        {visibleRecords.map((record, index) => (
                          <div
                            key={`${record.ts}-${record.scope}-${index}`}
                            className="flex flex-col gap-1 px-3 py-2"
                          >
                            <div className="flex flex-wrap items-center gap-1.5 text-11 text-[var(--text-tertiary)]">
                              <span className="font-mono">{formatRecordTimestamp(record.ts)}</span>
                              <Badge tone="neutral" size="xs" mono>
                                {record.level}
                              </Badge>
                              <Badge tone="outline" size="xs" mono>
                                {record.scope}
                              </Badge>
                            </div>
                            <p className="break-words whitespace-pre-wrap font-mono text-12 leading-relaxed text-[var(--text-primary)]">
                              {record.msg}
                            </p>
                          </div>
                        ))}
                        {remainingCount > 0 && (
                          <div className="flex justify-center p-2">
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
                            >
                              {t('settings.about.logUpload.preview.showMore', {
                                count: remainingCount,
                              })}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </>
            ) : null}
          </div>
        ) : undefined
      }
    />
  );
}
