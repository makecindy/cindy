import { DisplayPricingDetails } from '@/components/DisplayPricingDetails';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import { useCodexContextWindow } from '@/hooks/useCodexContextWindow';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatContextWindow, type UnifiedModelEntry } from '@cindy/model-providers';

import { cn } from '@/lib/utils';
import {
  modelPriceDetailRows,
  modelPriceDiscountLabelValues,
  type ModelPricePresentation,
} from '@/lib/modelPriceFormat';
import type { Effort } from '@/lib/userPreferences.types';
import { EFFORT_TIER_COLORS, effortTierColor } from '@/themes/effortTierColors';
import type { AgentKind } from '@/hooks/useAgentCapabilities';

import { isPluginEngineEffort } from '../../../shared/pluginEngines';
import { ModelHarnessPicker, type HostRoutedPluginHarnessOption } from './ModelHarnessPicker';
import {
  EffortQuickMenu,
  codexEffortDescription,
  hasCodexSubagentEffortDistinction,
} from './EffortQuickMenu';
import { Switch } from '@/components/ui/switch';
import type { BoundPluginDisplayEntry, UnifiedEngine, UnifiedRowConfig } from './unifiedModelSelection';

export type ModelConfigFlyoutState = 'recommended' | 'customized' | 'favorite';

export interface ModelConfigFlyoutProps {
  entry: UnifiedModelEntry | BoundPluginDisplayEntry;
  config: UnifiedRowConfig | null;
  state: ModelConfigFlyoutState;
  sourceLabel: string;
  deviceId?: string;
  price: ModelPricePresentation | null;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  justFavorited?: boolean;
  disabled?: boolean;
  overlayContentClassName?: string;
  engineLocked?: boolean;
  harnessOnly?: boolean;
  pluginHarnesses?: readonly HostRoutedPluginHarnessOption[];
  boundPluginUnavailable?: React.ReactNode;
  onEngineChange: (engine: UnifiedEngine) => void;
  onEffortChange: (effort: Effort) => void;
  onFastChange: (enabled: boolean | 'ultrafast') => void;
  thinking?: { enabled: boolean; disabled?: boolean; onChange: (enabled: boolean) => void };
  onResetToRecommended: () => void;
  onAddFavorite: () => void;
  onRemoveFavorite: () => void;
}

