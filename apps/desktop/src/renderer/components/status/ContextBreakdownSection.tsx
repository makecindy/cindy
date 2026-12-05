import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTokenCount } from './ContextCapacityRing';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import type {
  ContextBreakdownCategoryKey,
  ContextBreakdownResult,
} from '../../../shared/contextBreakdown';

export interface ContextBreakdownSectionProps {
  sessionId: string;
  deviceId?: string;
  remoteHostId?: string | null;
  contextTokens: number;
  contextWindow: number;
  inspectTrigger: number;
  onJumpToMessage?: () => void;
}

const CATEGORY_META: Record<
  ContextBreakdownCategoryKey,
  { labelKey: string; colorVar: string }
> = {
  user: {
    labelKey: 'ccAgent.contextRingPanel.breakdownCategoryUser',
    colorVar: 'var(--text-primary)',
  },
  assistant: {
    labelKey: 'ccAgent.contextRingPanel.breakdownCategoryAssistant',
    colorVar: 'var(--text-secondary)',
  },
  tools: {
    labelKey: 'ccAgent.contextRingPanel.breakdownCategoryTools',
    colorVar: 'var(--warning-fg)',
  },
  media: {
    labelKey: 'ccAgent.contextRingPanel.breakdownCategoryMedia',
    colorVar: 'var(--status-info)',
  },
  unattributed: {
    labelKey: 'ccAgent.contextRingPanel.breakdownCategoryUnattributed',
    colorVar: 'var(--text-tertiary)',
  },
};

