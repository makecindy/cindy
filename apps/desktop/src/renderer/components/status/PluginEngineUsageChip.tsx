import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  clampPluginQuotaPercent,
  effectivePluginWindowMinutes,
  formatPluginQuotaPercent,
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
} from '@cindy/maker-shared/plugin-engine-quota';
import { quotaLevelFromRemaining, type QuotaLevel } from '@cindy/maker-shared/quota-level';
import { computeWeightedQuotaPool, type WeightedQuotaPoolResult } from '@cindy/maker-shared/quota-pool-math';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useUsageChipCollapsed } from '@/hooks/useUsageChipCollapsed';
import { readPluginEngineUsage } from '@/hooks/pluginEngineUsage';
import { formatCompactTimeUntilReset } from '@/lib/compactQuotaCountdown';
import { attachCapacityNotesToCard, useSubscriptionCapacity } from '@/hooks/useSubscriptionCapacity';
import { useSessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import { useSessionTokens } from '@/hooks/useSessionTokens';
import { useUsageCostDetails } from '@/hooks/useUsageCostDetails';
import { formatCompactTokens, formatTurnCostMoney } from '@/lib/usageFormat';
import { handOffTabFromCard } from '@/lib/focusTraversal';
import type { RegionalMoney } from '../../../shared/regionalMoney';
import { pluginEngineProviderId } from '../../../shared/pluginEngines';
import {
  registerStatusBarCard,
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
  type StatusBarCardHandle,
} from '@/lib/statusBarCards';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { QUOTA_TEXT_COLOR_CLASSES } from './QuotaBar';
import { MixedBalanceHeader, mixedBalanceSections, mixedBalanceSegments } from './MixedBalanceCard';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { QuotaHoverCard, type QuotaHoverCardSessionUsage } from './QuotaHoverCard';
import {
  CollapsibleUsageCostDetails,
  useSessionQuotaInsights,
  type SessionQuotaRoutingContext,
} from './useSessionQuotaInsights';
import { UsageChipLabel } from './UsageChipLabel';
import { QuotaResetConfetti } from './QuotaResetConfetti';
import { quotaFullCelebrations } from './quotaFullCelebrations';
import {
  computeCountdownTickDelayMs,
  RESET_PENDING_MAX_MS,
  useQuotaResetRollup,
  type ChipWindowSlot,
} from './quotaResetRollup';
import {
  formatPluginWindowFallbackLabel,
  pluginEngineUsageAccount,
  pluginEngineUsageBalances,
} from './pluginEngineUsageAccount';

const REMAINING_PLACEHOLDER = '__REMAINING__';

interface PluginChipWindowSegment extends ChipWindowSlot {
  label: string;
  resetPending: boolean;
  level: QuotaLevel;
}

function isResetPending(resetsAtMs: number | null, nowMs: number): boolean {
  return (
    typeof resetsAtMs === 'number' &&
    resetsAtMs <= nowMs &&
    nowMs - resetsAtMs < RESET_PENDING_MAX_MS
  );
}

function interpolateRemaining(text: string, remaining: React.ReactNode): React.ReactNode {
  const index = text.indexOf(REMAINING_PLACEHOLDER);
  if (index < 0) return text;
  return (
    <>
      {text.slice(0, index)}
      {remaining}
      {text.slice(index + REMAINING_PLACEHOLDER.length)}
    </>
  );
}

function renderSegmentedLabel(segments: React.ReactNode[]): React.ReactNode {
  return segments.map((seg, i) => (
    <span key={i} className="inline-flex min-h-5 shrink-0 items-center whitespace-nowrap">
      {i > 0 && (
        <span aria-hidden="true" className="mx-2 inline-block h-3 w-px bg-current opacity-30" />
      )}
      <span className="tabular-nums">{seg}</span>
    </span>
  ));
}

export function PluginEngineUsageChip({
  engineKey,
  providerId,
  name,
  deviceId,
  running,
  sessionId,
  taskSessionId,
  hosted = false,
  hostedForDeviceId,
  modelId,
  modelName,
  mixedBalance = null,
  sessionInitialMoney = null,
  sessionInitialCostUsd = null,
  sessionInitialUsdApproximate = false,
  sessionInitialTokens = null,
  routingContext = null,
}: {
  mixedBalance?: RouteBalance | null;
  engineKey: string;
  providerId?: string | null;
  name?: string;
  deviceId: string | null;
  running: boolean;
  sessionId?: string;
  taskSessionId?: string;
  hosted?: boolean;
  hostedForDeviceId?: string;
  modelId?: string | null;
  modelName?: string | null;
  sessionInitialMoney?: RegionalMoney | null;
  sessionInitialCostUsd?: number | null;
  sessionInitialUsdApproximate?: boolean;
  sessionInitialTokens?: number | null;
  routingContext?: SessionQuotaRoutingContext | null;
}) {
  const { t, i18n } = useTranslation();
  const { collapsed, setCollapsed } = useUsageChipCollapsed();
  const mixed = mixedBalance && mixedBalance.left != null ? mixedBalance : null;
  const [usage, setUsage] = useState<GhostHarnessUsage | null>(null);
  const [now, setNow] = useState(Date.now);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    let active = true;
    let pending = false;
    let retriedMissingUsage = false;
    let nextRead = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (!active || document.hidden || pending || !isDataOwnerGenerationCurrent(owner)) return;
      clearTimeout(timer);
      const delay = nextRead - Date.now();
      if (delay > 0) {
        timer = setTimeout(check, delay);
        return;
      }
      pending = true;
      const task = sessionId ? {
        sessionId,
        ...(hosted ? { hosted: true as const, ...(!deviceId && hostedForDeviceId ? { hostedForDeviceId } : {}) } : {}),
      } : undefined;
      const read = readPluginEngineUsage(owner, deviceId, engineKey, task);
      const snapshot = await read.result;
      nextRead = read.freshUntil;
      pending = false;
      if (!active || !isDataOwnerGenerationCurrent(owner)) return;
      setNow(Date.now());
      setUsage(snapshot);
      if (deviceId && !snapshot && !retriedMissingUsage) {
        retriedMissingUsage = true;
        timer = setTimeout(check, Math.max(0, nextRead - Date.now()) + 1);
        return;
      }
      if (snapshot) retriedMissingUsage = false;
      const resets =
        snapshot?.windows?.flatMap((row) =>
          row.resetsAt && row.resetsAt > Date.now() ? [row.resetsAt] : [],
        ) ?? [];
      if (resets.length) {
        timer = setTimeout(
          check,
          Math.min(2_147_483_647, Math.max(nextRead, Math.min(...resets)) - Date.now() + 1),
        );
      }
    };
    refresh.current = check;
    void check();
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      clearTimeout(timer);
      refresh.current = () => {};
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [engineKey, deviceId, sessionId, hosted, hostedForDeviceId]);

  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) refresh.current();
    wasRunning.current = running;
  }, [running]);

  const modelRef = useMemo<PluginQuotaModelRef | null>(
    () => (modelId || modelName ? { id: modelId ?? null, displayName: modelName ?? null } : null),
    [modelId, modelName],
  );

  const quotaProviderId = pluginEngineProviderId(engineKey);
  const knownMultiPool = isAntigravityProviderId(providerId ?? quotaProviderId, name);
  const hasConcreteModel = Boolean(modelRef?.id && modelRef.id.trim() !== 'default');

  const { chipWindows, hasSelectedWindows } = useMemo<{
    chipWindows: PluginChipWindowSegment[];
    hasSelectedWindows: boolean;
  }>(() => {
    if (!usage?.windows?.length) return { chipWindows: [], hasSelectedWindows: false };
    const selected = selectPluginWindowsForModel(usage.windows, modelRef, now, {
      strictModelMatch: knownMultiPool && hasConcreteModel,
      includeExpired: true,
      ...(knownMultiPool ? { knownMultiPool: true } : {}),
    });
    const activeOrPending = selected.windows.filter((row) => {
      if (row.resetsAt === undefined || !Number.isFinite(row.resetsAt)) return true;
      return row.resetsAt > now || isResetPending(row.resetsAt, now);
    });
    return {
      hasSelectedWindows: selected.windows.length > 0,
      chipWindows: activeOrPending.slice(0, 3).map((row) => {
        const minutes = effectivePluginWindowMinutes(row);
        const resetsAtMs =
          typeof row.resetsAt === 'number' && Number.isFinite(row.resetsAt) && row.resetsAt > 0
            ? row.resetsAt
            : null;
        const countdown = formatCompactTimeUntilReset(
          resetsAtMs !== null ? resetsAtMs / 1000 : null,
          now,
          t,
          minutes,
        );
        const remainingPercent = clampPluginQuotaPercent(row.remainingPercent);
        return {
          key: JSON.stringify([engineKey, row.label, minutes ?? 'na']),
          label: countdown ?? formatPluginWindowFallbackLabel(row, t),
          remainingPercent,
          resetsAtMs,
          resetPending: isResetPending(resetsAtMs, now),
          level: quotaLevelFromRemaining(remainingPercent),
        };
      }),
    };
  }, [usage, modelRef, now, engineKey, knownMultiPool, hasConcreteModel, t]);

  const windowSlotA = chipWindows[0] ?? null;
  const windowSlotB = chipWindows[1] ?? null;
  const windowSlotC = chipWindows[2] ?? null;
  const rollupA = useQuotaResetRollup(windowSlotA);
  const rollupB = useQuotaResetRollup(windowSlotB);
  const rollupC = useQuotaResetRollup(windowSlotC);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const expanded = !collapsed;
  const [popoverPortalHost, setPopoverPortalHost] = useState<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);
  const openSourceRef = useRef<'hover' | 'focus' | null>(null);
  const focusTakenRef = useRef(false);
  const restoringFocusRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const statusCardHandleRef = useRef<StatusBarCardHandle | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current === null) return;
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = null;
  }, []);
  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current === null) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  }, []);
  const keepOpen = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
  }, [clearCloseTimer, clearOpenTimer]);
  const restoreFocus = useCallback(() => {
    const shouldRestore = focusTakenRef.current;
    focusTakenRef.current = false;
    openSourceRef.current = null;
    if (!shouldRestore) return;
    const activeElement = document.activeElement;
    const focusStillOwned =
      triggerRef.current === activeElement || contentRef.current?.contains(activeElement) === true;
    const focusLostOrDetached =
      activeElement === null || activeElement === document.body || !activeElement.isConnected;
    if (!focusStillOwned && !focusLostOrDetached) return;
    restoringFocusRef.current = true;
    triggerRef.current?.focus({ preventScroll: true });
    restoringFocusRef.current = false;
  }, []);
  const openImmediately = useCallback(() => {
    keepOpen();
    openSourceRef.current = 'focus';
    setNow(Date.now());
    setPopoverOpen(true);
    refresh.current();
  }, [keepOpen]);
  const closeImmediately = useCallback(() => {
    keepOpen();
    setPopoverOpen(false);
    restoreFocus();
  }, [keepOpen, restoreFocus]);
  const scheduleOpen = useCallback(() => {
    clearCloseTimer();
    clearOpenTimer();
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      openSourceRef.current = 'hover';
      setNow(Date.now());
      setPopoverOpen(true);
      refresh.current();
    }, STATUS_CARD_HOVER_OPEN_DELAY_MS);
  }, [clearCloseTimer, clearOpenTimer]);
  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setPopoverOpen(false);
      restoreFocus();
    }, STATUS_CARD_HOVER_CLOSE_GRACE_MS);
  }, [clearCloseTimer, clearOpenTimer, restoreFocus]);

  useEffect(() => {
    const handle = registerStatusBarCard('quota', () => {
      keepOpen();
      setPopoverOpen(false);
      restoreFocus();
    });
    statusCardHandleRef.current = handle;
    return () => {
      statusCardHandleRef.current = null;
      handle.unregister();
    };
  }, [keepOpen, restoreFocus]);
  useEffect(() => {
    if (!popoverOpen) {
      statusCardHandleRef.current?.release();
      return;
    }
    statusCardHandleRef.current?.request();
  }, [popoverOpen]);

  const contextIdentity = JSON.stringify([sessionId ?? null, engineKey, deviceId ?? null, modelId ?? null]);
  const prevContextRef = useRef(contextIdentity);
  useLayoutEffect(() => {
    if (prevContextRef.current === contextIdentity) return;
    prevContextRef.current = contextIdentity;
    pointerInsideRef.current = false;
    focusInsideRef.current = false;
    closeImmediately();
  }, [closeImmediately, contextIdentity]);

  useEffect(
    () => () => {
      clearOpenTimer();
      clearCloseTimer();
    },
    [clearCloseTimer, clearOpenTimer],
  );

  const mixedRecoveryAtMs = mixed?.pool?.recovery.nextWave?.atMs ?? null;
  const resetsAtSignature = [
    ...chipWindows.map((window) => window.resetsAtMs ?? 'na'),
    ...(mixedRecoveryAtMs !== null ? [mixedRecoveryAtMs] : []),
  ].join(',');
  const chipResetsAtMsList = useMemo(
    () =>
      resetsAtSignature === ''
        ? []
        : resetsAtSignature.split(',').map((value) => (value === 'na' ? null : Number(value))),
    [resetsAtSignature],
  );
  useEffect(() => {
    if (chipResetsAtMsList.length === 0 && !popoverOpen) return undefined;
    const delay = computeCountdownTickDelayMs(chipResetsAtMsList, Date.now());
    const timer = window.setTimeout(() => {
      if (!document.hidden) setNow(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [chipResetsAtMsList, popoverOpen, now]);

  const hasPendingResetWindow = chipWindows.some((window) => window.resetPending);
  useEffect(() => {
    if (!hasPendingResetWindow) return;
    refresh.current();
  }, [hasPendingResetWindow, now]);

  const capacityEstimates = useSubscriptionCapacity({
    providerId: quotaProviderId,
    sessionId,
    enabled: popoverOpen && !deviceId && !hosted && !mixed,
  });

  const visibleTaskSessionId = popoverOpen ? taskSessionId : undefined;
  const sessionUsage = useSessionUsageMoney(
    visibleTaskSessionId,
    sessionInitialMoney,
    sessionInitialCostUsd,
    sessionInitialUsdApproximate,
  );
  const sessionTokens = useSessionTokens(visibleTaskSessionId, sessionInitialTokens);
  const usageDetails = useUsageCostDetails(taskSessionId, popoverOpen);
  const costDetails = usageDetails?.rows;
  const { routingInfo, switchNotice, consumptionSummary, sessionTokenTotal, latestTurnUsage } = useSessionQuotaInsights({
    sessionId: taskSessionId,
    enabled: popoverOpen,
    routingContext,
    currentProviderId: providerId ?? quotaProviderId,
    currentProviderName: name || null,
    currentModelId: modelId,
    currentModelName: modelName,
    costDetails,
    recordedTaskTokens: usageDetails?.recordedTaskTokens,
    sessionUsage: taskSessionId ? sessionUsage : null,
    sessionTokens: taskSessionId ? sessionTokens : null,
  });
  const quotaCardSessionUsage = useMemo<QuotaHoverCardSessionUsage | null>(() => {
    if (!taskSessionId) return null;
    const { actualMoney, estimatedValueMoney, totalMoney, actualAmounts, estimatedAmounts } = sessionUsage;
    const positiveTokens =
      typeof sessionTokenTotal === 'number' && Number.isFinite(sessionTokenTotal) && sessionTokenTotal > 0
        ? Math.floor(sessionTokenTotal)
        : null;
    if (!actualMoney?.amount && !estimatedValueMoney?.amount && positiveTokens === null) {
      return null;
    }
    const formatAmounts = (amounts: RegionalMoney[] | undefined, fallback: RegionalMoney) =>
      (amounts?.length ? amounts : [fallback]).map((money) => formatTurnCostMoney(money)).join(' + ');
    return {
      costText: totalMoney?.amount ? formatTurnCostMoney(totalMoney) : null,
      tokensText: positiveTokens !== null ? formatCompactTokens(positiveTokens) : null,
      costIsEstimate:
        totalMoney?.kind === 'value-estimate' ||
        Boolean(!actualMoney?.amount && estimatedValueMoney?.amount),
      ...(actualMoney?.amount ? { actualCostText: formatAmounts(actualAmounts, actualMoney) } : {}),
      ...(estimatedValueMoney?.amount
        ? { estimatedValueText: formatAmounts(estimatedAmounts, estimatedValueMoney) }
        : {}),
    };
  }, [taskSessionId, sessionUsage, sessionTokenTotal]);

  const chipRef = useRef<HTMLDivElement | null>(null);
  // 跨窗口同步收起会直接卸载持有焦点的收起按钮，焦点被静默丢到 body。只在「真
  // 从展开转收起」且焦点悬空在 body 时把焦点还给触发器；排除首次挂载与直点路径
  // （handleUsageCollapse 已显式归还触发器）。与 TodaySpendChip 同一把尺子。
  const prevCollapsedRef = useRef(collapsed);
  const collapseControlOwnedFocusRef = useRef(false);
  useEffect(() => {
    const wasCollapsed = prevCollapsedRef.current;
    prevCollapsedRef.current = collapsed;
    if (!collapsed || wasCollapsed) return;
    const controlOwnedFocus = collapseControlOwnedFocusRef.current;
    collapseControlOwnedFocusRef.current = false;
    if (!controlOwnedFocus || document.activeElement !== document.body) return;
    // 与 handleUsageCollapse 同一守卫：裸 focus() 会走触发器 onFocus，立即重开
    // 浮层——同步收起后归还焦点不得顺带把详情卡片再弹出来。
    restoringFocusRef.current = true;
    focusTakenRef.current = true;
    triggerRef.current?.focus({ preventScroll: true });
    restoringFocusRef.current = false;
    // 同步路径没有 close 兜底去消费所有权标志（直点路径走 closeImmediately →
    // restore）；这里直接清掉，否则之后触发器失焦到 body 时宽限定时器会把它
    // 当成「卡片仍持有焦点」抢回。与 TodaySpendChip 同一把尺子。
    focusTakenRef.current = false;
  }, [collapsed]);
  const segmentElsRef = useRef<Record<string, HTMLSpanElement | null>>({});
  const celebrationProvider = JSON.stringify([deviceId ?? 'local', engineKey]);
  const [confettiBurst, setConfettiBurst] = useState<{ nonce: number; anchor: HTMLElement } | null>(
    null,
  );
  useEffect(() => {
    if (!chipRef.current || chipWindows.length === 0) return;
    const key = quotaFullCelebrations.observe(
      celebrationProvider,
      chipWindows,
      usage?.updatedAt ?? null,
    );
    if (
      key === null ||
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    ) {
      return;
    }
    const anchor = segmentElsRef.current[key] ?? chipRef.current;
    setConfettiBurst((prev) => ({ nonce: (prev?.nonce ?? 0) + 1, anchor }));
  });

  if (!usage) return null;

  const balances = pluginEngineUsageBalances(usage, i18n.language, t);
  const windowSegments: React.ReactNode[] = chipWindows.map((window, index) => {
    if (window.resetPending) {
      return (
        <React.Fragment key={window.key}>
          {t('todaySpend.resetPendingSegment', { label: window.label, defaultValue: '{{label}}' })}
          <span className="motion-safe:animate-pulse">…</span>
        </React.Fragment>
      );
    }
    const rollup = index === 0 ? rollupA : index === 1 ? rollupB : rollupC;
    const text = t('todaySpend.claude.windowSegment', {
      label: window.label,
      remaining: REMAINING_PLACEHOLDER,
      defaultValue: '{{label}} {{remaining}}',
    });
    const remaining = formatPluginQuotaPercent(rollup?.percent ?? window.remainingPercent);
    return (
      <span
        key={window.key}
        ref={(el) => {
          segmentElsRef.current[window.key] = el;
        }}
      >
        {interpolateRemaining(
          text,
          window.level !== 'normal' ? (
            <span className={QUOTA_TEXT_COLOR_CLASSES[window.level]}>{remaining}</span>
          ) : (
            remaining
          ),
        )}
      </span>
    );
  });

  const balanceSegments: React.ReactNode[] =
    windowSegments.length === 0 && balances.length > 0
      ? [
          <span
            key="balance"
            className={
              usage.balances?.[0] && Number(usage.balances[0].amount) <= 0
                ? QUOTA_TEXT_COLOR_CLASSES.crit
                : undefined
            }
          >
            {balances[0]}
          </span>,
        ]
      : [];
  if (!mixed && !hasSelectedWindows && balanceSegments.length === 0) return null;

  const chipSegments = mixed
    ? mixedBalanceSegments(mixed, t, now)
    : windowSegments.length > 0
      ? windowSegments
      : balanceSegments.length > 0
        ? balanceSegments
        : [t('quotaCard.resetPending')];
  // 收起态摘要与任务额度 chip 同一把尺子：告警窗口优先(crit 优先于 warn)，没有告警
  // 才留最近的一段。收起只压缩信息量，不把额度预警藏到悬停之后(#15000)。
  const alertingWindowIndex = (() => {
    const crit = chipWindows.findIndex((window) => !window.resetPending && window.level === 'crit');
    return crit >= 0 ? crit : chipWindows.findIndex((window) => !window.resetPending && window.level === 'warn');
  })();
  const collapsedSummary = mixed
    // 混合余额的「快过期」提示同样要留在收起态里，不能只剩一个百分比。
    ? (chipSegments.length > 1 ? renderSegmentedLabel(chipSegments) : chipSegments[0])
    : alertingWindowIndex >= 0
      ? windowSegments[alertingWindowIndex]
      : chipSegments[0];

  const title = name || t('quotaCard.usageTitle');
  const baseAccount = pluginEngineUsageAccount(usage, {
    title: mixed ? t('modelGroups.balance.current') : title,
    now,
    language: i18n.language,
    t,
    model: modelRef,
    ...(mixed ? { identity: title } : {}),
  });
  const account = !deviceId && !hosted && !mixed
    ? attachCapacityNotesToCard(baseAccount, capacityEstimates, i18n.language, t)
    : baseAccount;

  let singleAccountPool: WeightedQuotaPoolResult | null = null;
  if (!mixed && usage.windows?.length) {
    const computed = computeWeightedQuotaPool(
      [
        {
          id: engineKey,
          name: title,
          family: `acp-plugin:${engineKey}`,
          capacity: capacityEstimates,
          usage: { plugin: usage },
          model: modelRef ?? { id: null },
        },
      ],
      now,
    );
    if (
      computed.shortThrottled
      || (computed.usableNowPercent !== null && computed.usableNowPercent <= 50 && computed.recovery.waves.length > 0)
    ) {
      singleAccountPool = computed;
    }
  }

  const handleUsageCollapse = () => {
    pointerInsideRef.current = false;
    focusInsideRef.current = false;
    restoringFocusRef.current = true;
    focusTakenRef.current = true;
    triggerRef.current?.focus({ preventScroll: true });
    restoringFocusRef.current = false;
    closeImmediately();
    setCollapsed(true);
  };
  const collapseControl = !collapsed ? (
    <Tip text={t('quotaCard.collapseDetails')}>
      <Button type="button" variant="secondary" tone="quiet" size="sm"
        aria-label={t('quotaCard.collapseDetails')} data-testid="task-usage-collapse"
        onFocus={() => { collapseControlOwnedFocusRef.current = true; }}
        onBlur={() => { collapseControlOwnedFocusRef.current = false; }}
        className="w-7 shrink-0 px-0" onClick={handleUsageCollapse}>
        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
    </Tip>
  ) : null;

  const buttonClass = cn(
    collapsed ? 'inline-flex h-5 min-w-0 max-w-full items-center' : 'inline-flex min-h-5 min-w-0 max-w-full flex-wrap items-center justify-end gap-y-1',
    'text-12 font-medium leading-none tabular-nums',
    'text-[var(--msg-tool-card-chevron)] hover:text-foreground',
    'border-0 bg-transparent p-0 m-0',
    'transition-colors',
    'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] rounded-full',
  );

  return (
    <div ref={chipRef} className={cn('inline-flex items-center gap-3', collapsed ? 'h-5 min-w-0 max-w-full' : 'min-h-7 min-w-0 max-w-full')}>
      <Popover
        open={popoverOpen}
        onOpenChange={(open) => {
          if (!open) closeImmediately();
        }}
        modal={false}
      >
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            onClick={(event) => {
              event.preventDefault();
              if (collapsed) setCollapsed(false);
              openImmediately();
            }}
            onMouseEnter={() => {
              pointerInsideRef.current = true;
              scheduleOpen();
            }}
            onMouseLeave={() => {
              pointerInsideRef.current = false;
              if (!focusInsideRef.current) scheduleClose();
            }}
            onFocus={() => {
              if (restoringFocusRef.current) return;
              focusInsideRef.current = true;
              openImmediately();
            }}
            onBlur={() => {
              focusInsideRef.current = false;
              scheduleClose();
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              closeImmediately();
            }}
            className={buttonClass}
            aria-label={collapsed ? undefined : t('quotaCard.usageTitle')}
            data-testid="task-usage-trigger"
          >
            <UsageChipLabel collapsed={!expanded} label={renderSegmentedLabel(chipSegments)}
              summary={collapsedSummary} />
          </button>
        </PopoverTrigger>
        {/* 收起按钮排在浮层宿主之后：Tab 从卡片向前接力按 DOM 顺序走，按钮在卡前
            会被跳过（与 TodaySpendChip 同一修正）。宿主 display:contents、卡片浮动，
            视觉顺序不变。 */}
        <div ref={setPopoverPortalHost} className="contents" />
        {collapseControl}
        <PopoverContent
          ref={contentRef}
          portalContainer={popoverPortalHost}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Tab') return;
            const cardRoot = event.currentTarget;
            if (!(cardRoot instanceof HTMLElement)) return;
            if (handOffTabFromCard(cardRoot, event)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (openSourceRef.current !== 'focus') return;
            // 收起态不搬焦点：焦点留在触发器上，Enter/Space 才能展开并记住偏好。
            if (collapsed) return;
            const focusTarget = contentRef.current?.querySelector<HTMLElement>('[role=region]');
            focusTarget?.focus({ preventScroll: true });
            focusTakenRef.current = Boolean(focusTarget && document.activeElement === focusTarget);
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocus();
          }}
          onEscapeKeyDown={closeImmediately}
          onMouseEnter={() => {
            pointerInsideRef.current = true;
            keepOpen();
          }}
          onMouseLeave={() => {
            pointerInsideRef.current = false;
            if (!focusInsideRef.current) scheduleClose();
          }}
          onFocusCapture={() => {
            focusInsideRef.current = true;
            focusTakenRef.current = true;
            keepOpen();
          }}
          onBlurCapture={(event) => {
            const nextTarget = event.relatedTarget;
            if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
            if (restoringFocusRef.current) return;
            focusInsideRef.current = false;
            focusTakenRef.current = false;
            openSourceRef.current = null;
            scheduleClose();
          }}
          className="w-auto max-w-[calc(100vw-16px)] border-0 bg-transparent p-0 shadow-none"
        >
          <QuotaHoverCard
            account={account}
            pool={singleAccountPool}
            nowMs={now}
            routingInfo={routingInfo}
            switchNotice={switchNotice}
            consumptionSummary={consumptionSummary}
            sessionUsage={quotaCardSessionUsage}
            turnUsage={taskSessionId ? latestTurnUsage : null}
            header={
              mixed ? (
                <MixedBalanceHeader
                  balance={mixed}
                  t={t}
                  nowMs={now}
                  isSmartRoute={Boolean(routingInfo)}
                  strategyLabel={routingInfo?.strategyLabel ?? null}
                />
              ) : undefined
            }
            sections={mixed ? mixedBalanceSections(mixed, t) : undefined}
          >
            {taskSessionId && costDetails?.length ? (
              <CollapsibleUsageCostDetails rows={costDetails} />
            ) : null}
          </QuotaHoverCard>
        </PopoverContent>
      </Popover>
      {confettiBurst && (
        <QuotaResetConfetti
          key={confettiBurst.nonce}
          anchor={confettiBurst.anchor}
          onDone={() => setConfettiBurst(null)}
        />
      )}
    </div>
  );
}