export function ModelConfigFlyout({
  entry,
  config,
  state,
  sourceLabel,
  deviceId,
  price,
  effortLabelOf,
  justFavorited = false,
  disabled = false,
  engineLocked = false,
  harnessOnly = false,
  pluginHarnesses,
  boundPluginUnavailable,
  onEngineChange,
  onEffortChange,
  onFastChange,
  thinking,
  onResetToRecommended,
  onAddFavorite,
  onRemoveFavorite,
}: ModelConfigFlyoutProps) {
  const { t } = useTranslation();
  const displayName = localizedModelName(entry.displayName, t);
  const activePlugin = pluginHarnesses?.find(option => option.active)
    ?? (!config && pluginHarnesses?.length === 1 ? pluginHarnesses[0] : undefined);
  const byokEffort = activePlugin?.byokEffort;
  const showThinking = !byokEffort && config?.agent === 'pi' && config.capability?.thinkingToggle === true;
  const showSlider = config && !showThinking && config.efforts.length > 1;
  const effortStatusKind =
    config && !harnessOnly && !byokEffort && !showThinking && !showSlider
      ? config.efforts.length === 1
        ? 'fixed'
        : config.capability?.effortsUnknown === true
          ? 'unknown'
          : 'none'
      : null;
  const fixedEffort = effortStatusKind === 'fixed' ? (config?.efforts[0] ?? null) : null;
  const contextLimit = useModelContextLimit(deviceId || !config ? null : {
    providerId: entry.providerId,
    agent: config.engine === 'cc' ? 'claude-code' : config.engine,
    modelId: config.wireModelId ?? entry.modelId,
  });
  const contextWindow = contextLimit.limit ?? config?.capability?.contextWindow ?? 0;
  const codexDefaultContext = config?.engine === 'codex';
  const remoteCodexContext = useCodexContextWindow({
    enabled: Boolean(deviceId) && codexDefaultContext,
    deviceId,
    providerId: entry.providerId,
    modelId: config?.wireModelId ?? entry.modelId,
  });
  const codexContext = codexDefaultContext
    ? deviceId ? remoteCodexContext : contextLimit.codexContext ?? null
    : null;
  const starred = state === 'favorite' || justFavorited;

  const discount = price?.kind === 'priced' ? price.discount : undefined;
  const priceRows =
    price?.kind === 'priced' ? modelPriceDetailRows(price.current, price.original) : [];
  const priceDetailTitle = priceRows.some((row) => row.originalValue)
    ? priceRows
        .filter((row) => row.originalValue)
        .map(
          (row) =>
            `${t(`newChat.modelSelector.pricing.${row.kind}`)} ${row.value} ← ${row.originalValue}`,
        )
        .join(' · ')
    : null;
  const priceFootnote =
    price?.kind === 'priced'
      ? price.current.source === 'subscription-reference'
        ? t('newChat.modelSelector.pricing.subscriptionEstimate')
        : price.current.approximate
          ? t('newChat.modelSelector.pricing.fixedFx')
          : null
      : null;

  return (
    <div
      role="group"
      aria-label={`${displayName} ${t('newChat.modelSelector.options')}`}
      className="flex flex-col"
    >
      <div className="flex items-start gap-2">
        <span
          title={displayName}
          className="line-clamp-2 min-w-0 flex-1 text-14 font-semibold leading-[1.35] text-[var(--model-item-text)]"
        >
          {displayName}
        </span>
        {config && !harnessOnly && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => (state === 'favorite' ? onRemoveFavorite() : onAddFavorite())}
            title={
              state === 'favorite'
                ? t('newChat.modelSelector.unified.removeFavorite')
                : t('newChat.modelSelector.unified.addFavorite')
            }
            aria-label={
              state === 'favorite'
                ? t('newChat.modelSelector.unified.removeFavorite')
                : t('newChat.modelSelector.unified.addFavorite')
            }
            className={cn(
              'mt-[1px] flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-colors',
              starred
                ? 'text-[var(--favorite-star)]'
                : 'text-[var(--text-tertiary)] hover:text-[var(--favorite-star)]',
              disabled && 'cursor-not-allowed opacity-50',
            )}
          >
            <Star size={14} fill={starred ? 'currentColor' : 'none'} />
          </button>
        )}
      </div>

      <div className="truncate border-b border-[var(--model-dropdown-border)] pb-2.5 pt-0.5 text-12 text-[var(--text-tertiary)]">
        {sourceLabel}
        {(codexDefaultContext || contextWindow > 0) && (
          <>
            {' · '}
            {t('newChat.modelSelector.meta.context', {
              value: codexDefaultContext
                ? codexContext ? formatContextWindow(codexContext.contextWindow) : t('settings.providers.models.advanced.codexContextUnknown')
                : formatContextWindow(contextWindow),
            })}
          </>
        )}
      </div>

      {codexDefaultContext && (
        <p className="pt-1.5 text-11 leading-relaxed text-[var(--text-tertiary)]">
          {t('ccAgent.layout.contextRing.codexAutoHint')}
        </p>
      )}

      {!harnessOnly && showThinking && thinking && (
        <div className="flex items-center justify-between gap-2 pt-3.5 text-13 text-[var(--text-primary)]">
          <span>{t('newChat.modelSelector.thinking')}</span>
          <Switch
            aria-label={t('newChat.modelSelector.thinking')}
            checked={thinking.enabled}
            disabled={disabled || thinking.disabled}
            onCheckedChange={thinking.onChange}
          />
        </div>
      )}
      {config && effortStatusKind === 'fixed' && fixedEffort && (
        <div
          data-effort-status="fixed"
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-3 text-12 leading-[1.333]"
        >
          <span className="text-[var(--text-tertiary)]">{t('newChat.modelSelector.effortLabel')}</span>
          <span className="ml-auto flex min-w-0 max-w-full items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <span
              aria-hidden
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: effortTierColor(fixedEffort) }}
            />
            <span className="truncate">{effortLabelOf(config.agent, fixedEffort)}</span>
            <span className="shrink-0 font-normal text-[var(--text-tertiary)]">
              · {t('newChat.modelSelector.effortStatus.fixed')}
            </span>
          </span>
        </div>
      )}
      {effortStatusKind === 'unknown' && (
        <div data-effort-status="unknown" className="flex flex-col gap-0.5 pt-3">
          <span className="text-12 leading-[1.333] text-[var(--text-tertiary)]">
            {t('newChat.modelSelector.effortLabel')}
          </span>
          <p className="text-11 leading-[1.45] text-[var(--text-secondary)]">
            {t('newChat.modelSelector.effortStatus.unknown')}
          </p>
          <p className="text-11 leading-[1.45] text-[var(--text-secondary)]">
            {t('newChat.modelSelector.effortStatus.unknownManual')}
          </p>
        </div>
      )}
      {effortStatusKind === 'none' && (
        <div
          data-effort-status="none"
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-3 text-12 leading-[1.333]"
        >
          <span className="text-[var(--text-tertiary)]">{t('newChat.modelSelector.effortLabel')}</span>
          <span className="ml-auto text-[var(--text-secondary)]">
            {t('newChat.modelSelector.effortStatus.none')}
          </span>
        </div>
      )}
      {config && !harnessOnly && !byokEffort && (showSlider || config.fastCapable) && (
        <EffortQuickMenu
          className={cn('w-full', effortStatusKind ? 'pt-2.5' : 'pt-3.5')}
          efforts={showSlider ? config.efforts : []}
          effort={config.effort}
          recommended={config.capability?.defaultEffort ?? null}
          labelOf={(effort) => effortLabelOf(config.agent, effort)}
          descriptionOf={
            hasCodexSubagentEffortDistinction(config.agent, config.efforts)
              ? (effort) => codexEffortDescription(t, config.agent, config.efforts, effort)
              : undefined
          }
          onEffortChange={onEffortChange}
          speed={config.fastCapable
            ? {
                value: config.fast,
                ultrafast: config.capability?.supportsUltrafastMode === true,
                onChange: onFastChange,
              }
            : null}
          disabled={disabled}
        />
      )}

      {byokEffort && byokEffort.efforts.length > 1 && (
        <EffortQuickMenu
          className="w-full pt-3.5"
          efforts={byokEffort.efforts}
          effort={byokEffort.effort}
          recommended={byokEffort.defaultEffort}
          unselectedLabel={t('newChat.modelSelector.effortLabel')}
          labelOf={(effort) => t(`effortLevels.${effort}`, { defaultValue: effort })}
          onEffortChange={(effort) => isPluginEngineEffort(effort) && activePlugin?.onSelectEffort?.(effort)}
          speed={null}
          disabled={disabled}
        />
      )}

      <ModelHarnessPicker
        entry={entry.recommended === undefined ? null : entry}
        value={config?.engine ?? null}
        disabled={disabled}
        locked={engineLocked}
        selectOnClick={harnessOnly}
        pluginHarnesses={pluginHarnesses}
        boundPluginUnavailable={boundPluginUnavailable}
        onChange={onEngineChange}
      />

      {config?.capability?.displayPricing && config.capability.currency && (
        <div className="mt-2.5 max-h-72 overflow-y-auto border-t border-[var(--model-dropdown-border)] pt-2.5">
          <DisplayPricingDetails model={config.capability} />
        </div>
      )}
      {!config?.capability?.displayPricing && price && (
        <div className="mt-2.5 border-t border-[var(--model-dropdown-border)] pt-2 text-12 leading-[1.7] text-[var(--text-tertiary)]">
          <div className="flex flex-wrap items-baseline gap-x-1">
            <span>{t('newChat.modelSelector.pricing.title')}</span>
            {price.kind === 'free' ? (
              <span className="font-semibold" style={{ color: EFFORT_TIER_COLORS.low }}>
                · {t('newChat.modelSelector.pricing.free')}
              </span>
            ) : (
              discount !== undefined && (
                <span className="font-semibold" style={{ color: EFFORT_TIER_COLORS.low }}>
                  ·{' '}
                  {t(
                    'newChat.modelSelector.pricing.discountedVsStandard',
                    modelPriceDiscountLabelValues(discount),
                  )}
                </span>
              )
            )}
          </div>
          {price.kind === 'priced' && (
            <div
              title={priceDetailTitle ?? undefined}
              className="flex flex-wrap items-baseline gap-x-1.5 tabular-nums text-[var(--text-secondary)]"
            >
              {priceRows.map((row, index) => (
                <span key={row.kind} className="whitespace-nowrap">
                  {index > 0 && <span className="pr-1.5 opacity-60">·</span>}
                  {t(`newChat.modelSelector.pricing.${row.kind}`)}{' '}
                  <span className="font-medium text-[var(--model-item-text)]">{row.value}</span>
                </span>
              ))}
            </div>
          )}
          {priceFootnote && (
            <div className="text-11 leading-[1.5] text-[var(--text-tertiary)]">{priceFootnote}</div>
          )}
        </div>
      )}

      {config && !harnessOnly && (
        <div className="mt-2 flex min-h-[22px] items-center justify-between border-t border-[var(--model-dropdown-border)] pt-2 text-11">
          <span
            className={
              state === 'recommended' ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]'
            }
          >
            {state === 'favorite'
              ? t('newChat.modelSelector.unified.favoriteConfig')
              : state === 'customized'
                ? t('newChat.modelSelector.unified.customized')
                : t('newChat.modelSelector.unified.recommendedConfig')}
          </span>
          {state === 'favorite' ? (
            <button
              type="button"
              disabled={disabled}
              onClick={onRemoveFavorite}
              className="shrink-0 text-[var(--text-secondary)] underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('newChat.modelSelector.unified.removeFavorite')}
            </button>
          ) : state === 'customized' ? (
            <button
              type="button"
              disabled={disabled}
              onClick={onResetToRecommended}
              className="shrink-0 text-[var(--text-secondary)] underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('newChat.modelSelector.unified.reset')}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