export function ContextBreakdownSection({
  sessionId,
  deviceId,
  remoteHostId,
  contextTokens,
  contextWindow,
  inspectTrigger,
  onJumpToMessage,
}: ContextBreakdownSectionProps) {
  const { t } = useTranslation();
  const [breakdown, setBreakdown] = useState<ContextBreakdownResult | null>(null);
  const reqSeqRef = useRef(0);

  // Reset breakdown immediately on session switch to prevent displaying cross-session data
  useEffect(() => {
    setBreakdown(null);
  }, [sessionId]);

  useEffect(() => {
    // Only inspect local session when inspection is actively requested
    if (deviceId || remoteHostId || !sessionId || inspectTrigger <= 0) {
      return;
    }

    const seq = ++reqSeqRef.current;
    let active = true;

    const fetchBreakdown = async () => {
      try {
        const fetcher = window.electronAPI?.maker?.getContextBreakdown;
        if (!fetcher) return;

        const result = await fetcher(sessionId, {
          reportedContextTokens: contextTokens,
          reportedContextWindow: contextWindow,
        });

        if (!active || seq !== reqSeqRef.current) return;
        setBreakdown(result ?? null);
      } catch {
        if (!active || seq !== reqSeqRef.current) return;
        // Graceful silent degradation on query failure
      }
    };

    fetchBreakdown();

    return () => {
      active = false;
    };
  }, [sessionId, deviceId, remoteHostId, contextTokens, contextWindow, inspectTrigger]);

  // Render nothing until valid breakdown data arrives (zero loading spinner / flicker)
  if (
    deviceId ||
    remoteHostId ||
    !breakdown ||
    breakdown.sessionId !== sessionId ||
    (breakdown.totalBasisTokens <= 0 && breakdown.topItems.length === 0)
  ) {
    return null;
  }

  const activeCategories = breakdown.categories.filter((cat) => cat.estimatedTokens > 0);

  return (
    <div
      className="space-y-3 border-t border-[var(--border-default)] pt-3"
      data-testid="context-breakdown-section"
    >
      {/* Header row: title and estimated badge */}
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-12 font-medium text-[var(--text-primary)]">
          {t('ccAgent.contextRingPanel.breakdownTitle')}
        </h4>
        <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium text-[var(--text-tertiary)]">
          {t('ccAgent.contextRingPanel.breakdownEstimated')}
        </span>
      </div>

      {/* Segmented horizontal bar */}
      {activeCategories.length > 0 && (
        <div
          role="figure"
          aria-label={t('ccAgent.contextRingPanel.breakdownTitle')}
          className="h-1.5 flex gap-0.5 overflow-hidden rounded-full bg-[var(--msg-tool-card-border)]"
        >
          {activeCategories.map((cat) => {
            const meta = CATEGORY_META[cat.key] ?? {
              labelKey: 'ccAgent.contextRingPanel.breakdownTitle',
              colorVar: 'var(--text-tertiary)',
            };
            const pct = Math.round(cat.share * 100);
            return (
              <div
                key={cat.key}
                className="h-full rounded-[2px] transition-[width]"
                style={{
                  width: `${Math.max(0.5, cat.share * 100)}%`,
                  backgroundColor: meta.colorVar,
                }}
                title={`${t(meta.labelKey)}: ~${formatTokenCount(cat.estimatedTokens)} (${pct}%)`}
              />
            );
          })}
        </div>
      )}

      {/* 2-column legend */}
      {activeCategories.length > 0 && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-11">
          {activeCategories.map((cat) => {
            const meta = CATEGORY_META[cat.key] ?? {
              labelKey: 'ccAgent.contextRingPanel.breakdownTitle',
              colorVar: 'var(--text-tertiary)',
            };
            const pct = Math.round(cat.share * 100);
            return (
              <div key={cat.key} className="flex min-w-0 items-center justify-between gap-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="h-2 w-2 shrink-0 rounded-[2px]"
                    style={{ backgroundColor: meta.colorVar }}
                    aria-hidden="true"
                  />
                  <span className="truncate text-[var(--text-secondary)]">
                    {t(meta.labelKey)}
                  </span>
                </div>
                <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">
                  ~{formatTokenCount(cat.estimatedTokens)} ({pct}%)
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Top context items */}
      {breakdown.topItems.length > 0 && (
        <div className="space-y-1.5 pt-1">
          <div className="text-11 font-medium text-[var(--text-tertiary)]">
            {t('ccAgent.contextRingPanel.breakdownTopItems')}
          </div>
          <div className="space-y-1">
            {breakdown.topItems.map((item, index) => {
              const itemLabel =
                item.category === 'tools'
                  ? item.label || t('ccAgent.contextRingPanel.breakdownCategoryTools')
                  : CATEGORY_META[item.category]
                    ? t(CATEGORY_META[item.category].labelKey)
                    : item.label || t('ccAgent.contextRingPanel.breakdownCategoryAssistant');
              const pct = Math.round(item.share * 100);

              return (
                <button
                  key={`${item.clientId}-${index}`}
                  type="button"
                  onClick={() => {
                    requestChatTaskFocus(sessionId, item.clientId);
                    onJumpToMessage?.();
                  }}
                  title={t('ccAgent.contextRingPanel.breakdownJumpHint')}
                  className="w-full rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[hsl(var(--sidebar-item-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1 text-12 font-medium text-[var(--text-primary)]">
                      <span className="truncate">{itemLabel}</span>
                      {typeof item.mediaCount === 'number' && item.mediaCount > 0 && (
                        <span className="shrink-0 text-10 tabular-nums text-[var(--text-tertiary)]">
                          ({item.mediaCount})
                        </span>
                      )}
                      {item.truncated && (
                        <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium text-[var(--text-tertiary)]">
                          {t('ccAgent.contextRingPanel.breakdownTruncatedBadge')}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 text-11 tabular-nums text-[var(--text-secondary)]">
                      ~{formatTokenCount(item.estimatedTokens)} {pct}%
                    </span>
                  </div>
                  {item.preview ? (
                    <div className="mt-0.5 truncate text-11 text-[var(--text-secondary)]">
                      {item.preview}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Partial-estimate note when tool outputs were truncated */}
      {breakdown.hasTruncatedToolResults && (
        <p className="text-11 leading-relaxed text-[var(--text-tertiary)]">
          {t('ccAgent.contextRingPanel.breakdownTruncatedNote')}
        </p>
      )}

      {/* Local estimate footer note */}
      <p className="text-11 leading-relaxed text-[var(--text-tertiary)]">
        {t('ccAgent.contextRingPanel.breakdownNote')}
      </p>
    </div>
  );
}
