/**
 * QuotaHoverCard — 所有渠道共用的用量卡片。
 *
 * 组件只负责展示调用方给出的快照与本轮明细，不读取 store，也不主动获取数据。
 */

import React from 'react';
import type { TFunction } from 'i18next';
import { ArrowRightLeft, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { computeQuotaPace, type QuotaPace } from '@/lib/quotaPace';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import {
  formatQuotaResetCountdown,
  formatQuotaResetDuration,
  formatQuotaResetAt,
  type UsageCardAccount,
  type UsageCardWindow,
} from './usageCardModel';
import { QuotaCardDivider as CardDivider, QuotaExpiringBlock, QuotaRecoveryBlock } from './MixedBalanceCard';
import { QuotaBar, quotaSeverity, type QuotaSeverity } from './QuotaBar';
import type {
  QuotaHoverCardConsumptionSummary,
  QuotaHoverCardProviderUsageSegment,
  QuotaHoverCardRoutingInfo,
  QuotaHoverCardSwitchNotice,
} from './sessionQuotaRouting';
import { quotaLevelFromSeverity, strongerQuotaLevel } from '@cindy/maker-shared/quota-level';
import {
  memberRecoveryTargetPercent,
  poolRecoveryTargetPercent,
  shouldShowRecoveryPreview,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';

export interface QuotaHoverCardTurnUsage {
  costText?: string | null;
  costIsEstimate?: boolean;
  isUserTurnTotal?: boolean;
  totalTokensText?: string | null;
  inputTokensText?: string | null;
  outputTokensText?: string | null;
  outputRateText?: string | null;
  turnDurationText?: string | null;
  cacheLineText?: string | null;
  model?: string | null;
  perModelCost?: ReadonlyArray<{
    model: string;
    costText: string;
  }> | null;
  suggestionText?: string | null;
}

export interface QuotaHoverCardSessionUsage {
  costText?: string | null;
  tokensText?: string | null;
  costIsEstimate?: boolean;
  actualCostText?: string | null;
  estimatedValueText?: string | null;
}

export interface QuotaHoverCardProps {
  /** One compact provider action beside the last quota window’s reset countdown. */
  windowAction?: React.ReactNode;
  /** Provider-specific manual actions, inside the existing scrollable card. */
  children?: React.ReactNode;
  /** A line above the account: what the whole route has left, when the account below is only the one in use. */
  header?: React.ReactNode;
  /** Further blocks after the account (the route's other sources, quota about to expire), each under its own divider. */
  sections?: React.ReactNode[];
  /** Embedded settings surface shares content without a second card frame. */
  variant?: 'popover' | 'embedded';
  /** The settings identity row already names this subscription and plan. */
  hideIdentity?: boolean;
  account: UsageCardAccount;
  /** Optional weighted pool summary for routing map / single-account recovery & pool-total expiring stats. */
  pool?: WeightedQuotaPoolResult | null;
  /** Smart routing attribution: which route selected the current provider. */
  routingInfo?: QuotaHoverCardRoutingInfo | null;
  /** Most recent fallback / smart-route / manual model switch notice for this session. */
  switchNotice?: QuotaHoverCardSwitchNotice | null;
  /** Cross-provider or cross-model consumption breakdown (current / previous / earlier / total). */
  consumptionSummary?: QuotaHoverCardConsumptionSummary | null;
  sessionUsage?: QuotaHoverCardSessionUsage | null;
  turnUsage?: QuotaHoverCardTurnUsage | null;
  dashboardLabel?: string | null;
  onOpenDashboard?: () => void;
  dashboardButtonRef?: React.Ref<HTMLButtonElement>;
  nowMs?: number;
}

/**
 * 嵌入态四列：标题 | 进度条 | 百分比 | 重置倒计时。窄宽度时标题与倒计时列可收缩截断(全文见
 * title),进度条最小 48px,只有百分比保持完整宽度,整体不横向溢出。
 */
export const QUOTA_WINDOW_COLUMNS =
  'grid-cols-[minmax(0,max-content)_minmax(48px,1fr)_max-content_minmax(0,max-content)]';

/**
 * 设置页连续列出多张嵌入卡(订阅多账号)时,外层用 QUOTA_WINDOW_COLUMNS 建网格并置 true:
 * 卡片逐层以 subgrid 沿用外层四列,各卡进度条起止对齐,不再按各自的文字宽度定列宽。
 */
export const QuotaWindowSubgridContext = React.createContext(false);
const SUBGRID_LAYER = 'grid grid-cols-subgrid [&>*]:col-span-full';

const STALE_AFTER_MS = 5 * 60_000;
/** 产品定档：±5 个百分点内视为正常节奏。 */
const PACE_TREND_DELTA_PERCENT = 5;

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** 本地阈值与上游 severity 取较重者（共用 `@cindy/maker-shared/quota-level`）。 */
function effectiveQuotaSeverity(window: UsageCardWindow['window']): QuotaSeverity {
  return strongerQuotaLevel(
    quotaSeverity(window.utilization),
    quotaLevelFromSeverity(typeof window.severity === 'string' ? window.severity : null),
  );
}

/** 将 pace 偏差映射成不承诺精确耗尽时间的粗略趋势。 */
function formatPaceLine(pace: QuotaPace, t: TFunction): string {
  const { deltaPercent } = pace;
  if (deltaPercent > PACE_TREND_DELTA_PERCENT) {
    return t('quotaCard.paceTrendFast');
  }
  if (deltaPercent < -PACE_TREND_DELTA_PERCENT) {
    return t('quotaCard.paceTrendSlow');
  }
  return t('quotaCard.paceTrendNormal');
}

function WindowBlock({
  title,
  window,
  showRemaining = true,
  paceWindowMinutes,
  capacityNote,
  cycleRemainingPercent,
  sharePercent,
  detail,
  breakdown,
  showAbsoluteReset = false,
  compact = false,
  action,
  nowMs,
  paceNowMs,
  locale,
  t,
}: {
  title: string;
  window: UsageCardWindow['window'];
  showRemaining?: boolean;
  paceWindowMinutes?: number;
  capacityNote?: string;
  cycleRemainingPercent?: number | null;
  sharePercent?: number | null;
  detail?: string;
  breakdown?: UsageCardWindow['breakdown'];
  showAbsoluteReset?: boolean;
  compact?: boolean;
  action?: React.ReactNode;
  nowMs: number;
  paceNowMs: number | null;
  locale: string | undefined;
  t: TFunction;
}) {
  const titleId = React.useId();
  const usedPercent = clampPercent(window.utilization);
  const percentText = t(showRemaining ? 'quotaCard.remainingPercent' : 'quotaCard.usedPercent', {
    percent: Math.round(showRemaining ? 100 - usedPercent : usedPercent),
  });
  const severity = effectiveQuotaSeverity(window);
  const severityAnnouncement =
    severity === 'crit'
      ? t('quotaCard.usageCritical')
      : severity === 'warn'
        ? t('quotaCard.usageWarning')
        : null;
  const resetAt = formatQuotaResetAt(window.resetsAt, nowMs, locale);
  const resetCountdown = formatQuotaResetCountdown(window.resetsAt, nowMs, t);
  // 窗口已过重置点，旧观测的节奏失真，待新快照。
  const resetPassed =
    typeof window.resetsAt === 'number' &&
    Number.isFinite(window.resetsAt) &&
    nowMs > window.resetsAt * 1000;
  const pace =
    paceWindowMinutes === undefined || paceNowMs === null || resetPassed
      ? null
      : computeQuotaPace({
          utilization: window.utilization,
          resetsAt: window.resetsAt,
          windowMinutes: paceWindowMinutes,
          nowMs: paceNowMs,
        });
  const paceLine = pace === null ? null : formatPaceLine(pace, t);
  const shareLabel =
    typeof sharePercent === 'number' && Number.isFinite(sharePercent) && sharePercent > 0
      ? t('modelGroups.balance.memberShare', { percent: Math.round(sharePercent) })
      : null;
  const titleNode = (
    <div
      id={titleId}
      data-severity={severity}
      title={compact ? (shareLabel ? `${title} · ${shareLabel}` : title) : undefined}
      className={cn(
        'font-medium tracking-[-0.005em]',
        compact
          ? (shareLabel !== null ? 'flex min-w-0 items-baseline gap-1.5 text-13' : 'min-w-0 truncate text-13')
          : (shareLabel !== null ? 'mb-2 flex items-baseline justify-between gap-2 text-14' : 'mb-2 text-14'),
        severity === 'crit' ? 'text-[var(--quota-bar-crit)]' : 'text-[var(--text-primary)]',
      )}
    >
      {shareLabel !== null ? (
        <>
          <span className={compact ? 'min-w-0 truncate' : 'min-w-0'}>{title}</span>
          <span className="shrink-0 text-11 font-normal tabular-nums text-[var(--text-tertiary)]">
            {shareLabel}
          </span>
        </>
      ) : (
        title
      )}
      {severityAnnouncement !== null ? (
        // 告警不能只依赖颜色；标题与进度条共用对应级别的屏幕阅读器文案。
        <span className="sr-only">，{severityAnnouncement}</span>
      ) : null}
    </div>
  );
  const bar = (
    <QuotaBar
      usedPercent={window.utilization}
      showRemaining={showRemaining}
      cycleRemainingPercent={cycleRemainingPercent}
      severity={severity}
      aria-labelledby={titleId}
      aria-valuetext={percentText}
    />
  );

  if (compact) {
    // 嵌入态(设置页)一行一个窗口:标题 | 进度条 | 百分比 | 重置倒计时,列宽由外层 grid 统一,
    // 各行进度条左右对齐。明细(绝对重置时间 / 节奏 / breakdown)只在悬浮卡里展示。
    // 可见行省略重复的「剩余」「后重置」;进度条和重置说明的读屏文案仍保留完整语义。
    const percentValue = new Intl.NumberFormat(locale, {
      style: 'percent',
      maximumFractionDigits: 0,
    }).format(Math.round(showRemaining ? 100 - usedPercent : usedPercent) / 100);
    const resetDuration = formatQuotaResetDuration(window.resetsAt, nowMs, t);
    return (
      <section
        data-testid="quota-window"
        className="col-span-full grid grid-cols-subgrid items-center py-1.5 tabular-nums"
      >
        {titleNode}
        {bar}
        <span title={percentText} className="text-right font-medium text-[var(--text-primary)]">
          {percentValue}
        </span>
        <span
          className="min-w-0 truncate text-right text-12 text-[var(--text-secondary)]"
          title={resetCountdown ?? undefined}
        >
          {resetDuration === null ? (
            resetCountdown
          ) : (
            <>
              <span aria-hidden="true">{resetDuration}</span>
              <span className="sr-only">{resetCountdown}</span>
            </>
          )}
        </span>
      </section>
    );
  }

  return (
    <section data-testid="quota-window" className="px-4 pb-1 pt-2">
      <div>
        {titleNode}
        {bar}
        <div className="mt-1.5 flex items-baseline justify-between gap-3 tabular-nums">
          <span className="font-medium text-[var(--text-primary)]">{percentText}</span>
          <div className="flex min-w-0 items-center gap-2">
            {resetCountdown !== null ? (
              <span className="flex min-w-0 flex-col items-end text-right text-12 text-[var(--text-secondary)]">
                <span>{resetCountdown}</span>
                {showAbsoluteReset && resetAt !== null && (
                  <span>{t('quotaCard.resetAt', { at: resetAt })}</span>
                )}
              </span>
            ) : null}
            {action}
          </div>
        </div>
      </div>
      {detail ? <div className="mt-1 text-12 text-[var(--text-secondary)]">{detail}</div> : null}
      {breakdown?.length ? (
        <dl
          data-testid="quota-window-breakdown"
          className="mt-2 space-y-1 text-12 text-[var(--text-secondary)]"
        >
          {breakdown.map(({ label, value }, index) => (
            <div key={index} className="flex items-baseline justify-between gap-3">
              <dt className="min-w-0 break-words">{label}</dt>
              <dd className="shrink-0 tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {paceLine !== null ? (
        <div
          data-testid="quota-pace"
          className="mt-[3px] text-12 tabular-nums text-[var(--text-secondary)]"
        >
          {paceLine}
        </div>
      ) : null}
      {capacityNote ? (
        <div
          data-testid="quota-capacity"
          className="mt-[3px] text-12 tabular-nums text-[var(--text-secondary)]"
        >
          {capacityNote}
        </div>
      ) : null}
    </section>
  );
}

function TurnUsageSection({ turnUsage, t }: { turnUsage: QuotaHoverCardTurnUsage; t: TFunction }) {
  const hasTokenBreakdown = turnUsage.inputTokensText != null && turnUsage.outputTokensText != null;
  const showModelCostBreakdown = (turnUsage.perModelCost?.length ?? 0) >= 2;

  const renderCostLine = (
    costText: string | null | undefined,
    isEstimate: boolean | undefined,
    unavailableKey: string,
  ) => (
    <div
      className={
        costText != null
          ? 'text-14 font-medium text-[var(--text-primary)]'
          : 'text-12 text-[var(--text-secondary)]'
      }
    >
      {costText != null
        ? t(isEstimate ? 'quotaCard.valueLine' : 'quotaCard.costLine', { cost: costText })
        : t(unavailableKey)}
    </div>
  );

  return (
    <section data-testid="quota-turn-usage" className="px-4 pb-1 pt-2">
      {turnUsage.isUserTurnTotal ? (
        <div className="mb-[3px] text-12 font-medium text-[var(--text-secondary)]">
          {t('quotaCard.latestMessageTitle')}
        </div>
      ) : null}
      <div className="tabular-nums">
        {renderCostLine(
          turnUsage.costText,
          turnUsage.costIsEstimate,
          'quotaCard.turnCostUnavailable',
        )}
      </div>

      {showModelCostBreakdown ? (
        <div data-testid="quota-model-cost-breakdown" className="mt-2">
          <div className="mb-[3px] text-12 font-medium text-[var(--text-secondary)]">
            {t('usageDetails.costBreakdownHeader')}
          </div>
          <div className="space-y-0.5 tabular-nums text-[var(--text-primary)]">
            {turnUsage.perModelCost?.map((entry, index) => (
              <div key={`${entry.model}-${index}`}>
                {t('usageDetails.modelCostLine', {
                  model: entry.model,
                  cost: entry.costText,
                })}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {turnUsage.totalTokensText != null ? (
        <div className="mt-1 flex items-baseline justify-between gap-3 tabular-nums">
          <span className="text-[var(--text-secondary)]">{t('quotaCard.tokenLabel')}</span>
          <span className="min-w-0 break-words text-right font-medium text-[var(--text-primary)]">
            {turnUsage.totalTokensText}
            {hasTokenBreakdown ? (
              <span className="font-normal text-[var(--text-secondary)]">
                {t('quotaCard.tokenBreakdown', {
                  input: turnUsage.inputTokensText,
                  output: turnUsage.outputTokensText,
                })}
              </span>
            ) : null}
          </span>
        </div>
      ) : null}

      {turnUsage.cacheLineText != null ? (
        <div className="mt-1 flex items-baseline justify-between gap-3 tabular-nums">
          <span className="text-[var(--text-secondary)]">{t('quotaCard.cacheLabel')}</span>
          <span className="min-w-0 break-words text-right font-medium text-[var(--text-primary)]">
            {turnUsage.cacheLineText}
          </span>
        </div>
      ) : null}

      {turnUsage.turnDurationText != null || turnUsage.outputRateText != null ? (
        <dl data-testid="quota-performance" className="mt-1 space-y-1 tabular-nums">
          {turnUsage.turnDurationText != null ? (
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">{t('quotaCard.timeLabel')}</dt>
              <dd className="min-w-0 break-words text-right font-medium text-[var(--text-primary)]">
                {turnUsage.turnDurationText}
              </dd>
            </div>
          ) : null}
          {turnUsage.outputRateText != null ? (
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-secondary)]">{t('quotaCard.speedLabel')}</dt>
              <dd className="min-w-0 break-words text-right font-medium text-[var(--text-primary)]">
                {t('quotaCard.rateValue', { rate: turnUsage.outputRateText })}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {!showModelCostBreakdown && turnUsage.model != null ? (
        <div className="mt-1 flex items-baseline justify-between gap-3">
          <span className="text-[var(--text-secondary)]">{t('quotaCard.modelLabel')}</span>
          <span className="min-w-0 break-words text-right font-medium text-[var(--text-primary)]">
            {turnUsage.model}
          </span>
        </div>
      ) : null}

      {turnUsage.suggestionText != null ? (
        <div
          data-testid="quota-suggestion"
          className="mt-2.5 flex items-start gap-1.5 rounded-lg bg-[var(--warning-bg-soft)] px-2.5 py-1.5 text-12 text-[var(--text-primary)]"
        >
          <span aria-hidden="true" className="shrink-0 text-[var(--quota-bar-warn)]">
            ●
          </span>
          <span>{turnUsage.suggestionText}</span>
        </div>
      ) : null}
    </section>
  );
}

const SEGMENT_SWATCH_CLASSES: Record<QuotaHoverCardProviderUsageSegment['role'], string> = {
  current: 'bg-[var(--text-primary)]',
  previous: 'bg-[var(--quota-bar-fill)] opacity-70',
  earlier: 'bg-[var(--text-tertiary)] opacity-45',
};

function segmentRoleLabel(
  segment: QuotaHoverCardProviderUsageSegment,
  t: TFunction,
): string {
  if (segment.role === 'current') {
    return t('quotaCard.consumptionCurrent');
  }
  if (segment.role === 'previous') {
    return t(
      segment.scope === 'model'
        ? 'quotaCard.consumptionPreviousModel'
        : 'quotaCard.consumptionPreviousProvider',
    );
  }
  return t('quotaCard.consumptionEarlier');
}

function SwitchNoticeStrip({
  notice,
}: {
  notice: QuotaHoverCardSwitchNotice;
}) {
  const isFallback = notice.kind === 'fallback';
  return (
    <div className="w-0 min-w-full px-3.5 pb-1 pt-2">
      <div
        data-testid="quota-switch-notice"
        data-switch-kind={notice.kind}
        className={cn(
          'flex items-start gap-2 rounded-lg px-2.5 py-2 text-12 leading-[1.4]',
          isFallback
            ? 'bg-[var(--warning-bg-soft)] text-[var(--text-primary)]'
            : 'border border-[var(--border-default)] bg-[var(--surface-hover-soft)] text-[var(--text-primary)]',
        )}
      >
        <ArrowRightLeft
          size={12}
          strokeWidth={1.85}
          aria-hidden="true"
          className={cn(
            'mt-[2px] shrink-0',
            isFallback ? 'text-[var(--quota-bar-warn)]' : 'text-[var(--text-secondary)]',
          )}
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="break-words font-medium">{notice.summary}</div>
          {notice.detail ? (
            <div className="break-words text-12 leading-[1.4] text-[var(--text-secondary)]">
              {notice.detail}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** 会话合计含真实费用与价值估算时，保留两条构成供用户核对；跨供应商/切换模型时展示各阶段消耗与总计。 */
function SessionUsageSection({
  sessionUsage,
  consumptionSummary,
  t,
}: {
  sessionUsage: QuotaHoverCardSessionUsage | null;
  consumptionSummary: QuotaHoverCardConsumptionSummary | null;
  t: TFunction;
}) {
  if (consumptionSummary && consumptionSummary.segments.length > 0) {
    const activeBarSegments = consumptionSummary.segments.filter(
      (segment) => typeof segment.sharePercent === 'number' && segment.sharePercent > 0,
    );
    const showSplitBar = activeBarSegments.length >= 2;
    const hasMixedBreakdown = Boolean(
      consumptionSummary.actualCostText && consumptionSummary.estimatedValueText,
    );
    const totalCostText = consumptionSummary.totalCostText ?? sessionUsage?.costText ?? null;
    const totalTokensText = consumptionSummary.totalTokensText ?? sessionUsage?.tokensText ?? null;
    const totalCostIsEstimate = consumptionSummary.totalCostText
      ? consumptionSummary.totalCostIsEstimate
      : sessionUsage?.costIsEstimate;

    return (
      <section data-testid="quota-session-usage" className="w-0 min-w-full px-4 pb-1.5 pt-2 tabular-nums">
        <div className="flex items-baseline justify-between gap-3 text-13">
          <span className="shrink-0 font-medium text-[var(--text-primary)]">
            {t('quotaCard.sessionTotalConsumption')}
          </span>
          <span className="min-w-0 break-words text-right">
            {totalCostText ? (
              <span className="font-medium text-[var(--text-primary)]">
                {totalCostText}
              </span>
            ) : null}
            {totalCostText && totalTokensText ? (
              <span className="mx-1 text-[var(--text-tertiary)]">·</span>
            ) : null}
            {totalTokensText ? (
              <span
                className={
                  totalCostText
                    ? 'text-[var(--text-secondary)]'
                    : 'font-medium text-[var(--text-primary)]'
                }
              >
                {t('quotaCard.tokensCountShort', { tokens: totalTokensText })}
              </span>
            ) : null}
            {totalCostText && totalCostIsEstimate ? (
              <span className="block text-12 leading-[1.4] text-[var(--text-secondary)]">
                {t('usageCost.estimate')}
              </span>
            ) : null}
          </span>
        </div>

        {showSplitBar ? (
          <div
            data-testid="quota-consumption-bar"
            aria-hidden="true"
            className="mt-1.5 flex h-[5px] w-full gap-0.5 overflow-hidden rounded-full bg-[var(--quota-bar-track)]"
          >
            {activeBarSegments.map((segment) => (
              <span
                key={segment.key}
                className={cn(
                  'h-full min-w-[6px] rounded-full transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
                  SEGMENT_SWATCH_CLASSES[segment.role],
                )}
                style={{ width: `${segment.sharePercent}%` }}
              />
            ))}
          </div>
        ) : null}

        <div data-testid="quota-provider-breakdown" className="mt-2.5 space-y-2">
          {consumptionSummary.segments.map((segment) => {
            const isCurrent = segment.role === 'current';
            const roleText = segment.foldedCount ? null : segmentRoleLabel(segment, t);
            return (
              <div
                key={segment.key}
                data-segment-role={segment.role}
                className="flex items-baseline justify-between gap-3 text-12 leading-[1.4]"
              >
                <div className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'inline-block h-1.5 w-1.5 shrink-0 -translate-y-px rounded-full',
                      SEGMENT_SWATCH_CLASSES[segment.role],
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span
                        title={segment.sublabel ? `${segment.label} · ${segment.sublabel}` : segment.label}
                        className={cn(
                          'min-w-0 truncate',
                          isCurrent
                            ? 'font-medium text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)]',
                        )}
                      >
                        {segment.label}
                      </span>
                      {roleText ? (
                        <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                          {roleText}
                        </span>
                      ) : null}
                    </div>
                    {segment.sublabel ? (
                      <span className="block truncate text-12 leading-[1.4] text-[var(--text-tertiary)]">
                        {segment.sublabel}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="min-w-0 max-w-[55%] shrink-0 break-words text-right text-12 tabular-nums">
                  {segment.pending ? (
                    <span className="text-[var(--text-tertiary)]">
                      {t('quotaCard.segmentNoUsageYet')}
                    </span>
                  ) : (
                    <>
                      {segment.costText ? (
                        <span
                          className={
                            isCurrent
                              ? 'font-medium text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)]'
                          }
                        >
                          {segment.costText}
                        </span>
                      ) : null}
                      {segment.costText && segment.tokensText ? (
                        <span className="mx-1 text-[var(--text-tertiary)]">·</span>
                      ) : null}
                      {segment.tokensText ? (
                        <span
                          className={
                            segment.costText
                              ? 'text-[var(--text-secondary)]'
                              : isCurrent
                                ? 'font-medium text-[var(--text-primary)]'
                                : 'text-[var(--text-secondary)]'
                          }
                        >
                          {segment.tokensText}
                        </span>
                      ) : null}
                      {segment.costText && segment.costIsEstimate ? (
                        <span className="block text-[var(--text-secondary)]">
                          {t('usageCost.estimate')}
                        </span>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {hasMixedBreakdown ? (
          <div className="mt-2 text-12 leading-[1.4] text-[var(--text-tertiary)]">
            {t('quotaCard.sessionMixedComposition', {
              actual: consumptionSummary.actualCostText,
              estimated: consumptionSummary.estimatedValueText,
            })}
          </div>
        ) : null}
      </section>
    );
  }

  if (!sessionUsage) return null;
  const hasMixedBreakdown = Boolean(sessionUsage.actualCostText && sessionUsage.estimatedValueText);
  const totalKey = hasMixedBreakdown
    ? 'todaySpend.sessionCostLabel'
    : sessionUsage.costIsEstimate
      ? 'todaySpend.codex.sessionValueLabel'
      : 'todaySpend.tooltip.sessionUsed';

  return (
    <section data-testid="quota-session-usage" className="px-4 pb-1 pt-2 tabular-nums">
      {sessionUsage.costText ? (
        <div className="text-14 font-medium text-[var(--text-primary)]">
          {t(totalKey, { cost: sessionUsage.costText })}
        </div>
      ) : null}
      {sessionUsage.tokensText ? (
        <div
          className={
            sessionUsage.costText
              ? 'mt-1 text-12 text-[var(--text-secondary)]'
              : 'text-14 font-medium text-[var(--text-primary)]'
          }
        >
          {t('todaySpend.codex.sessionTokensLine', { tokens: sessionUsage.tokensText })}
        </div>
      ) : null}
      {hasMixedBreakdown ? (
        <div className="mt-1 space-y-0.5 text-12 text-[var(--text-secondary)]">
          <div>{t('todaySpend.tooltip.sessionUsed', { cost: sessionUsage.actualCostText })}</div>
          <div>
            {t('todaySpend.codex.sessionValueLabel', {
              cost: sessionUsage.estimatedValueText,
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** 套餐、配额、任务合计与本轮明细按同一信息层级渲染；供应商差异只来自 account。 */
export function QuotaHoverCard({
  windowAction,
  children,
  header,
  sections,
  variant = 'popover',
  hideIdentity = false,
  account,
  pool = null,
  routingInfo = null,
  switchNotice = null,
  consumptionSummary = null,
  sessionUsage = null,
  turnUsage = null,
  dashboardLabel = null,
  onOpenDashboard,
  dashboardButtonRef,
  nowMs = Date.now(),
}: QuotaHoverCardProps) {
  const { t, i18n } = useTranslation();
  const embedded = variant === 'embedded';
  const subgrid = React.useContext(QuotaWindowSubgridContext) && embedded;
  // 测试可只注入 t；运行时再优先跟随应用当前语言格式化日期。
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const {
    title,
    identity,
    planLabel,
    windows,
    details = [],
    notices = [],
    expiring = [],
    emptyText,
    updatedAt,
  } = account;
  // Use observation time for pace so a stale snapshot cannot drift as the card renders.
  const paceNowMs = typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : null;
  const staleMinutes =
    paceNowMs !== null && nowMs - paceNowMs > STALE_AFTER_MS
      ? Math.floor((nowMs - paceNowMs) / 60_000)
      : null;
  const showOwnPoolMeta = Boolean(pool && !header);
  const isMultiMemberPool = Boolean(pool && pool.measuredMemberCount >= 2);
  const hasPerWindowCapacityNote = windows.some((w) => Boolean(w.capacityNote));
  const poolTokensText =
    showOwnPoolMeta && pool && (isMultiMemberPool || !hasPerWindowCapacityNote)
      ? pool.totalUsableTokens != null && pool.totalFullTokens != null
        ? t('modelGroups.balance.tokensRemaining', {
            remaining: formatCapacityTokens(pool.totalUsableTokens),
            total: formatCapacityTokens(pool.totalFullTokens),
          })
        : null
      : null;
  const poolHasLockedCycle = Boolean(
    showOwnPoolMeta
    && isMultiMemberPool
    && pool
    && pool.shortThrottled
    && pool.usableNowPercent != null
    && pool.cycleRemainingPercent != null
    && pool.cycleRemainingPercent > pool.usableNowPercent + 1,
  );
  const poolHasRecovery = Boolean(showOwnPoolMeta && shouldShowRecoveryPreview(pool, nowMs));
  const poolRecoveryTarget = poolHasLockedCycle ? (poolRecoveryTargetPercent(pool, nowMs) ?? pool?.cycleRemainingPercent ?? null) : null;
  const poolMemberById = pool
    ? new Map(pool.members.map((member) => [member.id, member]))
    : null;
  const poolMemberByName = pool
    ? new Map(pool.members.map((member) => [member.name, member]))
    : null;
  const windowBlocks = windows.map(({ key, ...displayWindow }, index) => {
    const matchedMember = poolMemberById?.get(key) ?? poolMemberByName?.get(displayWindow.title) ?? null;
    const windowLeft = Math.round(Math.max(0, Math.min(100, 100 - displayWindow.window.utilization)));
    const resolvedCycleRemaining =
      displayWindow.cycleRemainingPercent !== undefined
        ? (windowLeft === 0 ? displayWindow.cycleRemainingPercent : null)
        : isMultiMemberPool && matchedMember && windowLeft === 0
          ? memberRecoveryTargetPercent(matchedMember, nowMs)
          : null;
    const resolvedSharePercent =
      displayWindow.sharePercent !== undefined
        ? displayWindow.sharePercent
        : isMultiMemberPool && pool?.hasWeightedCapacity && matchedMember && matchedMember.sharePercent > 0
          ? matchedMember.sharePercent
          : null;
    return (
      <WindowBlock
        key={key}
        {...displayWindow}
        cycleRemainingPercent={resolvedCycleRemaining}
        sharePercent={resolvedSharePercent}
        compact={embedded}
        action={!embedded && index === windows.length - 1 ? windowAction : undefined}
        nowMs={nowMs}
        paceNowMs={paceNowMs}
        locale={locale}
        t={t}
      />
    );
  });

  const showStandaloneRoutingHeader = Boolean(!embedded && routingInfo && !header);
  const chosenProviderName = routingInfo?.providerName?.trim() || title || null;
  const distinctIdentity =
    identity && identity.trim() !== chosenProviderName ? identity.trim() : null;
  const routingMetaLabel =
    routingInfo?.strategyLabel || (routingInfo?.autoSwitch ? t('quotaCard.autoSwitchBadge') : null);
  const routingBadgeLabel =
    planLabel || (routingInfo?.modelName && routingInfo.modelName !== chosenProviderName ? routingInfo.modelName : null);
  const hasTopIdentityBlock = Boolean(
    showStandaloneRoutingHeader || (title && (!embedded || !hideIdentity)),
  );
  const hasBodyAfterHeader = Boolean(
    windows.length > 0 || emptyText || account.refreshFailure || (!embedded && switchNotice),
  );

  return (
    <div
      data-testid="quota-hover-card"
      className={cn(
        'select-none pb-2 text-13 leading-5 text-[var(--text-primary)]',
        subgrid ? SUBGRID_LAYER : 'flex flex-col',
        variant === 'embedded'
          ? 'w-full min-w-0'
          : 'max-h-[min(calc(100vh-16px),var(--radix-popover-content-available-height,100vh))] max-w-[min(368px,calc(100vw-16px))] overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]',
        !embedded &&
          (identity ? 'w-max min-w-[min(340px,calc(100vw-16px))]' : 'w-[340px]'),
      )}
      style={variant === 'popover' ? { boxShadow: 'var(--shadow-menu)' } : undefined}
    >
      <div
        data-testid="quota-hover-card-scroll-content"
        role="region"
        aria-label={t('quotaCard.windowsRegionLabel')}
        tabIndex={embedded ? undefined : 0}
        className={cn(
          'min-h-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
          !embedded && 'overflow-y-auto pt-1.5',
          subgrid && SUBGRID_LAYER,
        )}
      >
        {header}
        {header && (hasTopIdentityBlock || windows.length > 0 || emptyText) ? <CardDivider /> : null}
        {showStandaloneRoutingHeader && routingInfo ? (
          <div data-testid="quota-routing-header" className="w-0 min-w-full px-4 pb-2 pt-2.5">
            <div className="flex items-center justify-between gap-2 text-12 leading-[1.333] text-[var(--text-secondary)]">
              <span className="flex min-w-0 items-center gap-1.5">
                <Sparkles
                  size={12}
                  strokeWidth={1.85}
                  aria-hidden="true"
                  className="shrink-0 text-[var(--text-secondary)]"
                />
                <span className="min-w-0 truncate">
                  {t('quotaCard.smartRouteHeader', { route: routingInfo.routeName })}
                </span>
              </span>
              {routingMetaLabel ? (
                <span className="shrink-0 text-[var(--text-tertiary)]">{routingMetaLabel}</span>
              ) : null}
            </div>
            {chosenProviderName ? (
              <div className="mt-1.5 flex items-center gap-2 text-13">
                <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                  <span className="shrink-0 text-[var(--text-secondary)]">
                    {t('quotaCard.selectedProvider')}
                  </span>
                  <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                    {chosenProviderName}
                  </span>
                  {distinctIdentity ? (
                    <span className="min-w-0 truncate text-[var(--text-secondary)]">
                      {distinctIdentity}
                    </span>
                  ) : null}
                </div>
                {routingBadgeLabel ? (
                  <Badge
                    data-testid="quota-plan-badge"
                    tone="outline"
                    className="ml-auto max-w-[45%] shrink-0 truncate"
                  >
                    {routingBadgeLabel}
                  </Badge>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : title && (!embedded || !hideIdentity) ? (
          <>
            <div className={cn('flex items-center gap-2 px-4 pb-2 text-12 text-[var(--text-secondary)]', header ? 'pt-1' : 'pt-3')}>
              <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="shrink-0 font-medium">
                  {!embedded && header && routingInfo ? t('quotaCard.currentSelection') : title}
                </span>
                {!embedded && header && routingInfo && chosenProviderName ? (
                  <>
                    <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                      {chosenProviderName}
                    </span>
                    {distinctIdentity ? (
                      <span className="min-w-0 truncate text-[var(--text-secondary)]">
                        {distinctIdentity}
                      </span>
                    ) : null}
                  </>
                ) : identity ? (
                  <span className="min-w-0 truncate text-[var(--text-primary)]">
                    {identity}
                  </span>
                ) : null}
              </div>
              {planLabel ? (
                <Badge
                  data-testid="quota-plan-badge"
                  tone="outline"
                  className="ml-auto max-w-[65%] whitespace-normal break-words"
                >
                  {planLabel}
                </Badge>
              ) : null}
            </div>
          </>
        ) : null}
        {!embedded && hasTopIdentityBlock && hasBodyAfterHeader ? <CardDivider /> : null}
        {!embedded && switchNotice ? <SwitchNoticeStrip notice={switchNotice} /> : null}
        {(poolTokensText || poolHasLockedCycle) && pool ? (
          <div data-testid="quota-pool-summary" className="px-4 pb-1.5 pt-1 text-11 tabular-nums text-[var(--text-secondary)]">
            <div className="flex items-baseline justify-between gap-2">
              <span>{poolTokensText ?? ''}</span>
              {poolHasLockedCycle && pool.cycleRemainingPercent != null ? (
                <span>{t('modelGroups.balance.cycleRemaining', { percent: pool.cycleRemainingPercent })}</span>
              ) : null}
            </div>
            {poolHasLockedCycle && pool.usableNowPercent != null ? (
              <div className="mt-1">
                <QuotaBar
                  usedPercent={100 - pool.usableNowPercent}
                  showRemaining
                  cycleRemainingPercent={poolRecoveryTarget}
                  ariaLabel={title ?? t('quotaCard.windowsRegionLabel')}
                  className="h-[5px]"
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {embedded && windowBlocks.length ? (
          // 嵌入态各行是 subgrid,共用这里(或外层共享网格)的四列。
          <div
            data-testid="quota-window-grid"
            className={cn(
              'grid gap-x-4 px-4 py-1',
              subgrid ? 'grid-cols-subgrid' : QUOTA_WINDOW_COLUMNS,
            )}
          >
            {windowBlocks}
          </div>
        ) : (
          windowBlocks
        )}
        {!embedded && windows.length === 0 && windowAction ? (
          <div className="flex justify-end px-4">{windowAction}</div>
        ) : null}
        {account.refreshFailure ? (
          <ErrorNotice
            role="status"
            className="mx-4 my-2"
            message={t('quotaCard.codexRefreshFailed')}
            actions={
              <Button
                variant="secondary"
                disabled={account.refreshFailure.retrying}
                onClick={account.refreshFailure.retry}
              >
                {t(account.refreshFailure.retrying ? 'quotaCard.retryingQuota' : 'quotaCard.retryQuota')}
              </Button>
            }
          />
        ) : emptyText ? (
          <div className="px-4 py-2 text-[var(--text-secondary)]">{emptyText}</div>
        ) : null}
        {notices.map((notice, index) => (
          <React.Fragment key={index}>
            <CardDivider />
            <div
              data-testid="quota-status"
              className={cn(
                'px-4 py-2 font-medium',
                notice.tone === 'crit'
                  ? 'text-[var(--quota-bar-crit)]'
                  : 'text-[var(--quota-bar-warn)]',
              )}
            >
              {notice.text}
            </div>
          </React.Fragment>
        ))}
        {expiring.length ? (
          <>
            {!embedded && <CardDivider />}
            <QuotaExpiringBlock items={expiring} nowMs={nowMs} t={t} pool={pool} />
          </>
        ) : null}
        {poolHasRecovery && pool ? (
          <>
            <CardDivider />
            <QuotaRecoveryBlock recovery={pool.recovery} nowMs={nowMs} t={t} maxWaves={2} />
          </>
        ) : null}
        {details.length ? (
          <>
            {!embedded && <CardDivider />}
            <section
              className={cn(
                'px-4 py-2 text-12 tabular-nums text-[var(--text-secondary)]',
                embedded ? 'flex flex-wrap gap-x-3 gap-y-1' : 'space-y-1',
              )}
            >
              {details.map((detail, index) => (
                <div key={index}>{detail}</div>
              ))}
            </section>
          </>
        ) : null}

        {sections?.map((section, index) => (
          <React.Fragment key={index}>
            <CardDivider />
            {section}
          </React.Fragment>
        ))}

        {sessionUsage || consumptionSummary ? (
          <>
            <CardDivider />
            <SessionUsageSection
              sessionUsage={sessionUsage}
              consumptionSummary={consumptionSummary}
              t={t}
            />
          </>
        ) : null}

        {/* 附加内容（如费用明细的长说明）不参与 w-max 卡片的宽度计算，只填满已有宽度并换行。 */}
        {children ? <div className="w-0 min-w-full">{children}</div> : null}

        {turnUsage ? (
          <>
            <CardDivider />
            <TurnUsageSection turnUsage={turnUsage} t={t} />
          </>
        ) : null}
      </div>

      {dashboardLabel ? (
        <>
          <CardDivider />
          <button
            ref={dashboardButtonRef}
            type="button"
            onClick={onOpenDashboard}
            className="mx-2 mt-0.5 flex w-[calc(100%_-_16px)] items-center gap-2 rounded-full px-2 py-1.5 text-left font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface-elevated)] active:scale-[0.98]"
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              className="shrink-0 opacity-75"
            >
              <path d="M2 12V7M7 12V2M12 12V5" />
            </svg>
            <span>{dashboardLabel}</span>
          </button>
        </>
      ) : null}

      {staleMinutes !== null ? (
        <>
          <CardDivider />
          <div className="px-4 py-1.5 text-12 tabular-nums text-[var(--text-secondary)]">
            {t('quotaCard.staleData', { minutes: staleMinutes })}
          </div>
        </>
      ) : null}
    </div>
  );
}
