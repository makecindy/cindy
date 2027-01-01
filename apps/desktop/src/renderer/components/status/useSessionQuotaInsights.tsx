import React, { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
import type { ProviderView } from '@cindy/model-providers';
import { isStreamingContentOnlyUpdate } from '@/components/chat/streamingMessageProjection';
import { makerChatStore, type SessionChatState } from '@/lib/makerChatStore';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import { cn } from '@/lib/utils';
import type { ModelGroupsConfig, ModelGroupSessionBindingView } from '../../../shared/modelGroups';
import {
  buildQuotaRoutingInfo,
  buildQuotaSwitchNotice,
  projectSessionQuotaUsage,
  resolveReadableProviderLabel,
  type NamedPluginEngineRef,
  type QuotaHoverCardConsumptionSummary,
  type QuotaHoverCardRoutingInfo,
  type QuotaHoverCardSwitchNotice,
} from './sessionQuotaRouting';
import { UsageCostDetails } from './UsageCostDetails';
import { findLatestTurnUsageSummary, formatTurnUsagePercent, toQuotaHoverCardTurnUsage } from './latestTurnUsage';
import type { QuotaHoverCardTurnUsage } from './QuotaHoverCard';

export interface SessionQuotaRoutingContext {
  binding?: ModelGroupSessionBindingView | null;
  modelGroupsConfig?: ModelGroupsConfig | null;
  lastRouteChange?: Session['runtimeLastRouteChange'] | null;
  clearedAt?: Session['clearedAt'];
  historyIncludesInheritedUsage?: boolean;
  deviceNameFor?: (deviceId: string) => string | null;
  taskHostDeviceName?: string | null;
  providers?: readonly Pick<ProviderView, 'id' | 'name'>[];
  pluginEngines?: readonly NamedPluginEngineRef[];
}

const EMPTY_MESSAGES = [] as const;
const NOOP_UNSUBSCRIBE = () => {};

function useSessionUsageSnapshot(sessionId: string | undefined) {
  const stableRef = useRef<{ sessionId: string; snapshot: SessionChatState } | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => sessionId ? makerChatStore.subscribe(sessionId, listener) : NOOP_UNSUBSCRIBE,
    [sessionId],
  );
  const getSnapshot = useCallback(() => {
    if (!sessionId) return null;
    const live = makerChatStore.getSnapshot(sessionId);
    const cached = stableRef.current;
    if (
      cached &&
      cached.sessionId === sessionId &&
      cached.snapshot.historyLoaded === live.historyLoaded &&
      cached.snapshot.hasMoreMessages === live.hasMoreMessages &&
      cached.snapshot.historyWindowIslands === live.historyWindowIslands &&
      isStreamingContentOnlyUpdate(cached.snapshot.messages, live.messages)
    ) {
      return cached.snapshot;
    }
    stableRef.current = { sessionId, snapshot: live };
    return live;
  }, [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useSessionQuotaInsights(input: {
  sessionId?: string;
  enabled: boolean;
  routingContext?: SessionQuotaRoutingContext | null;
  currentProviderId?: string | null;
  currentProviderName?: string | null;
  currentModelId?: string | null;
  currentModelName?: string | null;
  currentModelIsDelegated?: boolean;
  costDetails?: readonly UsageCostRow[] | null;
  sessionUsage?: SessionUsageMoney | null;
  sessionTokens?: number | null;
  recordedTaskTokens?: number | null;
}): {
  routingInfo: QuotaHoverCardRoutingInfo | null;
  switchNotice: QuotaHoverCardSwitchNotice | null;
  consumptionSummary: QuotaHoverCardConsumptionSummary | null;
  sessionCacheHitRateText: string | null;
  sessionTokenTotal: number | null;
  latestTurnUsage: QuotaHoverCardTurnUsage | null;
} {
  const { t } = useTranslation();
  const {
    sessionId,
    enabled,
    routingContext,
    currentProviderId,
    currentProviderName,
    currentModelId,
    currentModelName,
    currentModelIsDelegated,
    costDetails,
    sessionUsage,
    sessionTokens,
    recordedTaskTokens,
  } = input;

  const snapshot = useSessionUsageSnapshot(enabled ? sessionId : undefined);
  const messages = snapshot?.messages ?? EMPTY_MESSAGES;
  const historyCleared = Boolean(
    routingContext?.clearedAt || (enabled && sessionId && makerChatStore.hasClearedHistory(sessionId)),
  );
  const historyComplete = Boolean(
    snapshot?.historyLoaded && !snapshot.hasMoreMessages && (snapshot.historyWindowIslands?.length ?? 0) === 0,
  );

  const resolvedProviderName = useMemo(
    () =>
      resolveReadableProviderLabel(currentProviderId, {
        providerName: currentProviderName,
        providers: routingContext?.providers,
        pluginEngines: routingContext?.pluginEngines,
      }) ?? currentProviderName ?? null,
    [currentProviderId, currentProviderName, routingContext?.providers, routingContext?.pluginEngines],
  );

  const routingInfo = useMemo(
    () =>
      buildQuotaRoutingInfo({
        binding: routingContext?.binding,
        config: routingContext?.modelGroupsConfig,
        providerName: resolvedProviderName,
        modelName: currentModelName,
        t,
      }),
    [routingContext?.binding, routingContext?.modelGroupsConfig, resolvedProviderName, currentModelName, t],
  );

  const switchNotice = useMemo(
    () =>
      enabled
        ? buildQuotaSwitchNotice({
            lastRouteChange: routingContext?.lastRouteChange,
            messages,
            providers: routingContext?.providers,
            pluginEngines: routingContext?.pluginEngines,
            currentModelName,
            deviceNameFor: routingContext?.deviceNameFor,
            taskHostDeviceName: routingContext?.taskHostDeviceName,
            t,
          })
        : null,
    [
      enabled,
      routingContext?.lastRouteChange,
      routingContext?.providers,
      routingContext?.pluginEngines,
      messages,
      currentModelName,
      routingContext?.deviceNameFor,
      routingContext?.taskHostDeviceName,
      t,
    ],
  );

  const usage = useMemo(
    () =>
      enabled
        ? projectSessionQuotaUsage({
            messages,
            historyComplete,
            historyCleared,
            historyIncludesInheritedUsage: routingContext?.historyIncludesInheritedUsage,
            costDetails,
            lastRouteChange: routingContext?.lastRouteChange,
            currentProviderId,
            currentProviderName: resolvedProviderName,
            currentModelId,
            currentModelName,
            currentModelIsDelegated,
            providers: routingContext?.providers,
            pluginEngines: routingContext?.pluginEngines,
            sessionUsage: sessionUsage ?? null,
            sessionTokens,
            recordedTaskTokens,
            t,
          })
        : null,
    [
      enabled,
      messages,
      historyComplete,
      historyCleared,
      routingContext?.historyIncludesInheritedUsage,
      costDetails,
      routingContext?.lastRouteChange,
      routingContext?.providers,
      routingContext?.pluginEngines,
      currentProviderId,
      resolvedProviderName,
      currentModelId,
      currentModelName,
      currentModelIsDelegated,
      sessionUsage,
      sessionTokens,
      recordedTaskTokens,
      t,
    ],
  );

  const latestTurnUsage = useMemo(
    () => (enabled ? toQuotaHoverCardTurnUsage(findLatestTurnUsageSummary(messages), t) : null),
    [enabled, messages, t],
  );

  return {
    routingInfo,
    switchNotice,
    consumptionSummary: usage?.consumptionSummary ?? null,
    sessionCacheHitRateText: formatTurnUsagePercent(usage?.cacheHitRate ?? null),
    sessionTokenTotal: usage?.totalTokens ?? sessionTokens ?? null,
    latestTurnUsage,
  };
}

export function CollapsibleUsageCostDetails({
  rows,
}: {
  rows: UsageCostRow[] | null | undefined;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="px-4 pb-1 pt-1">
      <div aria-hidden="true" className="mb-1.5 h-px bg-[var(--border-default)]" />
      <button
        type="button"
        aria-expanded={expanded}
        data-testid="quota-cost-details-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 rounded-lg py-1 text-12 text-[var(--text-secondary)] transition-colors duration-[var(--motion-fast)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span>{t(expanded ? 'quotaCard.hideItemizedCost' : 'quotaCard.showItemizedCost')}</span>
        {expanded ? (
          <ChevronUp size={12} strokeWidth={1.85} aria-hidden="true" className="shrink-0" />
        ) : (
          <ChevronDown size={12} strokeWidth={1.85} aria-hidden="true" className="shrink-0" />
        )}
      </button>
      <div
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
          expanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
        )}
      >
        <div className="overflow-hidden">
          <div className="pb-1 pt-2">
            <UsageCostDetails rows={rows} />
          </div>
        </div>
      </div>
    </div>
  );
}
