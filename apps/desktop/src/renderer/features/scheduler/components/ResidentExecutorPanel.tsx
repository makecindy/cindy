/**
 * 持续运行执行体：状态、运行时长、重启次数、内存与日志尾部。
 *
 * 状态只来自主进程查询，读不到显示未知；不按自动化状态推测执行体状态。
 * 日志只读、手动刷新，最多 200 行；重启分界用行号表达，这里渲染成一条分隔。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ResidentExecutorStatus } from '@cindy/maker-shared/resident-executor';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { formatDuration } from '../lib/formatters';
import { ResidentStateChip } from './ScheduleStatusChip';

const LOG_LIMIT = 200;

export function ResidentExecutorPanel({
  scheduleId,
  status,
  refreshKey,
}: {
  scheduleId: string;
  status: ResidentExecutorStatus | null;
  /** 变化时收起日志并清空缓存（切换自动化或重启后）。 */
  refreshKey?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState<{
    key: string;
    lines: string[];
    restartMarkers: Array<{ afterLine: number; count: number }>;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const cacheKey = `${scheduleId}:${refreshKey ?? ''}`;
  const cacheKeyRef = useRef(cacheKey);
  cacheKeyRef.current = cacheKey;

  const loadLog = useCallback(async () => {
    const api = window.electronAPI?.maker?.schedule;
    if (!api?.residentLog) {
      setFailed(true);
      return;
    }
    setLoading(true);
    setFailed(false);
    try {
      const next = await api.residentLog(scheduleId);
      // 请求期间切换了自动化或执行体已重启：迟到结果不能覆盖当前键的日志。
      if (cacheKeyRef.current !== cacheKey) return;
      setLog({ key: cacheKey, lines: next.lines.slice(-LOG_LIMIT), restartMarkers: next.restartMarkers });
    } catch {
      if (cacheKeyRef.current === cacheKey) setFailed(true);
    } finally {
      if (cacheKeyRef.current === cacheKey) setLoading(false);
    }
  }, [cacheKey, scheduleId]);

  // 展开状态下 cacheKey 变化（切换自动化/执行体重启）时主动读取新日志：
  // 只把旧日志置空会让用户看到「没有日志」，而不是「尚未读取」。
  useEffect(() => {
    if (!open || log?.key === cacheKey) return;
    void loadLog();
  }, [cacheKey, loadLog, log?.key, open]);

  const toggleLog = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
  };

  const state = status?.state ?? 'unknown';
  if (state === 'stopped') return null;
  const note = t(`scheduler.resident.desc.${state}`);
  const lines = log?.key === cacheKey ? log.lines : [];
  const markers = log?.key === cacheKey ? log.restartMarkers : [];
  const logText = buildLogText(lines, markers, (count) =>
    t('scheduler.resident.restartMarker', { count }));

  return (
    <section
      className="mt-3 flex flex-col gap-2 rounded-lg border border-[var(--cmd-palette-border)] px-3 py-2.5"
      aria-label={t('scheduler.resident.label')}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-[var(--text-primary)]">
          {t('scheduler.resident.label')}
        </span>
        <ResidentStateChip state={state} />
        {status?.startedAt != null && state !== 'unknown' && (
          <span className="text-11 tabular-nums text-[var(--cmd-palette-item-meta)]">
            {t('scheduler.resident.uptime', { duration: formatDuration(status.startedAt, Date.now()) })}
          </span>
        )}
        {status && status.restartCount > 0 && (
          <span className="text-11 tabular-nums text-[var(--cmd-palette-item-meta)]">
            {t('scheduler.resident.restarts', { count: status.restartCount })}
          </span>
        )}
        {status?.memoryMb != null && (
          <span className="text-11 tabular-nums text-[var(--cmd-palette-item-meta)]">
            {t('scheduler.resident.memory', { mb: Math.round(status.memoryMb) })}
          </span>
        )}
        <div className="ml-auto">
          <Button
            variant="secondary"
            size="xs"
            compact
            type="button"
            aria-expanded={open}
            onClick={toggleLog}
          >
            {open ? <ChevronDown size={12} strokeWidth={2} /> : <ChevronRight size={12} strokeWidth={2} />}
            {open ? t('scheduler.resident.logHide') : t('scheduler.resident.logShow')}
          </Button>
        </div>
      </div>
      {note && (
        <p
          className="text-11 leading-relaxed text-[var(--text-secondary)]"
          title={status?.lastError ?? undefined}
        >
          {note}
        </p>
      )}
      {open && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-11 font-medium text-[var(--text-secondary)]">
              {t('scheduler.resident.logTitle')}
            </span>
            <Button
              variant="secondary"
              size="xs"
              compact
              type="button"
              disabled={loading}
              onClick={() => void loadLog()}
            >
              <span className={cn('inline-flex', loading && 'animate-spin motion-reduce:animate-none')}>
                <RefreshCw size={12} strokeWidth={2} />
              </span>
              {t('scheduler.resident.logRefresh')}
            </Button>
          </div>
          {failed ? (
            <p className="text-11 text-[var(--text-secondary)]">{t('scheduler.resident.logUnavailable')}</p>
          ) : lines.length === 0 && !loading ? (
            <p className="text-11 text-[var(--text-secondary)]">{t('scheduler.resident.logEmpty')}</p>
          ) : (
            <pre
              className={cn(
                'max-h-[320px] overflow-auto whitespace-pre-wrap break-all rounded-md px-2 py-1.5',
                'bg-[var(--chat-input-chip-bg)] text-11 leading-relaxed text-[var(--msg-assistant-text)]',
              )}
            >
              {logText}
            </pre>
          )}
        </div>
      )}
    </section>
  );
}

/** 在日志行之间插入重启分隔；越界的分界按头尾处理，不静默丢掉。 */
export function buildLogText(
  lines: readonly string[],
  markers: ReadonlyArray<{ afterLine: number; count: number }>,
  markerText: (count: number) => string,
): string {
  const sorted = [...markers].sort((a, b) => a.afterLine - b.afterLine || a.count - b.count);
  const out: string[] = [];
  let cursor = 0;
  for (const marker of sorted) {
    const at = Math.max(0, Math.min(marker.afterLine, lines.length));
    for (; cursor < at; cursor += 1) out.push(lines[cursor]);
    out.push(markerText(marker.count));
  }
  for (; cursor < lines.length; cursor += 1) out.push(lines[cursor]);
  return out.join('\n');
}
