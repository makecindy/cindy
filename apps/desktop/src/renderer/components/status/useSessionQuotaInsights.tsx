/**
 * useSessionQuotaInsights — 为任务底栏悬浮卡片（TodaySpendChip / PluginEngineUsageChip）
 * 统一计算智能路由归属、最近切换提示与跨供应商任务消耗拆分。
 *
 * 仅在悬浮卡片展开（enabled = true）时订阅消息流与计算统计，收起时零开销。
 */

import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
import type { ProviderView } from '@cindy/model-providers';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { useChatDisplaySnapshot } from '@/components/chat/ChatDisplaySnapshotContext';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import { cn } from '@/lib/utils';
import type { ModelGroupsConfig, ModelGroupSessionBindingView } from '../../../shared/modelGroups';
import {
  buildProviderConsumptionSummary,
  buildQuotaRoutingInfo,
  buildQuotaSwitchNotice,
  resolveReadableProviderLabel,
  type NamedPluginEngineRef,
  type QuotaHoverCardConsumptionSummary,
  type QuotaHoverCardRoutingInfo,
  type QuotaHoverCardSwitchNotice,
} from './sessionQuotaRouting';
import { UsageCostDetails } from './UsageCostDetails';
import { findLatestTurnUsageSummary, toQuotaHoverCardTurnUsage } from './latestTurnUsage';
import type { QuotaHoverCardTurnUsage } from './QuotaHoverCard';

export interface SessionQuotaRoutingContext {
  binding?: ModelGroupSessionBindingView | null;
  modelGroupsConfig?: ModelGroupsConfig | null;
  lastRouteChange?: Session['runtimeLastRouteChange'] | null;
  providers?: readonly Pick<ProviderView, 'id' | 'name'>[];
  pluginEngines?: readonly NamedPluginEngineRef[];
}

const EMPTY_MESSAGES: readonly ChatMessage[] = [];

export function useSessionMessagesWhenOpen(
  sessionId: string | undefined,
  enabled: boolean,
): readonly ChatMessage[] {
  const displaySnapshot = useChatDisplaySnapshot(enabled ? sessionId : undefined);
  const [storeMessages, setStoreMessages] = useState<readonly ChatMessage[]>(() => {
    if (!enabled || !sessionId) return EMPTY_MESSAGES;
    return makerChatStore.getSnapshot(sessionId).messages;
  });

  useEffect(() => {
    if (!enabled || !sessionId || displaySnapshot) {
      if (!enabled || !sessionId) setStoreMessages(EMPTY_MESSAGES);
      return undefined;
    }
    const sync = () => {
      setStoreMessages(makerChatStore.getSnapshot(sessionId).messages);
    };
    sync();
    return makerChatStore.subscribe(sessionId, sync);
  }, [displaySnapshot, enabled, sessionId]);

  if (!enabled || !sessionId) return EMPTY_MESSAGES;
  return displaySnapshot ? displaySnapshot.messages : storeMessages;
}

export function useSessionQuotaInsights(input: {
  sessionId?: string;
  enabled: boolean;
  routingContext?: SessionQuotaRoutingContext | null;
  currentProviderId?: string | null;
  currentProviderName?: string | null;
  currentModelId?: string | null;
  currentModelName?: string | null;
  costDetails?: readonly UsageCostRow[] | null;
  sessionUsage?: SessionUsageMoney | null;
  sessionTokens?: number | null;
}): {
  routingInfo: QuotaHoverCardRoutingInfo | null;
  switchNotice: QuotaHoverCardSwitchNotice | null;
  consumptionSummary: QuotaHoverCardConsumptionSummary | null;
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
    costDetails,
    sessionUsage,
    sessionTokens,
  } = input;

  const messages = useSessionMessagesWhenOpen(sessionId, enabled);

  const resolvedProviderName = useMemo(
    () =>
      resolveReadableProviderLabel(currentProviderId, {
        providerName: currentProviderName,
        providers: routingContext?.providers,
        pluginEngines: routingContext?.pluginEngines,
        t,
      }) ?? currentProviderName ?? null,
    [currentProviderId, currentProviderName, routingContext?.providers, routingContext?.pluginEngines, t],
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
            currentProviderName: resolvedProviderName,
            currentModelName,
            t,
          })
        : null,
    [
      enabled,
      routingContext?.lastRouteChange,
      routingContext?.providers,
      routingContext?.pluginEngines,
      messages,
      resolvedProviderName,
      currentModelName,
      t,
    ],
  );

  const consumptionSummary = useMemo(
    () =>
      enabled
        ? buildProviderConsumptionSummary({
            messages,
            costDetails,
            lastRouteChange: routingContext?.lastRouteChange,
            currentProviderId,
            currentProviderName: resolvedProviderName,
            currentModelId,
            currentModelName,
            providers: routingContext?.providers,
            pluginEngines: routingContext?.pluginEngines,
            sessionUsage,
            sessionTokens,
            t,
          })
        : null,
    [
      enabled,
      messages,
      costDetails,
      routingContext?.lastRouteChange,
      routingContext?.providers,
      routingContext?.pluginEngines,
      currentProviderId,
      resolvedProviderName,
      currentModelId,
      currentModelName,
      sessionUsage,
      sessionTokens,
      t,
    ],
  );

  const latestTurnUsage = useMemo(
    () => (enabled ? toQuotaHoverCardTurnUsage(findLatestTurnUsageSummary(messages), t) : null),
    [enabled, messages, t],
  );

  return { routingInfo, switchNotice, consumptionSummary, latestTurnUsage };
}

/** 已有跨供应商摘要时，把完整按模型/渠道账单收纳在轻折叠行内，避免重复信息撑高悬浮卡。 */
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
