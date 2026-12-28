import { pickFileIcon } from '@/components/ui/file-type-icon';
import { Button } from '@/components/ui/button';

import { SkillDetailResizeHandle, SkillDetailPage, SkillDetailHeader, SkillDetailColumns, SkillDetailSidebar, SkillDetailContent } from './components/SkillDetailLayout';
import { skillDetailReturnRoute, withSkillDetailReturn } from './lib/detailRoutes';
import { hasPublishableChanges } from './lib/publishUpdateState';
import { LocalSkillControls } from './components/LocalSkillControls';
import { OfficialSkillBadge } from './components/OfficialSkillBadge';

import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, AlertTriangle, ArrowUp, Bot, CheckCircle, ChevronDown, ChevronRight, Clock3, Folder, FolderOpen, Globe, type LucideIcon, Package, Pencil, Save, Search, SquareTerminal, Upload, X } from 'lucide-react';
import { type CSSProperties, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UNSAFE_DataRouterContext, useBlocker, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { PlaintextEditor, type PlaintextEditorHandle } from '@/components/markdown/PlaintextEditor';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useCCSessions } from '@/hooks/useCCSessions';
import { plainTextToTiptapDoc, saveDraft as saveComposerDraft } from '@/lib/composerDraftStore';
import { createLogger } from '@/lib/logger';
import { buildFence, detectRenderable } from '@/lib/textPreview';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { rememberCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { resolveDirectLocalSessionDefaults } from '@/features/cc-agent/lib/directLocalSessionDefaults';
import { useMetaColumnResize } from './hooks/useMetaColumnResize';
import { invalidateHash, useSkillFolderHash } from './hooks/useSkillFolderHash';
import { useSkillPublishComparison } from './hooks/useSkillPublishComparison';
import {
  clearHistory,
  clearLastEntryId,
  refresh as refreshSkillhub,
  setLastEntryId,
  useSkillhub,
} from './hooks/useSkillhub';
import { triggerIncrementalSync } from './hooks/useSkillSync';
import { type DetailState, deriveDetailActionState, deriveDetailState } from './lib/detailButtons';
import {
  buildLocalSkillRoute,
  findLocalSkillByPath,
  findLocalSkillRouteEntry,
} from './lib/localRoutes';
import { builtInSkillDescriptionKey } from './lib/builtInSkillPresentation';
import { isMarketDeleted as checkMarketDeleted, getCachedInfo, invalidate as invalidateInfo, refreshInfo } from './lib/infoDedupe';
import {
  activePublishedReviewFromVersions,
  activePublishedReviewVersion,
  effectivePublishedStatus,
  effectivePublishedStatusVersion,
  isEffectiveActivePublishedReview,
  publishedStatusLabelKey,
  rejectedPublishedReviewFromVersions,
} from './lib/publishedStatus';
import { isPassingScanStatus } from './lib/scanStatus';
import {
  beginUsageSummaryRequest,
  buildUsageSummaryRequest,
  type SkillUsagePanelState,
  settleUsageSummaryFailure,
  settleUsageSummarySuccess,
} from './lib/skillUsageState';
import { buildRecentTrendRows, formatLocalDayKey } from './lib/skillUsageTrend';
import { type SkillUsageVersionComparison, selectSkillUsageVersionComparison } from './lib/skillUsageViewModel';
import { PublishDialog } from './PublishDialog';
import { readFrontmatterString } from './versionUtils';
import { ScanResultDialog } from './ScanResultDialog';
import { useSkillhubIdentityPolicy } from './hooks/useSkillhubIdentityPolicy';
import { useSkillhubTarget, useSkillhubBrowseApi } from './SkillhubTargetContext';
import { usePublicationFeedback, useRejectionFeedback } from './hooks/useRejectionFeedback';
import { shouldHandlePublishProgressEvent } from './lib/publishProgressFilter';
import { SkillhubDiffPanel } from './SkillhubDiffPanel';
import { SkillPublishComparisonNotice } from './SkillPublishUpdateHint';

const log = createLogger('SkillhubDetailView');
const latestWriteByPath = new Map<string, symbol>();

const MD_EXTENSION_RE = /\.md$/i;

import {
  deleteCachedContent,
  getCachedContent,
  getCachedContentError,
  hasCachedContent,
  setCachedContent as setContentCache,
  setCachedContentError as setContentErrorCache,
} from './lib/skillContentCache';

const KIND_LABEL: Record<SkillhubKind, string> = {
  skill: 'Skill',
  command: 'Cmd',
  agent: 'Agent',
};

const KIND_ICON: Record<SkillhubKind, LucideIcon> = {
  skill: Package,
  command: SquareTerminal,
  agent: Bot,
};

function KindChip({ kind }: { kind: SkillhubKind }) {
  const Icon = KIND_ICON[kind];
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 whitespace-nowrap',
        'bg-[var(--settings-btn-secondary-bg)] text-[var(--msg-assistant-text)]',
      )}
    >
      <Icon size={11} className="shrink-0 text-[var(--settings-theme-icon)]" />
      <span className="relative top-[0.5px] text-11 font-medium leading-none">{KIND_LABEL[kind]}</span>
    </span>
  );
}

function ScopeChip({ scope }: { scope: SkillhubScope }) {
  const { t } = useTranslation();
  const Icon = scope === 'global' ? Globe : FolderOpen;
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 whitespace-nowrap',
        'bg-[var(--settings-btn-secondary-bg)] text-[var(--msg-assistant-text)]',
      )}
    >
      <Icon size={11} className="shrink-0 text-[var(--settings-theme-icon)]" />
      <span className="relative top-[0.5px] text-11 font-medium leading-none">
        {scope === 'global' ? t('skillhub.detail.scopeGlobal') : t('skillhub.detail.scopeProject')}
      </span>
    </span>
  );
}

function joinPath(parent: string, child: string): string {
  const sep = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  return parent.endsWith(sep) ? `${parent}${child}` : `${parent}${sep}${child}`;
}

function ClampedText({ value }: { value: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const measureRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    setOverflows(node.scrollHeight - node.clientHeight > 1);
  }, []);
  return (
    <div className="flex flex-col gap-1">
      <div
        ref={measureRef}
        className={cn(
          'whitespace-pre-wrap break-words text-sm leading-[1.5]',
          'text-[var(--msg-assistant-text)]',
          !expanded && 'line-clamp-6',
        )}
      >
        {value}
      </div>
      {(overflows || expanded) && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className={cn(
            'self-start text-xs font-medium',
            'text-[var(--settings-section-desc)] hover:text-[var(--msg-assistant-text)]',
          )}
        >
          {expanded ? t('skillhub.detail.showLess') : t('skillhub.detail.showMore')}
        </button>
      )}
    </div>
  );
}

