import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { PLUGIN_USAGE_ERROR_RETRY_MS, PLUGIN_USAGE_READ_INTERVAL_MS } from '@cindy/plugin-protocol';
import {
  clampPluginQuotaPercent,
  effectivePluginWindowMinutes,
  formatPluginQuotaPercent,
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
} from '@cindy/maker-shared/plugin-engine-quota';
import { quotaLevelFromRemaining, type QuotaLevel } from '@cindy/maker-shared/quota-level';
import { computeWeightedQuotaPool, type WeightedQuotaPoolResult } from '@cindy/maker-shared/quota-pool-math';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { peekPluginEngineUsage, readPluginEngineUsage } from '@/hooks/pluginEngineUsage';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import { formatCompactTimeUntilReset } from '@/lib/compactQuotaCountdown';
import { attachCapacityNotesToCard, useSubscriptionCapacity } from '@/hooks/useSubscriptionCapacity';
import { useSessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import { useSessionTokens } from '@/hooks/useSessionTokens';
import { useUsageCostDetails } from '@/hooks/useUsageCostDetails';
import { formatCompactTokens, formatTurnCostMoney } from '@/lib/usageFormat';
import { handOffTabFromCard, handOffTabIntoCard } from '@/lib/focusTraversal';
import { isClassicalLocale, modernLocaleOf } from '../../../shared/locale';
import type { RegionalMoney } from '../../../shared/regionalMoney';
import { pluginEngineProviderId } from '../../../shared/pluginEngines';
import { isSessionSubscriptionEstimate } from '../../../shared/turnEstimateAmounts';
import {
  isInRightSidebarTerritory,
  registerStatusBarCard,
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
  type StatusBarCardHandle,
} from '@/lib/statusBarCards';
import { cn } from '@/lib/utils';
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
const SETTLING_READ_DELAY_MS = 3 * PLUGIN_USAGE_READ_INTERVAL_MS;
const settlingReads = new WeakMap<DataOwnerGeneration, Map<string, number | null>>();

function settlingReadsFor(owner: DataOwnerGeneration): Map<string, number | null> {
  const existing = settlingReads.get(owner);
  if (existing) return existing;
  const created = new Map<string, number | null>();
  settlingReads.set(owner, created);
  return created;
}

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
    <React.Fragment key={i}>
      {i > 0 && (
        <span aria-hidden="true" className="mx-2 inline-block h-3 w-px bg-current opacity-30" />
      )}
      <span className="tabular-nums">{seg}</span>
    </React.Fragment>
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
  visible = true,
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
  visible?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const mixed = mixedBalance && mixedBalance.left != null ? mixedBalance : null;
  const peekTask = sessionId ? {
    sessionId,
    ...(hosted ? { hosted: true as const, ...(!deviceId && hostedForDeviceId ? { hostedForDeviceId } : {}) } : {}),
  } : undefined;
  const ownerForPeek = getDataOwnerGeneration();
  const targetKey = `${ownerForPeek.dataOwnerId ?? ''}:${ownerForPeek.generation}:${deviceId ?? ''}:${engineKey}:${sessionId ?? ''}:${hosted ? '1' : '0'}:${hostedForDeviceId ?? ''}`;
  const [usageState, setUsageState] = useState<{
    targetKey: string;
    usage: GhostHarnessUsage | null;
    lastReadFailed: boolean;
  }>(() => ({
    targetKey,
    usage: peekPluginEngineUsage(ownerForPeek, deviceId, engineKey, peekTask),
    lastReadFailed: false,
  }));
  const usage = usageState.targetKey === targetKey
    ? usageState.usage
    : peekPluginEngineUsage(ownerForPeek, deviceId, engineKey, peekTask);
  const lastReadFailed = usageState.targetKey === targetKey && usageState.lastReadFailed;
  const [now, setNow] = useState(Date.now);
  const refresh = useRef<() => void>(() => {});
  const pollsWhileRunning = !deviceId && !hosted && !hostedForDeviceId
    && isAntigravityProviderId(pluginEngineProviderId(engineKey));
  const runningRef = useRef(running);
  runningRef.current = running;

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    let active = true;
    let pending = false;
    let retriedMissingUsage = false;
    let nextRead = 0;
    let resumeAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settling = settlingReadsFor(owner);
    const check = async () => {
      if (!active || !isDataOwnerGenerationCurrent(owner)) return;
      resumeAt = 0;
      if (pollsWhileRunning && runningRef.current) settling.set(targetKey, null);
      if (!isWindowShown() || pending) return;
      clearTimeout(timer);
      const delay = nextRead - Date.now();
      if (delay > 0) {
        timer = setTimeout(check, delay);
        return;
      }
      pending = true;
      const startedRunning = runningRef.current;
      const task = sessionId ? {
        sessionId,
        ...(hosted ? { hosted: true as const, ...(!deviceId && hostedForDeviceId ? { hostedForDeviceId } : {}) } : {}),
      } : undefined;
      const startedAt = Date.now();
      const read = readPluginEngineUsage(owner, deviceId, engineKey, task);
      const requested = read.freshUntil === Infinity;
      const snapshot = await read.result;
      nextRead = read.freshUntil;
      pending = false;
      if (!active || !isDataOwnerGenerationCurrent(owner)) return;
      setNow(Date.now());
      setUsageState({ targetKey, usage: snapshot, lastReadFailed: read.lastReadFailed === true });
      if (deviceId && !snapshot && !retriedMissingUsage) {
        retriedMissingUsage = true;
        timer = setTimeout(check, Math.max(0, nextRead - Date.now()) + 1);
        return;
      }
      if (snapshot) retriedMissingUsage = false;
      if (pollsWhileRunning && (runningRef.current || startedRunning)) {
        const now = Date.now();
        const cachedMissingUsage = !requested && !snapshot;
        const lastReadAt = cachedMissingUsage ? nextRead - PLUGIN_USAGE_ERROR_RETRY_MS : now;
        const pollAt = runningRef.current ? Math.max(lastReadAt + PLUGIN_USAGE_READ_INTERVAL_MS, nextRead) : nextRead;
        if (requested || cachedMissingUsage) resumeAt = pollAt;
        timer = setTimeout(check, Math.max(0, pollAt - now) + 1);
        return;
      }
      let settleAt = pollsWhileRunning ? settling.get(targetKey) : undefined;
      if (settleAt === null) {
        settleAt = Date.now() + SETTLING_READ_DELAY_MS;
        settling.set(targetKey, settleAt);
      } else if (settleAt !== undefined && requested && startedAt >= settleAt) {
        settling.delete(targetKey);
        settleAt = undefined;
        resumeAt = nextRead;
      }
      const resets =
        snapshot?.windows?.flatMap((row) =>
          row.resetsAt && row.resetsAt > Date.now() ? [row.resetsAt] : [],
        ) ?? [];
      const wakeUps = settleAt === undefined ? resets : [...resets, settleAt];
      if (wakeUps.length) {
        const wakeAt = Math.max(nextRead, Math.min(...wakeUps));
        if (settleAt !== undefined) resumeAt = wakeAt;
        timer = setTimeout(check, Math.min(2_147_483_647, wakeAt - Date.now() + 1));
      }
    };
    const resume = () => {
      if (Date.now() >= resumeAt) void check();
    };
    refresh.current = check;
    void check();
    window.addEventListener('focus', resume);
    const unsubscribeShown = subscribeWindowShown((shown) => { if (shown) resume(); });
    return () => {
      active = false;
      clearTimeout(timer);
      refresh.current = () => {};
      window.removeEventListener('focus', resume);
      unsubscribeShown();
    };
  }, [engineKey, deviceId, sessionId, hosted, hostedForDeviceId, targetKey, pollsWhileRunning]);

  const wasRunning = useRef(running);
  useEffect(() => {
    if ((wasRunning.current && !running) || (pollsWhileRunning && !wasRunning.current && running)) {
      refresh.current();
    }
    wasRunning.current = running;
  }, [running, pollsWhileRunning]);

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
  const [inRightSidebar, setInRightSidebar] = useState(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);
  const openSourceRef = useRef<'hover' | 'focus' | null>(null);
  const focusTakenRef = useRef(false);
  const restoringFocusRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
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
    if (!shouldRestore || !visibleRef.current) return;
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
    if (!visibleRef.current) return;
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
    if (!visibleRef.current) return;
    clearCloseTimer();
    clearOpenTimer();
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      if (!visibleRef.current) return;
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
  useEffect(() => {
    if (visible) return;
    keepOpen();
    pointerInsideRef.current = false;
    focusInsideRef.current = false;
    focusTakenRef.current = false;
    openSourceRef.current = null;
    setPopoverOpen(false);
    statusCardHandleRef.current?.release();
  }, [visible, keepOpen]);
  useLayoutEffect(() => {
    if (visible && popoverOpen) {
      setInRightSidebar(isInRightSidebarTerritory(triggerRef.current ?? chipRef.current));
    }
  }, [visible, popoverOpen]);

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
  const { routingInfo, switchNotice, consumptionSummary, sessionTokenTotal, sessionCacheHitRateText, latestTurnUsage } = useSessionQuotaInsights({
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
      cacheHitRateText: sessionCacheHitRateText,
      tokensText: positiveTokens !== null ? formatCompactTokens(positiveTokens) : null,
      costIsEstimate:
        totalMoney?.kind === 'value-estimate' ||
        Boolean(!actualMoney?.amount && estimatedValueMoney?.amount),
      costIsSubscriptionValue: isSessionSubscriptionEstimate(sessionUsage),
      ...(actualMoney?.amount ? { actualCostText: formatAmounts(actualAmounts, actualMoney) } : {}),
      ...(estimatedValueMoney?.amount
        ? { estimatedValueText: formatAmounts(estimatedAmounts, estimatedValueMoney) }
        : {}),
    };
  }, [taskSessionId, sessionUsage, sessionTokenTotal, sessionCacheHitRateText]);

  const chipRef = useRef<HTMLDivElement | null>(null);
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

  let staleUpdatedAtLabel: string | null = null;
  if (
    !mixed
    && lastReadFailed
    && typeof usage.updatedAt === 'number'
    && Number.isFinite(usage.updatedAt)
    && usage.updatedAt > 0
  ) {
    const locale = i18n.resolvedLanguage ?? i18n.language;
    staleUpdatedAtLabel = t('providerShare.insights.updated', {
      time: new Intl.DateTimeFormat(
        isClassicalLocale(locale) ? modernLocaleOf(locale) : locale,
        { dateStyle: 'medium', timeStyle: 'short' },
      ).format(usage.updatedAt),
    });
  }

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

  const chipSegments = [
    ...(mixed
      ? mixedBalanceSegments(mixed, t, now)
      : windowSegments.length > 0
        ? windowSegments
        : balanceSegments.length > 0
          ? balanceSegments
          : [t('quotaCard.resetPending')]),
    ...(staleUpdatedAtLabel ? [staleUpdatedAtLabel] : []),
  ];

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

  const buttonClass = cn(
    'inline-flex h-5 shrink-0 items-center',
    'text-12 font-medium leading-none tabular-nums',
    'text-[var(--msg-tool-card-chevron)] hover:text-foreground',
    'border-0 bg-transparent p-0 m-0',
    'transition-colors',
    'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] rounded-full',
  );

  return (
    <div ref={chipRef} className="inline-flex h-5 shrink-0 items-center gap-3">
      <Popover
        open={visible && popoverOpen}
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
              if (event.key === 'Escape') {
                event.preventDefault();
                closeImmediately();
                return;
              }
              if (event.key === 'Tab' && handOffTabIntoCard(contentRef.current, event)) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            className={buttonClass}
            aria-label={t('quotaCard.usageTitle')}
            data-testid="task-usage-trigger"
          >
            {renderSegmentedLabel(chipSegments)}
          </button>
        </PopoverTrigger>
        <PopoverContent
          ref={contentRef}
          data-rsb-territory={inRightSidebar ? '' : undefined}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Tab') return;
            const cardRoot = event.currentTarget;
            if (!(cardRoot instanceof HTMLElement)) return;
            if (handOffTabFromCard(cardRoot, event, triggerRef.current)) {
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
            updatedAtLabel={staleUpdatedAtLabel ?? undefined}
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