function FrontmatterPanel({ entry }: { entry: SkillhubSkill }) {
  const { t } = useTranslation();
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-xs font-medium uppercase tracking-wider text-[var(--cmd-palette-item-meta)]">
        {t('skillhub.detail.frontmatterTitle')}
      </h3>
      {entry.parseError ? (
        <p className="text-sm text-[var(--cmd-palette-item-meta)]">
          {t('skillhub.detail.frontmatterParseFailed', { error: entry.parseError })}
        </p>
      ) : entry.frontmatter && Object.keys(entry.frontmatter).length > 0 ? (
        <dl className="flex flex-col gap-3">
          {Object.entries(entry.frontmatter).map(([k, v]) => {
            const descriptionKey = k === 'description'
              ? builtInSkillDescriptionKey(entry)
              : undefined;
            const displayValue = descriptionKey ? t(descriptionKey) : v;
            const isLongTextField = k === 'description' && typeof displayValue === 'string';
            return (
              <div key={k} className="flex flex-col gap-1">
                <dt className="text-xs text-[var(--cmd-palette-item-meta)]">{k}</dt>
                <dd>
                  {isLongTextField ? (
                    <ClampedText value={displayValue as string} />
                  ) : (
                    <span className="whitespace-pre-wrap break-words text-sm text-[var(--msg-assistant-text)]">
                      {typeof displayValue === 'string'
                        ? displayValue
                        : JSON.stringify(displayValue)}
                    </span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      ) : (
        <p className="text-sm text-[var(--cmd-palette-item-meta)]">{t('skillhub.detail.frontmatterEmpty')}</p>
      )}
    </section>
  );
}

interface SkillUsagePanelProps {
  summary: SkillUsageSummary | null;
  loading: boolean;
  error: string | null;
  diagnoseLoading: boolean;
  diagnoseDisabled: boolean;
  todayKey: string;
  onDiagnose: () => void;
}

function SkillUsagePanel({
  summary,
  loading,
  error,
  diagnoseLoading,
  diagnoseDisabled,
  todayKey,
  onDiagnose,
}: SkillUsagePanelProps) {
  const { t, i18n } = useTranslation();
  const formatterLocale = i18n.resolvedLanguage ?? i18n.language;
  const decimalFormatter = useMemo(
    () => new Intl.NumberFormat(formatterLocale, { maximumFractionDigits: 1 }),
    [formatterLocale],
  );
  const percentFormatter = useMemo(
    () => new Intl.NumberFormat(formatterLocale, { style: 'percent', maximumFractionDigits: 0 }),
    [formatterLocale],
  );
  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(formatterLocale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }),
    [formatterLocale],
  );

  const formatAverage = (value: number) => decimalFormatter.format(value);
  const formatRate = (value: number | null) => (value === null ? t('skillhub.detail.usageNoData') : percentFormatter.format(value));
  const formatDate = (value: number | null) => {
    if (!value) return t('skillhub.detail.usageNever');
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return t('skillhub.detail.usageNever');
    return dateFormatter.format(date);
  };
  const formatByteSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    return `${formatAverage(bytes / 1024)} KB`;
  };
  const formatDocumentSize = (size: SkillUsageDocumentSize) =>
    t('skillhub.detail.usageDocumentSizeValue', {
      size: formatByteSize(size.byteCount),
      tokens: decimalFormatter.format(size.estimatedTokenCount),
    });
  const formatAgentBreakdownTooltip = (title: string, value: string, breakdown: SkillUsageAgentBreakdown) => (
    <SkillUsageTooltipFrame title={title} value={value}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
        <SkillUsageTooltipCount
          label={t('skillhub.detail.usageDiagnosisClaude')}
          value={t('skillhub.detail.usageCount', { count: breakdown.claude })}
        />
        <SkillUsageTooltipCount
          label={t('skillhub.detail.usageDiagnosisCodex')}
          value={t('skillhub.detail.usageCount', { count: breakdown.codex })}
        />
        <SkillUsageTooltipCount
          label={t('skillhub.detail.usageAgentPi')}
          value={t('skillhub.detail.usageCount', { count: breakdown.pi ?? 0 })}
        />
        <SkillUsageTooltipCount
          label={t('skillhub.detail.usageAgentPluginEngine')}
          value={t('skillhub.detail.usageCount', { count: breakdown.acp ?? 0 })}
        />
      </div>
    </SkillUsageTooltipFrame>
  );
  const formatReadObservation = (observation: SkillUsageReadObservation) => formatRate(observation.shortWindowRereadRate);
  const readObservationTooltip = (observation: SkillUsageReadObservation) => (
    <SkillUsageTooltipFrame
      title={t('skillhub.detail.usageReadObservation')}
      value={formatRate(observation.shortWindowRereadRate)}
    >
      <p>{t('skillhub.detail.usageReadObservationTooltip')}</p>
    </SkillUsageTooltipFrame>
  );
  const formatVersionComparison = (comparison: SkillUsageVersionComparison) => {
    switch (comparison.status) {
      case 'no_current':
        return t('skillhub.detail.usageVersionNoCurrent');
      case 'no_previous':
        return t('skillhub.detail.usageVersionNoPrevious');
      case 'current_low_sample':
        return t('skillhub.detail.usageVersionCurrentLowSample');
      case 'previous_low_sample':
        return t('skillhub.detail.usageVersionPreviousLowSample');
      case 'comparable':
        return t('skillhub.detail.usageVersionComparable');
    }
  };
  const versionComparisonTooltip = (comparison: SkillUsageVersionComparison): ReactNode => {
    const title = t('skillhub.detail.usageVersionComparisonTitle');
    const value = formatVersionComparison(comparison);
    switch (comparison.status) {
      case 'no_current':
        return (
          <SkillUsageTooltipFrame title={title} value={value}>
            <p>{t('skillhub.detail.usageVersionNoCurrentTooltip')}</p>
          </SkillUsageTooltipFrame>
        );
      case 'no_previous':
        return (
          <SkillUsageTooltipFrame title={title} value={value}>
            <p>{t('skillhub.detail.usageVersionNoPreviousTooltip')}</p>
          </SkillUsageTooltipFrame>
        );
      case 'current_low_sample':
        return (
          <SkillUsageTooltipFrame title={title} value={value}>
            <p>{t('skillhub.detail.usageVersionCurrentLowSampleTooltip')}</p>
          </SkillUsageTooltipFrame>
        );
      case 'previous_low_sample':
        return (
          <SkillUsageTooltipFrame title={title} value={value}>
            <p>{t('skillhub.detail.usageVersionPreviousLowSampleTooltip')}</p>
          </SkillUsageTooltipFrame>
        );
      case 'comparable':
        return (
          <SkillUsageTooltipFrame title={title} value={value}>
            <p>{t('skillhub.detail.usageVersionComparableTooltip')}</p>
            <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-1 border-t border-[var(--cmd-palette-border)] pt-1.5">
              <span />
              <span className="text-right text-11 opacity-70">
                {t('skillhub.detail.usageVersionMetricCurrent')}
              </span>
              <span className="text-right text-11 opacity-70">
                {t('skillhub.detail.usageVersionMetricPrevious')}
              </span>
              <SkillUsageTooltipMetric
                label={t('skillhub.detail.usageVersionMetricToolCalls')}
                current={formatAverage(comparison.current.averageToolCalls)}
                previous={formatAverage(comparison.previous.averageToolCalls)}
              />
              <SkillUsageTooltipMetric
                label={t('skillhub.detail.usageVersionMetricRepeatedCalls')}
                current={formatAverage(comparison.current.averageRepeatedToolCalls)}
                previous={formatAverage(comparison.previous.averageRepeatedToolCalls)}
              />
              <SkillUsageTooltipMetric
                label={t('skillhub.detail.usageVersionMetricCommandFailureRate')}
                current={formatRate(comparison.current.commandFailureRate)}
                previous={formatRate(comparison.previous.commandFailureRate)}
              />
            </div>
          </SkillUsageTooltipFrame>
        );
    }
  };
  const versionComparison = useMemo(
    () => summary ? selectSkillUsageVersionComparison(summary) : null,
    [summary],
  );
  const trendRows = useMemo(
    () => (summary?.trend.length ? buildRecentTrendRows(summary.trend, todayKey) : []),
    [summary?.trend, todayKey],
  );
  const trendMaxUseCount = Math.max(0, ...trendRows.map((point) => point.useCount));
  const trendActiveDayCount = trendRows.filter((point) => point.useCount > 0).length;
  const trendLast7UseCount = trendRows.slice(-7).reduce((total, point) => total + point.useCount, 0);
  const trendPeakUseCount = trendRows.reduce((max, point) => Math.max(max, point.useCount), 0);
  const trendChartHeight = 48;
  const canDiagnose = !error && !!summary && summary.totalUseCount > 0;

  return (
    <section className="flex flex-col gap-3 border-t border-[var(--cmd-palette-border)] pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wider text-[var(--cmd-palette-item-meta)]">
          {t('skillhub.detail.usageTitle')}
        </h3>
        {loading && <Spinner size={13} className="text-[var(--settings-theme-icon)]" />}
      </div>

      {error ? (
        <p className="text-xs leading-relaxed text-[var(--cmd-palette-item-meta)]">
          {t('skillhub.detail.usageFailed', { message: error })}
        </p>
      ) : loading && !summary ? (
        <p className="text-xs leading-relaxed text-[var(--cmd-palette-item-meta)]">
          {t('skillhub.detail.usageLoading')}
        </p>
      ) : !summary || summary.totalUseCount === 0 ? (
        <p className="text-xs leading-relaxed text-[var(--cmd-palette-item-meta)]">
          {t('skillhub.detail.usageEmpty')}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 gap-2">
            <SkillUsageStat
              label={t('skillhub.detail.usageCurrentCount')}
              value={t('skillhub.detail.usageCount', { count: summary.currentDocumentVersionUseCount })}
              tooltip={formatAgentBreakdownTooltip(
                t('skillhub.detail.usageCurrentCount'),
                t('skillhub.detail.usageCount', { count: summary.currentDocumentVersionUseCount }),
                summary.currentDocumentVersion?.agentBreakdown ?? { claude: 0, codex: 0 },
              )}
            />
            <SkillUsageStat
              label={t('skillhub.detail.usageTotalCount')}
              value={t('skillhub.detail.usageCount', { count: summary.totalUseCount })}
              tooltip={formatAgentBreakdownTooltip(
                t('skillhub.detail.usageTotalCount'),
                t('skillhub.detail.usageCount', { count: summary.totalUseCount }),
                summary.agentBreakdown,
              )}
            />
          </div>

          <dl className="flex flex-col rounded-xl border border-[var(--cmd-palette-border)] px-3 py-2 text-xs">
            <SkillUsageFactRow label={t('skillhub.detail.usageLatestSeen')}>
              <span className="block truncate">{formatDate(summary.latestSeenAt)}</span>
            </SkillUsageFactRow>
            {summary.currentDocumentSize && (
              <SkillUsageFactRow label={t('skillhub.detail.usageDocumentSize')}>
                <span className="block truncate">
                  {formatDocumentSize(summary.currentDocumentSize)}
                </span>
              </SkillUsageFactRow>
            )}
            {summary.readObservation.fileReadCount > 0 && (
              <SkillUsageFactRow label={t('skillhub.detail.usageReadObservation')}>
                <Tip
                  text={readObservationTooltip(summary.readObservation)}
                  contentClassName="w-[280px] max-w-[280px] px-3 py-2.5 [word-break:normal]"
                >
                  <button
                    type="button"
                    className="inline-block max-w-full cursor-help truncate rounded-sm bg-transparent p-0 text-right font-medium text-inherit underline decoration-[var(--cmd-palette-item-meta)] decoration-dotted underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    {formatReadObservation(summary.readObservation)}
                  </button>
                </Tip>
              </SkillUsageFactRow>
            )}
            {versionComparison && versionComparison.status !== 'no_current' && (
              <SkillUsageFactRow label={t('skillhub.detail.usageVersionComparisonTitle')}>
                <Tip
                  text={versionComparisonTooltip(versionComparison)}
                  contentClassName="w-[300px] max-w-[300px] px-3 py-2.5 [word-break:normal]"
                >
                  <button
                    type="button"
                    className="inline-block max-w-full cursor-help truncate rounded-sm bg-transparent p-0 text-right font-medium text-inherit underline decoration-[var(--cmd-palette-item-meta)] decoration-dotted underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    {formatVersionComparison(versionComparison)}
                  </button>
                </Tip>
              </SkillUsageFactRow>
            )}
          </dl>

          {canDiagnose && (
            <Button
              variant="cta"
              size="md"
              compact
              loading={diagnoseLoading}
              type="button"
              onClick={onDiagnose}
              disabled={diagnoseDisabled || diagnoseLoading}
              className="w-full"
            >
              {diagnoseLoading ? <Spinner size={13} /> : <Search size={13} className="shrink-0" />}
              <span className="truncate">
                {diagnoseLoading
                  ? t('skillhub.detail.usageDiagnosisStarting')
                  : t('skillhub.detail.usageDiagnose')}
              </span>
            </Button>
          )}

          <div className="flex flex-col gap-2 rounded-xl border border-[var(--cmd-palette-border)] px-3 py-2.5">
            <p className="text-xs font-medium text-[var(--msg-assistant-text)]">
              {t('skillhub.detail.usageTrendTitle')}
            </p>
            {trendRows.length === 0 ? (
              <p className="text-xs leading-relaxed text-[var(--cmd-palette-item-meta)]">
                {t('skillhub.detail.usageTrendEmpty')}
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                <div
                  role="img"
                  aria-label={t('skillhub.detail.usageTrendChartLabel')}
                  className="flex h-14 items-end gap-0.5 border-b border-[var(--cmd-palette-border)]"
                >
                  {trendRows.map((point) => {
                    const height =
                      point.useCount > 0 && trendMaxUseCount > 0
                        ? Math.max(4, Math.round((point.useCount / trendMaxUseCount) * trendChartHeight))
                        : 0;
                    const countLabel = t('skillhub.detail.usageCount', { count: point.useCount });
                    return (
                      <Tip
                        key={point.day}
                        text={(
                          <div className="grid min-w-[8rem] grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                            <span className="truncate text-11 text-[var(--text-secondary)]">
                              {point.day}
                            </span>
                            <span className="text-xs font-medium text-[var(--text-primary)]">
                              {countLabel}
                            </span>
                          </div>
                        )}
                        contentClassName="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2 text-[var(--text-primary)] shadow-none dark:border-[var(--border-default)] [word-break:normal]"
                        delay={150}
                      >
                        <div
                          className="flex h-full min-w-0 flex-1 items-end"
                        >
                          <div
                            className={cn(
                              'w-full',
                              point.useCount > 0
                                ? 'bg-[var(--msg-assistant-text)]'
                                : 'bg-transparent',
                            )}
                            style={{ height: `${height}px` }}
                          />
                        </div>
                      </Tip>
                    );
                  })}
                </div>
                <div className="flex justify-between text-10 text-[var(--cmd-palette-item-meta)]">
                  <span>{trendRows[0]?.day.slice(5)}</span>
                  <span>{trendRows.at(-1)?.day.slice(5)}</span>
                </div>
                <ul className="sr-only">
                  {trendRows.map((point) => (
                    <li key={point.day}>
                      {point.day}: {t('skillhub.detail.usageCount', { count: point.useCount })}
                    </li>
                  ))}
                </ul>
                <div className="grid grid-cols-3 gap-2 border-t border-[var(--cmd-palette-border)] pt-2">
                  <SkillUsageMetric
                    label={t('skillhub.detail.usageTrendLast7')}
                    value={t('skillhub.detail.usageCount', { count: trendLast7UseCount })}
                  />
                  <SkillUsageMetric
                    label={t('skillhub.detail.usageTrendPeak')}
                    value={t('skillhub.detail.usageCount', { count: trendPeakUseCount })}
                    align="center"
                  />
                  <SkillUsageMetric
                    label={t('skillhub.detail.usageTrendActiveDays')}
                    value={t('skillhub.detail.usageDayCount', { count: trendActiveDayCount })}
                    align="right"
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function useLocalTodayKey(): string {
  const [todayKey, setTodayKey] = useState(() => formatLocalDayKey(new Date()));

  useEffect(() => {
    let timer: number | null = null;
    const scheduleNextDay = () => {
      const now = new Date();
      const nextDay = new Date(now);
      nextDay.setHours(24, 0, 0, 0);
      const delay = Math.max(1_000, nextDay.getTime() - now.getTime() + 1_000);
      timer = window.setTimeout(() => {
        setTodayKey(formatLocalDayKey(new Date()));
        scheduleNextDay();
      }, delay);
    };
    scheduleNextDay();
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  return todayKey;
}

function SkillUsageStat({ label, value, tooltip }: { label: string; value: string; tooltip?: ReactNode }) {
  const content = (
    <>
      <span className="truncate text-11 leading-4 text-[var(--cmd-palette-item-meta)]">{label}</span>
      <span className="truncate text-base font-medium leading-5 text-[var(--msg-assistant-text)]">{value}</span>
    </>
  );
  if (!tooltip) {
    return (
      <div className="flex min-w-0 flex-col gap-1 rounded-xl bg-[var(--settings-btn-secondary-bg)] px-3 py-2.5">
        {content}
      </div>
    );
  }
  return (
    <Tip text={tooltip} contentClassName="w-[220px] max-w-[220px] px-3 py-2.5 [word-break:normal]">
      <button
        type="button"
        className={cn(
          'flex min-w-0 w-full cursor-help flex-col gap-1 rounded-xl bg-[var(--settings-btn-secondary-bg)] px-3 py-2.5 text-left',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        )}
      >
        {content}
      </button>
    </Tip>
  );
}

function SkillUsageFactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3 py-1">
      <dt className="min-w-0 truncate text-[var(--cmd-palette-item-meta)]">{label}</dt>
      <dd className="min-w-0 max-w-[11rem] text-right font-medium text-[var(--msg-assistant-text)]">
        {children}
      </dd>
    </div>
  );
}

function SkillUsageTooltipFrame({ title, value, children }: { title: string; value: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start justify-between gap-3 border-b border-[var(--cmd-palette-border)] pb-1.5">
        <span className="min-w-0 truncate text-11 font-medium uppercase tracking-wide opacity-70">{title}</span>
        <span className="max-w-[9rem] shrink-0 truncate text-right text-xs font-medium">{value}</span>
      </div>
      <div className="flex flex-col gap-1.5 text-xs leading-relaxed opacity-90">
        {children}
      </div>
    </div>
  );
}

function SkillUsageTooltipMetric({ label, current, previous }: { label: string; current: string; previous: string }) {
  return (
    <>
      <span className="min-w-0 truncate opacity-80">{label}</span>
      <span className="text-right font-medium">{current}</span>
      <span className="text-right font-medium">{previous}</span>
    </>
  );
}

function SkillUsageTooltipCount({ label, value }: { label: string; value: string }) {
  return (
    <>
      <span className="min-w-0 truncate opacity-80">{label}</span>
      <span className="text-right font-medium">{value}</span>
    </>
  );
}

function SkillUsageMetric({ label, value, align = 'left' }: { label: string; value: string; align?: 'left' | 'center' | 'right' }) {
  return (
    <div
      className={cn(
        'min-w-0',
        align === 'center' && 'text-center',
        align === 'right' && 'text-right',
      )}
    >
      <div className="truncate text-11 text-[var(--cmd-palette-item-meta)]">{label}</div>
      <div className="truncate text-xs font-medium text-[var(--msg-assistant-text)]">{value}</div>
    </div>
  );
}

type DiagnosisAgentKind = 'cc' | 'codex';

interface DiagnosisAgentPickerDialogProps {
  open: boolean;
  loading: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (agentKind: DiagnosisAgentKind) => void;
}

function DiagnosisAgentPickerDialog({
  open,
  loading,
  onOpenChange,
  onSelect,
}: DiagnosisAgentPickerDialogProps) {
  const { t } = useTranslation();

  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => { if (!loading) onOpenChange(nextOpen); }}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
          style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
        />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal w-full max-w-[420px] -translate-x-1/2 -translate-y-1/2',
            'p-5',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
        >
          <Dialog.Title className="text-base font-medium text-[var(--msg-assistant-text)]">
            {t('skillhub.detail.usageDiagnosisAgentTitle')}
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-sm leading-relaxed text-[var(--cmd-palette-item-meta)]">
            {t('skillhub.detail.usageDiagnosisAgentDescription')}
          </Dialog.Description>
          {loading && (
            <div
              role="status"
              className="mt-3 flex items-center gap-2 text-xs text-[var(--cmd-palette-item-meta)]"
            >
              <Spinner size={13} />
              <span>{t('skillhub.detail.usageDiagnosisStarting')}</span>
            </div>
          )}

          <div className="mt-5 grid grid-cols-2 gap-3">
            <DiagnosisAgentOption
              icon={Bot}
              title={t('skillhub.detail.usageDiagnosisClaude')}
              disabled={loading}
              onClick={() => onSelect('cc')}
            />
            <DiagnosisAgentOption
              icon={SquareTerminal}
              title={t('skillhub.detail.usageDiagnosisCodex')}
              disabled={loading}
              onClick={() => onSelect('codex')}
            />
          </div>

          <div className="mt-5 flex justify-end">
            <Button
              variant="secondary"
              size="md"
              compact
              type="button"
              disabled={loading}
              onClick={() => onOpenChange(false)}
            >
              {t('skillhub.detail.usageDiagnosisCancel')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function DiagnosisAgentOption({
  icon: Icon,
  title,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex min-h-[84px] flex-col items-start justify-between gap-2 rounded-xl border p-3 text-left',
        'border-[var(--cmd-palette-border)] bg-[var(--surface-elevated)]',
        'hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        'disabled:cursor-not-allowed disabled:opacity-60',
      )}
    >
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--settings-btn-secondary-bg)] text-[var(--msg-assistant-text)]">
        <Icon size={16} />
      </span>
      <span className="text-sm font-medium text-[var(--msg-assistant-text)]">{title}</span>
    </button>
  );
}

interface FileTreeRowProps {
  entry: SkillhubFileEntry;
  parentDir: string;
  depth: number;
  currentPath: string | null;
  onSelectFile: (filePath: string) => void;
}
function FileTreeRow({ entry, parentDir, depth, currentPath, onSelectFile }: FileTreeRowProps) {
  const { t } = useTranslation();
  const api = useSkillhubBrowseApi();
  const fullPath = joinPath(parentDir, entry.name);
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<SkillhubFileEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadChildren = async () => {
    if (children !== null || loading) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.listChildren({ dirPath: fullPath });
      if (res.success) setChildren(res.entries ?? []);
      else setLoadError(res.error ?? t('skillhub.detail.fileTreeReadError'));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const onRowClick = () => {
    if (entry.kind === 'dir') {
      void loadChildren();
      setExpanded((e) => !e);
    } else {
      onSelectFile(fullPath);
    }
  };

  const Caret = expanded ? ChevronDown : ChevronRight;
  const TypeIcon = entry.kind === 'dir' ? (expanded ? FolderOpen : Folder) : pickFileIcon(entry.name);
  const isSelected = entry.kind !== 'dir' && currentPath === fullPath;

  return (
    <>
      <button
        type="button"
        onClick={onRowClick}
        style={{ paddingLeft: 4 + depth * 16 }}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left',
          'transition-colors',
          isSelected
            ? 'bg-[var(--settings-btn-secondary-bg)]'
            : 'hover:bg-[var(--surface-hover)]',
        )}
        title={fullPath}
      >
        {entry.kind === 'dir' ? (
          <Caret size={13} className="shrink-0 text-[var(--settings-theme-icon)]" />
        ) : (
          <span aria-hidden className="inline-block w-[13px] shrink-0" />
        )}
        <TypeIcon size={13} className="shrink-0 text-[var(--settings-theme-icon)]" />
        <span className={cn(
          'truncate font-mono text-sm',
          isSelected
            ? 'text-[var(--msg-assistant-text)]'
            : 'text-[var(--msg-assistant-text)]',
        )}>
          {entry.name}
          {entry.kind === 'dir' && '/'}
        </span>
      </button>
      {entry.kind === 'dir' && expanded && (
        <>
          {loading && (
            <p
              style={{ paddingLeft: 4 + (depth + 1) * 16 }}
              className="px-1 py-0.5 text-xs text-[var(--cmd-palette-item-meta)]"
            >
              {t('skillhub.detail.fileTreeReading')}
            </p>
          )}
          {loadError && (
            <p
              style={{ paddingLeft: 4 + (depth + 1) * 16 }}
              className="px-1 py-0.5 text-xs text-[var(--cmd-palette-item-meta)]"
            >
              {loadError}
            </p>
          )}
          {children?.length === 0 && !loading && !loadError && (
            <p
              style={{ paddingLeft: 4 + (depth + 1) * 16 }}
              className="px-1 py-0.5 text-xs text-[var(--cmd-palette-item-meta)]"
            >
              {t('skillhub.detail.fileTreeChildEmpty')}
            </p>
          )}
          {children?.map((c) => (
            <FileTreeRow
              key={c.name}
              entry={c}
              parentDir={fullPath}
              depth={depth + 1}
              currentPath={currentPath}
              onSelectFile={onSelectFile}
            />
          ))}
        </>
      )}
    </>
  );
}

function isEditOwnerActive(owner: ReturnType<typeof getDataOwnerGeneration>): boolean {
  return isDataOwnerGenerationCurrent(owner)
    || (owner.dataOwnerId !== null && isDataOwnerIdCurrent(owner));
}

function UnsavedEditDataRouterBlocker({
  active,
  ownerRef,
  requestLeave,
}: {
  active: boolean;
  ownerRef: { current: ReturnType<typeof getDataOwnerGeneration> };
  requestLeave: () => Promise<boolean>;
}) {
  const requestLeaveRef = useRef(requestLeave);
  requestLeaveRef.current = requestLeave;
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!isEditOwnerActive(ownerRef.current)) return false;
    return (
      active &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search)
    );
  });

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    let current = true;
    const settle = (allowed: boolean) => {
      if (!current) return;
      current = false;
      if (allowed && isEditOwnerActive(ownerRef.current)) blocker.proceed();
      else blocker.reset();
    };
    void requestLeaveRef.current().then(settle, () => settle(false));
    return () => { current = false; };
  }, [blocker, ownerRef]);

  return null;
}

export function SkillhubDetailView({ entryOverride, renderNavigation, onUninstalled }: {
  entryOverride?: SkillhubSkill;
  renderNavigation?: (beforeLeave: (() => Promise<boolean>) | undefined, disabled: boolean) => ReactNode;
  onUninstalled?: () => void;
} = {}) {
  const { t } = useTranslation();
  const target = useSkillhubTarget();
  const api = useSkillhubBrowseApi();
  const { user } = useAuth();
  const identityPolicy = useSkillhubIdentityPolicy(user);
  const params = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { skills, bootstrapped, loading: skillsLoading } = useSkillhub();
  const commandPath = searchParams.get('path');
  useEffect(() => {
    if (commandPath && !target) void refreshSkillhub();
  }, [commandPath, target === null]);
  const { createSession } = useCCSessions();
  const navState = location.state as { from?: string; resetHistory?: boolean; skillhubHome?: unknown } | null;
  const fromRoute = navState?.from ?? '/skillhub';
  const backTargetRoute = skillDetailReturnRoute(searchParams, fromRoute === '/skillhub/market' ? '/skillhub/market' : '/skillhub/local');
  const shouldResetHistory = navState?.resetHistory === true;
  const shouldResetHistoryRef = useRef(shouldResetHistory);
  shouldResetHistoryRef.current = shouldResetHistory;
  const metaResize = useMetaColumnResize();

  const entry = useMemo(() => {
    return entryOverride ?? findLocalSkillRouteEntry(
      skills,
      params as Record<string, string | undefined>,
      searchParams,
    );
  }, [entryOverride, params, searchParams, skills]);

  useEffect(() => {
    if (!entry || target) return;
    if (shouldResetHistoryRef.current) clearHistory();
    setLastEntryId(entry.id);
  }, [entry]);

  const goBack = async () => {
    if (editMode) {
      if (dirty || saving) {
        const ok = await requestLeaveEditMode();
        if (!ok) return;
      }
      saveTokenRef.current += 1;
      setEditMode(false);
      setDirty(false);
      setSaving(false);
      setSaveError(null);
      return;
    }
    if (target) return target.back();
    clearLastEntryId();
    clearHistory();
    navigate(backTargetRoute, { state: { skillhubHome: navState?.skillhubHome } });
  };

  const isSkill = entry?.kind === 'skill';

  const [publishOpen, setPublishOpen] = useState(false);
  const [liveScanStatus, setLiveScanStatus] = useState<{ status: string; version: string } | null>(null);

  const entryMarketName = entry?.registrySkillName ?? entry?.name;
  const publishSkill = useMemo(() => entry && entryMarketName
    ? { ...entry, name: entryMarketName } : entry, [entry, entryMarketName]);
  const entryCatalogScope = entry?.registryEntry?.catalogScope;
  const [infoResult, setInfoResult] = useState<SkillhubInfoResult | null>(
    () => (!target && entryMarketName ? getCachedInfo(entryMarketName, entryCatalogScope) : null),
  );
  const [infoLoading, setInfoLoading] = useState(false);
  const [publishTargetInfo, setPublishTargetInfo] = useState<SkillhubInfoResult | null>(
    () => (!target && entryMarketName && entryCatalogScope === 'team' ? getCachedInfo(entryMarketName) : null),
  );
  const [publishTargetLoading, setPublishTargetLoading] = useState(false);
  const [infoFetchTrigger, setInfoFetchTrigger] = useState(0);
  const { comparison: publishComparison, refresh: comparisonRefresh } = useSkillPublishComparison(!target && infoResult?.isCreator === true ? entry : null);

  const entryInfoKey = entryMarketName ? `${entryCatalogScope ?? 'default'}:${entryMarketName}` : null;
  const { result: scanResult, setResult: setScanResult } = usePublicationFeedback(entryInfoKey);
  const [trackedEntryInfoKey, setTrackedEntryInfoKey] = useState<string | null>(entryInfoKey);
  if (entryInfoKey !== trackedEntryInfoKey) {
    setTrackedEntryInfoKey(entryInfoKey);
    const cached = !target && entryMarketName ? getCachedInfo(entryMarketName, entryCatalogScope) : null;
    setInfoResult(cached);
    setPublishTargetInfo(
      !target && entryMarketName && entryCatalogScope === 'team' ? getCachedInfo(entryMarketName) : null,
    );
    setLiveScanStatus(null);
    setInfoLoading(isSkill && entry != null && cached === null);
  }

  const refreshRemoteInfo = useCallback(async (name: string, catalogScope?: StoredInstall['catalogScope']): Promise<{
    info: SkillhubInfoResult | null;
    liveScanStatus: { status: string; version: string } | null;
  }> => {
    if (target) {
      const result = await api.info(name, catalogScope);
      return { info: result.success && result.info ? result.info : null, liveScanStatus: null };
    }
    const info = await refreshInfo(name, catalogScope);
    if (!info) {
      return { info: null, liveScanStatus: null };
    }
    if (activePublishedReviewVersion(info)) {
      return { info, liveScanStatus: null };
    }
    const directStatus = effectivePublishedStatus(info);
    if (directStatus && directStatus !== 'rejected') {
      return { info, liveScanStatus: null };
    }

    const versionsRes = await window.electronAPI.skillhub.listPublishedVersions(name, catalogScope);
    if (versionsRes.success) {
      const active = activePublishedReviewFromVersions(versionsRes.versions);
      if (active) {
        return { info, liveScanStatus: { status: active.status, version: active.version } };
      }
      const rejected = rejectedPublishedReviewFromVersions(versionsRes.versions, info?.latestVersion, info?.moderationStatus);
      if (rejected) {
        return { info, liveScanStatus: { status: rejected.status, version: rejected.version } };
      }
      if (directStatus === 'rejected' && info) {
        return {
          info: {
            ...info,
            moderationStatus: undefined,
            pendingVersion: undefined,
          },
          liveScanStatus: null,
        };
      }
    }
    return { info, liveScanStatus: null };
  }, [target === null, api]);

  const remoteInfoName = isSkill ? (entryMarketName ?? null) : null;
  const remoteInfoRequest = useMemo(() => {
    if (!remoteInfoName) return null;
    return { name: remoteInfoName, catalogScope: entryCatalogScope, refreshKey: infoFetchTrigger, comparisonRefresh };
  }, [remoteInfoName, entryCatalogScope, infoFetchTrigger, comparisonRefresh]);

  useEffect(() => {
    if (!remoteInfoRequest) {
      setInfoResult(null);
      setInfoLoading(false);
      return;
    }
    let cancelled = false;
    const cached = target ? null : getCachedInfo(remoteInfoRequest.name, remoteInfoRequest.catalogScope);
    if (cached === null) setInfoLoading(true);
    refreshRemoteInfo(remoteInfoRequest.name, remoteInfoRequest.catalogScope)
      .then((result) => {
        if (cancelled) return;
        setLiveScanStatus(result.liveScanStatus);
        setInfoResult(result.info);
      })
      .catch((err) => {
        log.warn(`[DetailView/info] getInfo failed name=${remoteInfoRequest.name}`, err);
      })
      .finally(() => {
        if (!cancelled) setInfoLoading(false);
      });
    return () => { cancelled = true; };
  }, [remoteInfoRequest, refreshRemoteInfo]);

  useEffect(() => {
    if (target || !remoteInfoRequest || remoteInfoRequest.catalogScope !== 'team') {
      setPublishTargetLoading(false);
      return;
    }
    let cancelled = false;
    setPublishTargetLoading(getCachedInfo(remoteInfoRequest.name) === null);
    refreshInfo(remoteInfoRequest.name)
      .then((info) => {
        if (!cancelled) setPublishTargetInfo(info);
      })
      .catch((err) => {
        log.warn(`[DetailView/publish-target] getInfo failed name=${remoteInfoRequest.name}`, err);
      })
      .finally(() => {
        if (!cancelled) setPublishTargetLoading(false);
      });
    return () => { cancelled = true; };
  }, [remoteInfoRequest]);

  const { folderHash: localFolderHash, loading: hashLoading } = useSkillFolderHash(
    !target && isSkill ? (entry?.absolutePath ?? null) : null,
    { force: true },
  );

  const publishOpenRef = useRef(false);
  const previousPublishOpenRef = useRef(publishOpen);
  const deferredDoneRef = useRef(false);
  publishOpenRef.current = publishOpen;
  const publishProgressName = !target && isSkill ? (entryMarketName ?? null) : null;
  const publishProgressAbsolutePath = isSkill ? (entry?.absolutePath ?? null) : null;
  const publishProgressTarget = useMemo(() => {
    if (!publishProgressName || !publishProgressAbsolutePath) return null;
    return { name: publishProgressName, absolutePath: publishProgressAbsolutePath };
  }, [publishProgressName, publishProgressAbsolutePath]);
  useEffect(() => {
    if (!publishProgressTarget) return;
    const unsubscribe = window.electronAPI.skillhub.onPublishProgress((event) => {
      if (!shouldHandlePublishProgressEvent(event, publishProgressTarget.name)) return;
      if (event.phase === 'done') {
        if (event.name !== publishProgressTarget.name) return;
        if (publishOpenRef.current) {
          deferredDoneRef.current = true;
          return;
        }
        invalidateInfo(publishProgressTarget.name);
        invalidateHash(publishProgressTarget.absolutePath);
        void refreshSkillhub();
        setInfoFetchTrigger((n) => n + 1);
        return;
      }

      if (event.phase === 'scan-status') {
        if (event.name !== publishProgressTarget.name) return;
        setLiveScanStatus({ status: event.status, version: event.version });
        return;
      }

      if (event.phase === 'scan-result') {
        if (event.name !== publishProgressTarget.name) return;
        if (isPassingScanStatus(event.status)) {
          setLiveScanStatus(null);
        } else {
          setLiveScanStatus({ status: event.status, version: event.version });
        }
        invalidateInfo(publishProgressTarget.name);
        invalidateHash(publishProgressTarget.absolutePath);
        void refreshSkillhub();
        void triggerIncrementalSync([event.name]);
        setInfoFetchTrigger((n) => n + 1);
        if (!publishOpenRef.current) {
          setScanResult({ status: event.status, gates: event.gates, rejectionReason: event.rejectionReason });
        }
        return;
      }
    });
    return unsubscribe;
  }, [publishProgressTarget, setScanResult]);

  useEffect(() => {
    const wasOpen = previousPublishOpenRef.current;
    previousPublishOpenRef.current = publishOpen;
    if (publishOpen || !wasOpen || !publishProgressTarget) return;
    if (deferredDoneRef.current) {
      deferredDoneRef.current = false;
      invalidateHash(publishProgressTarget.absolutePath);
      void refreshSkillhub();
    }
    invalidateInfo(publishProgressTarget.name);
    setInfoFetchTrigger((n) => n + 1);
  }, [publishOpen, publishProgressTarget]);

  const liveScanSource = liveScanStatus
    ? {
        moderationStatus: liveScanStatus.status,
        latestVersion: liveScanStatus.version,
      }
    : null;
  const effectivePublishInfo = entryCatalogScope === 'team' ? publishTargetInfo : infoResult;
  const effectivePublishLoading = entryCatalogScope === 'team' ? publishTargetLoading : infoLoading;
  const reviewVersion = activePublishedReviewVersion(effectivePublishInfo) ?? activePublishedReviewVersion(liveScanSource);
  const isPublishedReviewing = isEffectiveActivePublishedReview(effectivePublishInfo) || isEffectiveActivePublishedReview(liveScanSource);
  const publishedStatusSource = effectivePublishedStatus(effectivePublishInfo) ? effectivePublishInfo : liveScanSource;
  const publishedStatus = effectivePublishedStatus(publishedStatusSource);
  const publishDialogPendingVersion =
    effectivePublishInfo?.pendingVersion ??
    (reviewVersion && publishedStatus
      ? { version: reviewVersion, status: publishedStatus }
      : null);

  const hashReady = !!target || !isSkill || (!hashLoading && localFolderHash !== null)
    || publishComparison.status === 'same' || publishComparison.status === 'different'
    || publishComparison.status === 'unavailable';
  const detailReady = !isSkill || (!infoLoading && !effectivePublishLoading && hashReady);

  const marketDeleted = !target && !infoLoading && checkMarketDeleted(entryMarketName ?? '', entryCatalogScope);
  const detailState = useMemo<DetailState | null>(() => {
    const state = deriveDetailState(isSkill ? entry : null, infoResult, marketDeleted);
    return state;
  }, [isSkill, entry, infoResult, marketDeleted]);
  const publishTargetDeleted = !target && !effectivePublishLoading
    && checkMarketDeleted(entryMarketName ?? '', entryCatalogScope === 'team' ? undefined : entryCatalogScope);
  const publishDetailState = useMemo<DetailState | null>(() => (
    deriveDetailState(isSkill ? entry : null, effectivePublishInfo, publishTargetDeleted)
  ), [isSkill, entry, effectivePublishInfo, publishTargetDeleted]);

  const registryEntry = entry?.registryEntry ?? null;
  const detailActionState = useMemo(
    () => deriveDetailActionState(
      detailState,
      registryEntry,
      localFolderHash,
      publishedStatus,
      !target && identityPolicy.canWrite && entry?.builtIn !== true,
      publishDetailState,
      publishComparison,
    ),
    [detailState, registryEntry, localFolderHash, publishedStatus, identityPolicy.canWrite, entry?.builtIn, publishDetailState, publishComparison, target === null],
  );
  const detailAction = detailActionState?.status ?? null;
  const isOutdated = detailActionState?.isOutdated ?? false;
  const isMineDirty = detailActionState?.isMineDirty ?? false;
  const showForeignDirtyBanner = detailActionState?.showForeignDirtyBanner ?? false;

  const rejectionFeedback = useRejectionFeedback({
    entryKey: entryInfoKey,
    name: entryMarketName ?? null,
    version: publishedStatus === 'rejected' ? effectivePublishedStatusVersion(publishedStatusSource) : null,
    canManage: !target && publishDetailState?.canManage === true,
  });

  const [diffPanelOpen, setDiffPanelOpen] = useState(false);

  const [editMode, setEditMode] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const backLabel = editMode
    ? t('skillhub.detail.back.exitEdit')
    : fromRoute === '/skillhub/market'
      ? t('skillhub.detail.back.market')
      : t('skillhub.detail.back.skillhub');
  const plaintextEditorRef = useRef<PlaintextEditorHandle>(null);
  const initialRawRef = useRef<string>('');
  const { confirm } = useConfirmDialog();

  const openPublish = useCallback(async () => {
    if (target || entry?.kind !== 'skill' || entry.builtIn || !identityPolicy.canWrite) return;

    if (isPublishedReviewing) {
      const shouldProceed = await confirm({
        title: t('skillhub.publishDialog.pendingPublishDialog.title'),
        description: t('skillhub.publishDialog.pendingPublishDialog.description'),
        confirmText: t('skillhub.publishDialog.pendingPublishDialog.abandon'),
        cancelText: t('skillhub.publishDialog.pendingPublishDialog.continueInBackground'),
      });
      if (!shouldProceed) return;
    }

    setPublishOpen(true);
  }, [entry, identityPolicy.canWrite, isPublishedReviewing, confirm, t, target === null]);

  useEffect(() => {
    if (searchParams.get('action') !== 'publish' || !detailReady
      || !hasPublishableChanges(publishComparison) || effectivePublishInfo?.isCreator !== true
      || !identityPolicy.canWrite || entry?.builtIn) return;
    setSearchParams((previous) => { const next = new URLSearchParams(previous); next.delete('action'); return next; }, { replace: true });
    void openPublish();
  }, [searchParams, setSearchParams, detailReady, publishComparison, effectivePublishInfo?.isCreator, identityPolicy.canWrite, entry?.builtIn, openPublish]);

  const [marketActionRunning, setMarketActionRunning] = useState(false);

  const handleUpdateInstalled = useCallback(async (
    latestVersion: string,
    options?: { confirmLocalChanges?: boolean },
  ) => {
    if (!entry || (target && !target.writable)) return;
    if (options?.confirmLocalChanges) {
      const ok = await confirm({
        title: t('skillhub.detail.updateDirtyDialog.title'),
        description: t('skillhub.detail.updateDirtyDialog.description', { version: latestVersion }),
        confirmText: t('skillhub.detail.updateDirtyDialog.confirm'),
        cancelText: t('skillhub.detail.updateDirtyDialog.cancel'),
      });
      if (!ok) return;
    }
    setMarketActionRunning(true);
    try {
      if (target) {
        const result = await target.mutate('update', entry, { name: entry.registrySkillName ?? entry.name,
          catalogScope: entry.registryEntry?.catalogScope, latestVersion });
        if (!target.current()) return;
        if (result.phase === 'succeeded') {
          toast.success(t('skillhub.detail.updatedToast', { name: entry.name, version: latestVersion }));
          setInfoFetchTrigger((n) => n + 1);
        } else if (result.phase === 'failed') toast.error(t('skillhub.marketCard.updateFailed'));
        return;
      }
      const res = await window.electronAPI.skillhub.install({
        name: entry.registrySkillName ?? entry.name,
        installPath: entry.absolutePath,
        version: latestVersion,
        catalogScope: entry.registryEntry?.catalogScope,
        force: true,
        skipBackup: false,
      });
      if (res.success) {
        toast.success(t('skillhub.detail.updatedToast', { name: entry.name, version: res.version }));
        invalidateHash(entry.absolutePath);
        invalidateInfo(entry.registrySkillName ?? entry.name);
        setInfoFetchTrigger((n) => n + 1);
        void refreshSkillhub();
      } else if (res.errorCode !== 'CANCELLED') {
        toast.error(t('skillhub.detail.updateFailed', { message: res.message }));
      }
    } finally {
      setMarketActionRunning(false);
    }
  }, [entry, confirm, t, target]);

  const entryId = entry?.id ?? null;
  const entryMdPath = entry?.mdPath ?? null;
  const [viewingPath, setViewingPath] = useState<string | null>(entryMdPath);
  const viewingPathRef = useRef<string | null>(viewingPath);
  viewingPathRef.current = viewingPath;
  const entryIdentityRef = useRef({ id: entryId, mdPath: entryMdPath });
  entryIdentityRef.current = { id: entryId, mdPath: entryMdPath };
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const saveTokenRef = useRef(0);
  useEffect(() => {
    saveTokenRef.current += 1;
    setViewingPath(entryMdPath);
    setEditMode(false);
    setDirty(false);
    setSaving(false);
    setSaveError(null);
    initialRawRef.current = '';
  }, [entryId, entryMdPath]);

  const [liveFiles, setLiveFiles] = useState<SkillhubFileEntry[] | null>(null);
  const liveFilesRequest = useMemo(() => {
    if (entry?.kind !== 'skill') return null;
    return { id: entry.id, dir: entry.absolutePath };
  }, [entry?.id, entry?.absolutePath, entry?.kind]);
  useEffect(() => {
    if (!liveFilesRequest) {
      setLiveFiles(null);
      return;
    }
    let cancelled = false;
    const dir = liveFilesRequest.dir;
    void api.listChildren({ dirPath: dir }).then((res) => {
      if (cancelled) return;
      if (res.success) setLiveFiles(res.entries ?? []);
    }).catch(() => { if (!cancelled) setLiveFiles([]); });
    return () => { cancelled = true; };
  }, [liveFilesRequest, api]);

  const [usageRefreshNonce, setUsageRefreshNonce] = useState(0);
  const [diagnosisStarting, setDiagnosisStarting] = useState(false);
  const [diagnosisAgentPickerOpen, setDiagnosisAgentPickerOpen] = useState(false);
  const [usageState, setUsageState] = useState<SkillUsagePanelState>({
    entryId: null,
    loading: false,
    error: null,
    summary: null,
  });
  const usageEntryId = !target && entry?.kind === 'skill' ? entry.id : null;
  const usageSkillName = entry?.kind === 'skill' ? entry.name : null;
  const usageSkillMdPath = entry?.kind === 'skill' ? entry.mdPath : null;
  const usageTodayKey = useLocalTodayKey();
  const usageRequest = useMemo(() => buildUsageSummaryRequest({
    entryId: usageEntryId,
    name: usageSkillName,
    mdPath: usageSkillMdPath,
    refreshNonce: usageRefreshNonce,
    dayKey: usageTodayKey,
  }), [usageEntryId, usageSkillName, usageSkillMdPath, usageRefreshNonce, usageTodayKey]);

  useEffect(() => {
    if (!usageRequest) {
      setUsageState({ entryId: null, loading: false, error: null, summary: null });
      return;
    }

    let cancelled = false;
    const { entryId, name, mdPath } = usageRequest;
    setUsageState((previous) => beginUsageSummaryRequest(previous, entryId));
    void window.electronAPI.skillhub.getUsageSummary({ name, mdPath })
      .then((res) => {
        if (cancelled) return;
        if (res.success) {
          setUsageState((previous) =>
            settleUsageSummarySuccess(previous, entryId, {
              refreshing: res.refreshing,
              summary: res.summary,
            })
          );
        } else {
          setUsageState((previous) => settleUsageSummaryFailure(previous, entryId, res.error));
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setUsageState((previous) =>
          settleUsageSummaryFailure(previous, entryId, err instanceof Error ? err.message : String(err))
        );
      });
    return () => { cancelled = true; };
  }, [usageRequest]);

  useEffect(() => {
    if (!usageEntryId) return;
    return window.electronAPI.skillhub.onUsageAnalyticsRefreshed(() => {
      setUsageRefreshNonce((n) => n + 1);
    });
  }, [usageEntryId]);

  const openDiagnosisAgentPicker = useCallback(() => {
    if (target || entry?.kind !== 'skill' || diagnosisStarting) return;
    setDiagnosisAgentPickerOpen(true);
  }, [diagnosisStarting, entry?.kind, target === null]);

  const handleCreateDiagnosisSession = useCallback(async (agentKind: DiagnosisAgentKind) => {
    if (target || entry?.kind !== 'skill' || diagnosisStarting) return;
    const owner = getDataOwnerGeneration();
    setDiagnosisStarting(true);
    try {
      const res = await window.electronAPI.skillhub.getUsageDiagnosisContext({
        name: entry.name,
        mdPath: entry.mdPath,
      });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!res.success) {
        toast.error(t('skillhub.detail.usageDiagnosisFailed', { message: res.error }));
        return;
      }

      const defaults = resolveDirectLocalSessionDefaults(agentKind);
      const newSession = await createSession({
        agentKind,
        workingDir: entry.absolutePath,
        workspaceKind: 'project',
        model: defaults.model,
        effort: defaults.effort,
        permissionMode: defaults.permissionMode,
        fastMode: defaults.fastMode,
        providerId: defaults.providerId,
      });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!newSession) {
        toast.error(t('skillhub.detail.usageDiagnosisCreateSessionFailed'));
        return;
      }
      rememberCreatedTaskWorkspace(owner.dataOwnerId, {
        deviceId: null,
        deviceName: null,
        remoteHostId: null,
        workingDir: entry.absolutePath,
      });

      saveComposerDraft(newSession.id, {
        text: plainTextToTiptapDoc(res.context.prompt),
        attachments: [],
      });
      setDiagnosisAgentPickerOpen(false);
      navigate(`/cc-agent/${newSession.id}`);
    } catch (err) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t('skillhub.detail.usageDiagnosisFailed', { message }));
    } finally {
      setDiagnosisStarting(false);
    }
  }, [createSession, diagnosisStarting, entry, navigate, t, target === null]);

  const router = useContext(UNSAFE_DataRouterContext);
  const editOwnerRef = useRef(getDataOwnerGeneration());
  const leaveConfirmRef = useRef<{ promise: Promise<boolean>; controller: AbortController } | null>(null);
  useEffect(() => {
    const unsubscribe = subscribeDataOwnerGeneration(() => {
      if (!isEditOwnerActive(editOwnerRef.current)) leaveConfirmRef.current?.controller.abort();
    });
    return () => {
      unsubscribe();
      leaveConfirmRef.current?.controller.abort();
    };
  }, []);

  const requestLeaveEditMode = useCallback(async (): Promise<boolean> => {
    if (!editMode || (!dirty && !saving)) return true;
    if (leaveConfirmRef.current) return leaveConfirmRef.current.promise;
    const controller = new AbortController();
    const promise = confirm({
      title: t('skillhub.detail.discardDialog.title'),
      description: t('skillhub.detail.discardDialog.description'),
      confirmText: t('skillhub.detail.discardDialog.confirm'),
      cancelText: t('skillhub.detail.discardDialog.cancel'),
    }, controller.signal);
    leaveConfirmRef.current = { promise, controller };
    try {
      return await promise;
    } finally {
      if (leaveConfirmRef.current?.controller === controller) leaveConfirmRef.current = null;
    }
  }, [editMode, dirty, saving, confirm, t]);

  const handleSelectFile = useCallback(async (filePath: string) => {
    const ok = await requestLeaveEditMode();
    if (!ok) return;
    saveTokenRef.current += 1;
    setEditMode(false);
    setDirty(false);
    setSaving(false);
    setSaveError(null);
    setViewingPath(filePath);
  }, [requestLeaveEditMode]);

  const enterEditMode = useCallback(async () => {
    if (target || !viewingPath) return;
    setSaveError(null);
    const token = saveTokenRef.current;
    try {
      const res = await window.electronAPI.skillhub.readRaw({ filePath: viewingPath });
      if (saveTokenRef.current !== token) return;
      if (!res.success) {
        toast.error(res.error ?? t('skillhub.detail.readFileFailed'));
        return;
      }
      saveTokenRef.current += 1;
      initialRawRef.current = res.content ?? '';
      editOwnerRef.current = getDataOwnerGeneration();
      setEditMode(true);
      setDirty(false);
    } catch (err) {
      if (saveTokenRef.current !== token) return;
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [viewingPath, t, target === null]);

  const saveEdit = useCallback(async () => {
    if (target || !viewingPath || !entry || !plaintextEditorRef.current) return;
    const savePath = viewingPath;
    const saveEntryId = entry.id;
    const saveEntryKind = entry.kind;
    const saveEntryMdPath = entry.mdPath;
    const saveAbsolutePath = entry.absolutePath;
    const saveOwner = getDataOwnerGeneration();
    const isMd = MD_EXTENSION_RE.test(savePath);
    const next = plaintextEditorRef.current.getValue();
    const token = ++saveTokenRef.current;
    const write = Symbol(savePath);
    const isShowingFile = () =>
      mountedRef.current
      && viewingPathRef.current === savePath
      && entryIdentityRef.current.id === saveEntryId
      && entryIdentityRef.current.mdPath === saveEntryMdPath;
    const isCurrentTarget = () => isShowingFile() && saveTokenRef.current === token;
    const reportFailure = (message: string) => {
      if (isCurrentTarget()) setSaveError(message);
      else if (isDataOwnerIdCurrent(saveOwner)) {
        toast.error(message, { title: `${t('skillhub.detail.saveFailedDefault')} · ${entry.name}` });
      }
    };

    setSaving(true);
    setSaveError(null);
    try {
      const res = await window.electronAPI.skillhub.writeFile({
        filePath: savePath,
        content: next,
      });
      if (!res.success) {
        reportFailure(res.error ?? t('skillhub.detail.saveFailedDefault'));
        return;
      }
      latestWriteByPath.set(savePath, write);
      deleteCachedContent(savePath);
      invalidateHash(saveAbsolutePath);

      const [, readRes] = await Promise.all([
        refreshSkillhub(),
        isMd
          ? window.electronAPI.skillhub.readSkill({ mdPath: savePath })
          : window.electronAPI.skillhub.readSiblingFile({ filePath: savePath }),
      ]);
      if (latestWriteByPath.get(savePath) === write) {
        if (readRes.success) {
          const body = readRes.content ?? '';
          setContentCache(savePath, body);
          if (isShowingFile()) {
            setContent(body);
            setContentError(null);
          }
        } else {
          const msg = readRes.error ?? t('skillhub.detail.readFailedAfterSave');
          setContentErrorCache(savePath, msg);
          if (isShowingFile()) {
            setContent('');
            setContentError(msg);
          }
        }
      }
      if (isMd) {
        const kind = savePath === saveEntryMdPath
          ? saveEntryKind
          : 'sibling';
        const validateRes = await window.electronAPI.skillhub.validateFrontmatter({ content: next, kind });
        if (validateRes.success && validateRes.issues.length > 0) {
          toast.warning(t('skillhub.detail.savedWithIssuesToast', {
            count: validateRes.issues.length,
            first: validateRes.issues[0].message,
          }));
        } else {
          toast.success(t('skillhub.detail.savedToast'));
        }
      } else {
        toast.success(t('skillhub.detail.savedToast'));
      }
      if (saveEntryKind === 'skill' && savePath === saveEntryMdPath && isShowingFile()) {
        setUsageRefreshNonce((n) => n + 1);
      }
      if (!isCurrentTarget()) return;

      initialRawRef.current = next;
      const latestValue = plaintextEditorRef.current?.getValue();
      if (latestValue !== undefined && latestValue !== next) {
        setDirty(true);
      } else {
        setEditMode(false);
        setDirty(false);
      }
    } catch (err) {
      reportFailure(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && saveTokenRef.current === token) {
        setSaving(false);
      }
    }
  }, [viewingPath, entry, t, target === null]);

  const cancelEdit = useCallback(async () => {
    const ok = await requestLeaveEditMode();
    if (!ok) return;
    saveTokenRef.current += 1;
    setEditMode(false);
    setDirty(false);
    setSaving(false);
    setSaveError(null);
  }, [requestLeaveEditMode]);

  const editButtonState = useMemo(() => {
    if (target || !entry || !viewingPath) {
      return { hidden: true, disabled: true, tip: '' };
    }
    if (entry.kind === 'agent') {
      return { hidden: true, disabled: true, tip: '' };
    }
    if (entry.builtIn) {
      return { hidden: true, disabled: true, tip: '' };
    }
    if (detailState?.isMine === false && detailState.origin === 'installed') {
      return { hidden: true, disabled: true, tip: '' };
    }
    if (isOutdated) {
      return { hidden: false, disabled: true, tip: t('skillhub.detail.editTipUpdateFirst') };
    }
    const isMd = MD_EXTENSION_RE.test(viewingPath);
    const renderable = detectRenderable(viewingPath);
    if (!isMd && renderable.kind !== 'code' && renderable.kind !== 'text') {
      return { hidden: false, disabled: true, tip: t('skillhub.detail.editTipBinary') };
    }
    return {
      hidden: false,
      disabled: false,
      tip: isMd ? t('skillhub.detail.editTipMarkdown') : t('skillhub.detail.editTipPlaintext'),
    };
  }, [entry, viewingPath, detailState, isOutdated, t, target === null]);

  const cachedContent = viewingPath ? getCachedContent(viewingPath) : null;
  const cachedError = viewingPath ? getCachedContentError(viewingPath) : null;
  const [content, setContent] = useState<string | null>(cachedContent);
  const [contentError, setContentError] = useState<string | null>(cachedError);
  const [loadingContent, setLoadingContent] = useState(
    cachedContent === null && cachedError === null && viewingPath !== null,
  );

  useEffect(() => {
    let cancelled = false;
    if (!viewingPath) {
      setContent(null);
      setContentError(null);
      setLoadingContent(false);
      return;
    }

    if (hasCachedContent(viewingPath)) {
      setContent(getCachedContent(viewingPath));
      setContentError(getCachedContentError(viewingPath));
      setLoadingContent(false);
      return;
    }

    setLoadingContent(true);
    setContentError(null);
    const isMarkdown = viewingPath.toLowerCase().endsWith('.md');
    const promise = isMarkdown
      ? api.readSkill({ mdPath: viewingPath })
      : api.readSiblingFile({ filePath: viewingPath });

    void promise
      .then((res) => {
        if (cancelled) return;
        if (res.success) {
          const body = res.content ?? '';
          setContentCache(viewingPath, body);
          setContent(body);
          setContentError(null);
        } else {
          const msg = res.error ?? t('skillhub.detail.readFailed');
          setContentErrorCache(viewingPath, msg);
          setContent('');
          setContentError(msg);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = target ? t('skillhub.detail.readFailed') : err instanceof Error ? err.message : String(err);
        setContentErrorCache(viewingPath, msg);
        setContent('');
        setContentError(msg);
      })
      .finally(() => {
        if (!cancelled) setLoadingContent(false);
      });

    return () => {
      cancelled = true;
    };
  }, [viewingPath, t, api, target === null]);

  if (!entry) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-sm text-[var(--cmd-palette-item-meta)]">
        {bootstrapped && !skillsLoading ? (
          <>
            <p>{t('skillhub.detail.notFound')}</p>
            <button
              type="button"
              onClick={() => {
                clearLastEntryId();
                clearHistory();
                navigate(backTargetRoute, { state: { skillhubHome: navState?.skillhubHome } });
              }}
              className="text-[var(--msg-assistant-text)] underline-offset-2 hover:underline"
            >
              {t('skillhub.detail.backToSkillhub')}
            </button>
          </>
        ) : (
          <p>{t('skillhub.detail.scanning')}</p>
        )}
      </div>
    );
  }

  const showFiles = entry.kind === 'skill';

  const showInlineFrontmatter =
    !!entry.parseError ||
    (!!entry.frontmatter && Object.keys(entry.frontmatter).length > 0);

  return (
    <SkillDetailPage>
      <SkillDetailHeader
        title={
          readFrontmatterString(entry.frontmatter?.displayName) ??
          readFrontmatterString(entry.frontmatter?.name) ??
          entry.name
        }
        badges={<>
            {entry.builtIn && <OfficialSkillBadge />}
            <KindChip kind={entry.kind} />
            <ScopeChip scope={entry.scope} />
            {entry.linkedEngines.map(le => {
              const statusKey = le.runtimeStatus === 'discovered'
                ? 'skillhub.common.statusDiscovered'
                : le.runtimeStatus === 'approved'
                  ? 'skillhub.common.statusApproved'
                  : le.runtimeStatus === 'loaded'
                    ? 'skillhub.common.statusLoaded'
                    : le.runtimeStatus === 'failed'
                      ? 'skillhub.common.statusFailed'
                      : le.runtimeStatus === 'unknown'
                        ? 'skillhub.common.statusUnknown'
                        : null;
              return (
                <span
                  key={`${le.engine}:${le.label}`}
                  className={cn(
                    'inline-flex h-5 shrink-0 items-center rounded-full px-2 whitespace-nowrap',
                    'bg-[var(--settings-btn-secondary-bg)] text-[var(--msg-assistant-text)]',
                  )}
                >
                  <span className="relative top-[0.5px] text-11 font-medium leading-none">
                    {statusKey ? `${le.label} · ${t(statusKey)}` : le.label}
                  </span>
                </span>
              );
            })}
            {publishDetailState?.canManage && publishedStatus === 'rejected' && (
              <Tip text={t('skillhub.detail.rejectedTooltip')}>
                <button
                  type="button"
                  className="inline-flex h-5 shrink-0 items-center text-[var(--error-fg-strong)] hover:opacity-70 transition-opacity"
                  onClick={() => {
                    setScanResult(null);
                    void rejectionFeedback.open();
                  }}
                >
                  <AlertCircle size={14} />
                </button>
              </Tip>
            )}
        </>}
        subtitle={
          <button
            type="button"
            disabled={!!target}
            onClick={() => {
              if (entry.kind === 'skill') {
                void window.electronAPI.openPath(entry.absolutePath);
              } else {
                void window.electronAPI.showItemInFolder({ filePath: entry.absolutePath });
              }
            }}
            className={cn(
              'block max-w-full truncate text-left font-mono text-xs',
              'text-[var(--cmd-palette-item-meta)] hover:text-[var(--msg-assistant-text)] hover:underline',
            )}
            style={WINDOW_NO_DRAG_STYLE}
            title=""
            aria-label={entry.kind === 'skill' ? t('skillhub.detail.openDirAria') : t('skillhub.detail.showInFolderAria')}
          >
            {target?.displayPath(entry.absolutePath) ?? entry.absolutePath}
          </button>
        }
        backLabel={backLabel}
        onBack={() => { void goBack(); }}
        actions={<>
        {editMode ? (
          <div className="flex shrink-0 items-center gap-2" style={WINDOW_NO_DRAG_STYLE}>
            <Button
              variant="secondary"
              size="lg"
              type="button"
              onClick={() => { void cancelEdit(); }}
              disabled={saving}
              className="shrink-0"
            >
              <X size={14} className="shrink-0" />
              <span>{t('skillhub.detail.cancel')}</span>
            </Button>
            <Button
              variant="cta"
              size="lg"
              loading={saving}
              type="button"
              onClick={() => { void saveEdit(); }}
              disabled={saving || !dirty}
              className="shrink-0"
            >
              <Save size={14} className="shrink-0" />
              <span>{t('skillhub.detail.save')}</span>
            </Button>
          </div>
        ) : (
          (isSkill || entry.kind === 'command') && (
            <div className="flex shrink-0 items-center gap-2" style={WINDOW_NO_DRAG_STYLE}>
            {entry.kind === 'command' && !editButtonState.hidden && (
              <Tip text={editButtonState.tip}>
                  <Button
                    variant="secondary"
                    size="lg"
                    type="button"
                    onClick={() => { void enterEditMode(); }}
                    disabled={editButtonState.disabled}
                    className="shrink-0"
                >
                  <Pencil size={14} className="shrink-0" />
                  <span>{t('skillhub.detail.edit')}</span>
                  </Button>
              </Tip>
            )}

            {isSkill && detailState && (
              <>
                  {entry && (
                    <LocalSkillControls skill={entry} disabled={marketActionRunning || editMode}
              onUninstalled={() => {
                if (!target) {
                  clearLastEntryId();
                  clearHistory();
                }
                if (onUninstalled) onUninstalled();
                else navigate(backTargetRoute, { state: { skillhubHome: navState?.skillhubHome } });
              }} />
                  )}
            {!editButtonState.hidden && (
              <Tip text={editButtonState.tip}>
                      <Button
                        variant="secondary"
                        size="lg"
                        type="button"
                        onClick={() => { void enterEditMode(); }}
                        disabled={editButtonState.disabled}
                        className="shrink-0"
                >
                  <Pencil size={14} className="shrink-0" />
                  <span>{t('skillhub.detail.edit')}</span>
                      </Button>
              </Tip>
            )}
                  {detailAction?.kind === 'published-tag' &&
                    (isPublishedReviewing && identityPolicy.canWrite ? (
                      <Button
                        variant="secondary"
                        size="lg"
                  type="button"
                  onClick={openPublish}
                        className="shrink-0"
                        loading={publishedStatus !== 'pending'}
                        allowWhileLoading
                      >
                        <Clock3 size={14} />
                  <span>
                    {publishedStatus
                      ? t(publishedStatusLabelKey(publishedStatus))
                      : t('skillhub.detail.reviewing')}
                  </span>
                      </Button>
              ) : (
                <span className={cn(
                  'inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5',
                  'text-13 text-[var(--cmd-palette-item-meta)]',
                  'border-[var(--confirm-btn-secondary-border)]',
                )}>
                  <CheckCircle size={12} className="shrink-0" />
                  {t('skillhub.detail.tagPublishedV', { version: detailAction.version })}
                </span>
              )
            )}
            {detailAction?.kind === 'installed-tag' && (
              <span className={cn(
                'inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5',
                'text-13 text-[var(--cmd-palette-item-meta)]',
                'border-[var(--confirm-btn-secondary-border)]',
              )}>
                <CheckCircle size={12} className="shrink-0" />
                {t('skillhub.detail.tagInstalledV', { version: detailAction.version })}
              </span>
            )}

            {detailAction?.kind === 'publish-new-version' && (
              <>
                {isPublishedReviewing ? (
                        <Button
                          variant="secondary"
                          size="lg"
                    type="button"
                    onClick={openPublish}
                          className="shrink-0"
                          loading={publishedStatus !== 'pending'}
                          allowWhileLoading
                        >
                          <Clock3 size={14} />
                    <span>
                      {publishedStatus
                        ? t(publishedStatusLabelKey(publishedStatus))
                        : t('skillhub.detail.reviewing')}
                    </span>
                        </Button>
                      ) : (
                        <Button
                          variant="cta"
                          size="lg"
                    type="button"
                    onClick={openPublish}
                          className="shrink-0"
                  >
                    <Upload size={14} className="shrink-0" />
                    <span>{t('skillhub.detail.publishNewVersion')}</span>
                        </Button>
                )}
                {isOutdated && detailState.latestVersion !== null && (
                        <Button
                          variant="secondary"
                          size="lg"
                          loading={marketActionRunning}
                    type="button"
                    onClick={() => {
                      const latestVersion = detailState.latestVersion;
                      if (latestVersion) void handleUpdateInstalled(latestVersion, { confirmLocalChanges: true });
                    }}
                    disabled={marketActionRunning || (target !== null && !target.writable)}
                          className="shrink-0"
                  >
                    <ArrowUp size={14} className="shrink-0" />
                    <span>
                            {t('skillhub.detail.updateToVersion', { version: detailState.latestVersion })}
                          </span>
                        </Button>
                )}
              </>
            )}

                  {detailAction?.kind === 'publish-to-market' && (
                    <Button
                      variant="cta"
                      size="lg"
                type="button"
                onClick={openPublish}
                      className="shrink-0"
              >
                <Upload size={14} className="shrink-0" />
                <span>{t('skillhub.detail.publishToMarket')}</span>
                    </Button>
            )}

            {detailAction?.kind === 'update' && (
                    <Button
                      variant="cta"
                      size="lg"
                      loading={marketActionRunning}
                type="button"
                onClick={() => { void handleUpdateInstalled(detailAction.latestVersion); }}
                disabled={marketActionRunning || (target !== null && !target.writable)}
                      className="shrink-0"
              >
                <ArrowUp size={14} className="shrink-0" />
                <span>
                        {t('skillhub.detail.updateToVersion', { version: detailAction.latestVersion })}
                      </span>
                    </Button>
            )}
              </>
            )}
          </div>
          )
        )}
        </>}
      />
      {router && (
        <UnsavedEditDataRouterBlocker
          active={editMode && (dirty || saving)}
          ownerRef={editOwnerRef}
          requestLeave={requestLeaveEditMode}
        />
      )}
      {renderNavigation?.(router ? undefined : requestLeaveEditMode, saving || marketActionRunning)}

      {editMode && saveError && (
        <div className="shrink-0 pl-3 pr-8 pt-4">
          <div className={cn(
            'flex items-center gap-2.5 rounded-xl px-4 py-3',
            'bg-[var(--settings-btn-secondary-bg)]',
          )}>
            <AlertTriangle size={16} className="shrink-0 text-[var(--settings-section-desc)]" />
            <span className="text-sm font-medium text-[var(--msg-assistant-text)]">
              {t('skillhub.detail.saveFailedBanner', { message: saveError })}
            </span>
          </div>
        </div>
      )}

      {!editMode && isSkill && detailReady && detailState && (
        <>
          <SkillPublishComparisonNotice comparison={publishComparison} isCreator={effectivePublishInfo?.isCreator} />
          {isMineDirty && (
            <div className="shrink-0 pl-3 pr-3 pt-4">
              <button
                type="button"
                onClick={() => setDiffPanelOpen(true)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-xl px-4 py-3 text-left',
                  'bg-[var(--settings-btn-secondary-bg)]',
                  'hover:bg-[var(--settings-btn-secondary-hover-bg)] transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--settings-theme-icon)]',
                )}
              >
                <AlertTriangle size={16} className="shrink-0 text-[var(--settings-section-desc)]" />
                <span className="flex-1 text-sm font-medium text-[var(--msg-assistant-text)]">
                  {t(publishComparison.status === 'different' && publishComparison.pending
                    ? 'skillhub.publishComparison.pendingChanges'
                    : 'skillhub.publishComparison.updateAvailable')}
                </span>
                <span className="shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">{t('skillhub.detail.bannerSeeChanges')}</span>
              </button>
            </div>
          )}
          {isOutdated && effectivePublishInfo?.isCreator && entry.registryEntry && (
            <div className="shrink-0 pl-3 pr-3 pt-4">
              <button
                type="button"
                onClick={() => setDiffPanelOpen(true)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-xl px-4 py-3 text-left',
                  'bg-[var(--settings-btn-secondary-bg)]',
                  'hover:bg-[var(--settings-btn-secondary-hover-bg)] transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--settings-theme-icon)]',
                )}
              >
                <AlertTriangle size={16} className="shrink-0 text-[var(--settings-section-desc)]" />
                <span className="flex-1 text-sm font-medium text-[var(--msg-assistant-text)]">
                  {t('skillhub.detail.bannerOtherDevicePublished', {
                    latest: detailState.latestVersion,
                    current: entry.registryEntry.version,
                  })}
                </span>
                <span className="shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">{t('skillhub.detail.bannerSeeChanges')}</span>
              </button>
            </div>
          )}
          {showForeignDirtyBanner && (
            <div className="shrink-0 pl-3 pr-3 pt-4">
              <button
                type="button"
                onClick={() => setDiffPanelOpen(true)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-xl px-4 py-3 text-left',
                  'bg-[var(--settings-btn-secondary-bg)]',
                  'hover:bg-[var(--settings-btn-secondary-hover-bg)] transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--settings-theme-icon)]',
                )}
              >
                <AlertTriangle size={16} className="shrink-0 text-[var(--settings-section-desc)]" />
                <span className="flex-1 text-sm font-medium text-[var(--msg-assistant-text)]">
                  {t('skillhub.detail.bannerLocalModified')}
                </span>
                <span className="shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">{t('skillhub.detail.bannerSeeChanges')}</span>
              </button>
            </div>
          )}
          {detailState.origin === null && effectivePublishInfo && !effectivePublishInfo.canManage && (
            <div className="shrink-0 pl-3 pr-3 pt-4">
              <div className={cn(
                'flex items-center gap-2.5 rounded-xl px-4 py-3',
                'bg-[var(--settings-btn-secondary-bg)]',
              )}>
                <AlertTriangle size={16} className="shrink-0 text-[var(--settings-section-desc)]" />
                <span className="text-sm font-medium text-[var(--msg-assistant-text)]">
                  {t('skillhub.detail.bannerNameTaken', { name: entry.name, author: effectivePublishInfo.authorName })}
                </span>
              </div>
            </div>
          )}
        </>
      )}

      <SkillDetailColumns resizing={showFiles && !editMode && metaResize.isDragging}>
        {showFiles && !editMode && (
          <SkillDetailSidebar width={metaResize.width}>
            <section className="flex flex-col gap-1">
              <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-[var(--cmd-palette-item-meta)]">
                {t('skillhub.detail.filesTitle')}
              </h3>
              {(() => {
                const files = liveFiles ?? entry.files;
                return files.length > 0 ? (
                <div className="flex flex-col gap-0.5">
                  {files.map((f) => (
                    <FileTreeRow
                      key={f.name}
                      entry={f}
                      parentDir={entry.absolutePath}
                      depth={0}
                      currentPath={viewingPath}
                      onSelectFile={(p) => { void handleSelectFile(p); }}
                    />
                  ))}
                </div>
              ) : (
                <p className="text-sm text-[var(--cmd-palette-item-meta)]">{t('skillhub.detail.filesEmpty')}</p>
              );
              })()}
            </section>
            {!target && <SkillUsagePanel
              summary={usageState.entryId === entry.id ? usageState.summary : null}
              loading={usageState.entryId === entry.id && usageState.loading}
              error={usageState.entryId === entry.id ? usageState.error : null}
              diagnoseLoading={diagnosisStarting}
              diagnoseDisabled={usageState.entryId !== entry.id || usageState.loading}
              todayKey={usageTodayKey}
              onDiagnose={openDiagnosisAgentPicker}
            />}

            <SkillDetailResizeHandle resize={metaResize} />
          </SkillDetailSidebar>
        )}

        <SkillDetailContent editing={editMode} compact={!showInlineFrontmatter && !showFiles}>
          {!editMode && showInlineFrontmatter && (
            <div className="mb-6 select-text">
              <FrontmatterPanel entry={entry} />
              <hr className="mt-6 border-[var(--cmd-palette-border)]" />
            </div>
          )}
          {editMode && viewingPath ? (
            <PlaintextEditor
              key={viewingPath}
              ref={plaintextEditorRef}
              initialValue={initialRawRef.current}
              language={(() => {
                const r = detectRenderable(viewingPath);
                return r.kind === 'code' ? r.lang : undefined;
              })()}
              onChange={(text) => {
                setDirty(text !== initialRawRef.current);
              }}
            />
          ) : loadingContent ? (
            <p className="text-sm text-[var(--cmd-palette-item-meta)]">{t('skillhub.detail.loadingContent')}</p>
          ) : contentError ? (
            <p className="text-sm text-[var(--cmd-palette-item-meta)]">{contentError}</p>
          ) : (() => {
              const renderable = viewingPath ? detectRenderable(viewingPath) : { kind: 'markdown' as const };
              const workingDir =
                entry.kind === 'skill'
                  ? entry.absolutePath
                  : entry.absolutePath.replace(/[\\/][^\\/]+$/, '');
              const body = content ?? '';
              if (renderable.kind === 'markdown') {
                const cleaned = body
                  .replace(/^\s+/, '')
                  .replace(/^---\s*\n/, '');
                return (
                  <div
                    className={cn(
                      'w-full min-w-0',
                      'text-15 font-normal leading-[1.6]',
                      'text-[var(--msg-assistant-text)]',
                    )}
                  >
                    <MarkdownRenderer workingDir={workingDir} content={cleaned} />
                  </div>
                );
              }
              if (renderable.kind === 'code') {
                return (
                  <div className={cn(
                    'w-full min-w-0',
                    'text-15 font-normal leading-[1.6]',
                    'text-[var(--msg-assistant-text)]',
                    '[&_pre]:!my-0 [&_pre]:!rounded-none [&_pre]:!border-0 [&_pre]:!bg-transparent [&_pre]:!p-0',
                    '[&_pre]:!whitespace-pre-wrap [&_pre]:!break-words [&_pre]:!overflow-x-visible',
                    '[&_code]:!bg-transparent',
                  )}>
                    <MarkdownRenderer
                      workingDir={workingDir}
                      content={buildFence(body, renderable.lang)}
                    />
                  </div>
                );
              }
              return (
                <pre className="select-text whitespace-pre-wrap break-words font-mono text-[length:var(--app-code-font-size)] leading-[1.5] text-[var(--msg-assistant-text)]">
                  {body}
                </pre>
              );
            })()}
        </SkillDetailContent>
        {isSkill && entry?.absolutePath && (
          <SkillhubDiffPanel
            open={diffPanelOpen}
            onClose={() => setDiffPanelOpen(false)}
            skillName={entryMarketName ?? entry.name}
            absolutePath={entry.absolutePath}
            skillId={entry.id}
            published={effectivePublishInfo?.isCreator === true}
          />
        )}
      </SkillDetailColumns>

      {isSkill && entry && (
        <PublishDialog
          open={publishOpen}
          onOpenChange={setPublishOpen}
          skill={publishSkill ?? entry}
          isFirstPublish={!publishDetailState || detailAction?.kind === 'publish-to-market'}
          autoCleanName={
            detailState?.origin === null &&
            !!effectivePublishInfo && !effectivePublishInfo.canManage
          }
          latestVersion={
            publishDetailState?.canManage && publishDetailState.latestVersion !== null
              ? publishDetailState.latestVersion
              : undefined
          }
          latestVersionStatus={publishDetailState?.canManage ? effectivePublishInfo?.moderationStatus : undefined}
          pendingVersion={
            publishDetailState?.canManage
              ? publishDialogPendingVersion
              : undefined
          }
          onLocalRenamed={(newAbsolutePath) => {
            const owner = getDataOwnerGeneration();
            invalidateInfo(entry.registrySkillName ?? entry.name);
            invalidateHash(newAbsolutePath);
            void refreshSkillhub().then((scannedSkills) => {
              if (!isDataOwnerIdCurrent(owner)) return;
              const renamed = findLocalSkillByPath(scannedSkills, newAbsolutePath);
              if (!renamed) return;
              setLastEntryId(renamed.id);
              navigate(withSkillDetailReturn(buildLocalSkillRoute(renamed), backTargetRoute), { replace: true, state: location.state });
            });
          }}
          onScanResult={setScanResult}
        />
      )}

      <DiagnosisAgentPickerDialog
        open={diagnosisAgentPickerOpen}
        loading={diagnosisStarting}
        onOpenChange={setDiagnosisAgentPickerOpen}
        onSelect={(agentKind) => { void handleCreateDiagnosisSession(agentKind); }}
      />

      <ScanResultDialog
        open={rejectionFeedback.result !== null || scanResult !== null}
        onClose={() => { rejectionFeedback.dismiss(); setScanResult(null); }}
        result={rejectionFeedback.result ?? scanResult}
      />
    </SkillDetailPage>
  );
}
