import { ByokGroupQuota } from './ByokGroupQuota';
import type { ComponentProps } from 'react';
import { UpstreamApplicationGuide, type UpstreamApplication } from './UpstreamApplicationGuide';
import { localizedModelDescription } from '@/lib/modelDescriptions';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { Lock, SlidersHorizontal, Star } from 'lucide-react';
import { SpeedIcon } from './SpeedIcon';
import { useTranslation } from 'react-i18next';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';

import type { ProviderView, UnifiedModelEntry } from '@cindy/model-providers';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { COMPOSER_MENU_ROW, menuRowAttrs } from '@/components/ui/menu-row';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { isCustomRoutedProvider, modelSupplierLabel } from '@cindy/model-providers';
import type { Effort } from '@/lib/userPreferences.types';

import { PriceFreeBadge, PriceTierMarks, type UnifiedRowPriceDisplay } from './priceTierMarks';

import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { ModelSourceDetails } from './ModelSourceDetails';
import { RowQuickConfigButton } from './EffortQuickMenu';
import type { EffortScrubOutcome, EffortWriteResult } from './useEffortScrubGesture';

import { agentOptionOf } from './agentOptions';
import { ModelIconMark, SourceRouteModelMark } from './ModelIconMark';
import { anchorKey, type BoundPluginDisplayEntry, type UnifiedAnchor, type UnifiedRowConfig } from './unifiedModelSelection';

export type { UnifiedRowPriceDisplay } from './priceTierMarks';

const litWholeMarks = (paidPct: number, tier: 1 | 2 | 3): number =>
  Math.min(tier, Math.max(1, Math.round((paidPct / 100) * tier)));

const supplierOwners = new WeakMap<ProviderView, Map<string, Set<string>>>();
function hasDuplicateSupplier(provider: ProviderView | undefined, label: string | undefined): boolean {
  if (!provider || !label) return false;
  let owners = supplierOwners.get(provider);
  if (!owners) {
    owners = new Map();
    for (const models of Object.values(provider.models)) for (const model of models ?? []) {
      const supplier = modelSupplierLabel(model.discoveredSource);
      if (!supplier || !model.discoveredSource) continue;
      const ids = owners.get(supplier) ?? new Set<string>();
      ids.add(model.discoveredSource.providerId);
      owners.set(supplier, ids);
    }
    supplierOwners.set(provider, owners);
  }
  return (owners.get(label)?.size ?? 0) > 1;
}
export function UnifiedModelRow({
  entry,
  anchor,
  config,
  pluginMark,
  pluginLabel,
  selected,
  active,
  isFavoriteRow,
  justFavorited,
  interactionDisabled,
  selectionUnavailable = false,
  effortLabelOf,
  compactEffortLabelOf,
  providers,
  onReveal,
  onSelect,
  onQuickConfig,
  quickConfigOpen = false,
  quickEffortScrub,
  onStar,
  onRevealForKeyboard,
  priceDisplay,
  groupQuota,
  configurationEnabled = true,
  customizable = true,
  upstreamApplication,
  paymentRequired = false,
  paymentRequiredLabel,
  paymentRequiredUnlockLabel,
  onPaymentRequired,
  sourceLabel,
  sourceNotice,
  modelNotice,
  measurementOnly = false,
  narrow = false,
  tabIndex = 0,
  position,
}: {
  measurementOnly?: boolean;
  narrow?: boolean;
  tabIndex?: number | undefined;
  position?: { index: number; total: number } | undefined;
  sourceLabel?: string;
  sourceNotice?: string | undefined;
  modelNotice?: ReactNode;
  entry: UnifiedModelEntry | BoundPluginDisplayEntry;
  anchor: UnifiedAnchor;
  config: UnifiedRowConfig | null;
  pluginMark?: ReactNode;
  pluginLabel?: string | undefined;
  selected: boolean;
  active: boolean;
  isFavoriteRow: boolean;
  justFavorited: boolean;
  interactionDisabled: boolean;
  selectionUnavailable?: boolean;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  compactEffortLabelOf?: (agent: AgentKind, effort: Effort) => string;
  providers: readonly ProviderView[];
  onReveal: (anchor: UnifiedAnchor, element: HTMLElement, toggle?: boolean) => void;
  onSelect: (element: HTMLElement) => void;
  onQuickConfig?: (anchor: UnifiedAnchor, element: HTMLElement) => void;
  quickConfigOpen?: boolean;
  quickEffortScrub?: {
    onEffortChange: (effort: Effort) => EffortWriteResult;
    onScrubStart: (anchor: UnifiedAnchor, element: HTMLElement, initialPos: number) => void;
    onScrubMove: (pos: number) => void;
    onScrubEnd: (anchor: UnifiedAnchor, outcome: EffortScrubOutcome) => void;
  };
  onStar?: () => void;
  onRevealForKeyboard: (anchor: UnifiedAnchor, element: HTMLElement) => void;
  priceDisplay?: UnifiedRowPriceDisplay;
  groupQuota?: Omit<ComponentProps<typeof ByokGroupQuota>, 'providers' | 'rowSource' | 'measurementOnly'> | undefined;
  configurationEnabled?: boolean | 'harness';
  customizable?: boolean;
  upstreamApplication?: { access: UpstreamApplication; grouped: boolean };
  paymentRequired?: boolean;
  paymentRequiredLabel?: string;
  paymentRequiredUnlockLabel?: string;
  onPaymentRequired?: () => void;
}) {
  const { t } = useTranslation();
  const narrowLayout = narrow && !measurementOnly;
  const displayName = localizedModelName(entry.displayName, t);
  const description = localizedModelDescription({ id: entry.modelId, group: entry.group }, t);
  const provider = providers.find((item) => item.id === entry.providerId);
  const wireModelId = config?.wireModelId ?? entry.modelId;
  const isSourceRoute = isSourceRouteProviderId(entry.providerId);
  const showModelId = !isSourceRoute && (!config || isCustomRoutedProvider(provider)) && wireModelId !== displayName;
  const source = !isSourceRoute && config ? entry.capabilities[config.agent]?.discoveredSource : undefined;
  const supplier = modelSupplierLabel(source);
  const duplicateSupplier = hasDuplicateSupplier(provider, supplier);
  const supplierLabel = duplicateSupplier ? `${supplier} (${source!.providerId})` : supplier;
  const connectionLabel = provider ? providerDisplayName(provider, t) : entry.providerId;
  const descriptionLabel = supplierLabel ?? connectionLabel;
  const sourceDisplayLabel = supplierLabel && sourceLabel
    ? sourceLabel === connectionLabel ? supplierLabel
      : sourceLabel.startsWith(`${connectionLabel} · `)
        ? supplierLabel + sourceLabel.slice(connectionLabel.length) : sourceLabel
    : sourceLabel;
  const priceSymbol = priceDisplay?.symbol ?? '$';
  const engineOption = config ? agentOptionOf(config.engine) : null;
  const openConfig = (element: HTMLElement, toggle = false) => {
    if (!paymentRequired && customizable) onReveal(anchor, element, toggle);
  };
  const tripleTitle = pluginLabel ?? (config && engineOption ? `${engineOption.label}${
    configurationEnabled === true && config.effort ? ` · ${effortLabelOf(config.agent, config.effort)}` : ''
  }${configurationEnabled === true && config.fast ? ` · ${t(config.fast === 'ultrafast' ? 'newChat.modelSelector.speed.ultrafast' : 'newChat.modelSelector.speed.fast')}` : ''}` : undefined);
  const effortScrubCapable =
    !measurementOnly &&
    customizable &&
    !paymentRequired &&
    configurationEnabled === true &&
    !!config &&
    config.efforts.length > 1 &&
    !!config.effort &&
    !(config.agent === 'pi' && config.capability?.thinkingToggle === true);
  const quickConfigurable =
    !measurementOnly &&
    !pluginLabel &&
    !!onQuickConfig &&
    customizable &&
    !paymentRequired &&
    configurationEnabled === true &&
    !!config &&
    (config.fastCapable || effortScrubCapable);
  const paymentRequiredActionLabel = paymentRequired
    ? [displayName, showModelId ? wireModelId : null, paymentRequiredUnlockLabel ?? paymentRequiredLabel]
        .filter(Boolean)
        .join(' · ')
    : undefined;

  const lockedFavorite = !!upstreamApplication && isFavoriteRow;
  const rowRootProps = measurementOnly ? {} : {
    role: 'option' as const,
    'aria-selected': selected,
    'aria-disabled': interactionDisabled || selectionUnavailable ? true : undefined,
    'aria-label': paymentRequiredActionLabel,
    'aria-keyshortcuts': paymentRequired || !customizable ? undefined : 'ArrowLeft',
    tabIndex: interactionDisabled ? -1 : tabIndex,
    'aria-posinset': position?.index,
    'aria-setsize': position?.total,
    'data-model-selected': selected ? ('true' as const) : undefined,
    ...menuRowAttrs(),
    'data-state': active || quickConfigOpen ? 'open' : selected ? 'checked' : undefined,
    'data-unified-anchor': anchorKey(anchor),
    onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => {
      if (interactionDisabled || paymentRequired || !customizable) return;
      event.preventDefault();
      openConfig(event.currentTarget);
    },
    onClick: (event: ReactMouseEvent<HTMLDivElement>) => {
      if (interactionDisabled) return;
      if (paymentRequired) {
        if (!selectionUnavailable || lockedFavorite) onPaymentRequired?.();
      } else if (!selectionUnavailable) {
        onSelect(event.currentTarget);
      }
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget || interactionDisabled) return;
      if (paymentRequired) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onPaymentRequired?.();
        }
        return;
      }
      if (event.key === 'ArrowLeft') {
        if (!customizable) return;
        event.preventDefault();
        onRevealForKeyboard(anchor, event.currentTarget);
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (!selectionUnavailable) onSelect(event.currentTarget);
    },
  };

  const starPinned = isFavoriteRow || justFavorited;
  const starButton = !measurementOnly && onStar ? (
    <button
      type="button"
      tabIndex={tabIndex}
      disabled={interactionDisabled || (paymentRequired && !lockedFavorite)}
      onClick={(event) => {
        event.stopPropagation();
        onStar();
      }}
      title={
        isFavoriteRow
          ? t('newChat.modelSelector.unified.removeFavorite')
          : t('newChat.modelSelector.unified.addFavorite')
      }
      aria-label={
        isFavoriteRow
          ? t('newChat.modelSelector.unified.removeFavorite')
          : t('newChat.modelSelector.unified.addFavorite')
      }
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity',
        isFavoriteRow || justFavorited
          ? 'text-[var(--favorite-star)] opacity-100'
          : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--favorite-star)]',
      )}
    >
      <Star size={14} fill={isFavoriteRow || justFavorited ? 'currentColor' : 'none'} />
    </button>
  ) : null;
  const customizeButton = !measurementOnly && (
    <button
      type="button"
      tabIndex={tabIndex}
      data-row-customize
      aria-expanded={active}
      aria-haspopup="dialog"
      disabled={interactionDisabled || paymentRequired}
      onClick={(event) => {
        event.stopPropagation();
        const row = event.currentTarget.closest('[data-unified-anchor]');
        if (row instanceof HTMLElement) openConfig(row, true);
      }}
      title={t('newChat.modelSelector.unified.customize')}
      aria-label={t('newChat.modelSelector.unified.customize')}
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity',
        active
          ? 'text-[var(--text-secondary)] opacity-100'
          : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--text-secondary)]',
      )}
    >
      <SlidersHorizontal size={14} />
    </button>
  );
  const paymentRequiredBadge =
    paymentRequired && paymentRequiredLabel ? (
      <Badge size="xs" data-payment-required-badge icon={<Lock size={10} />}>
        {paymentRequiredLabel}
      </Badge>
    ) : null;
  const paymentRequiredUnlock =
    paymentRequired && paymentRequiredUnlockLabel ? (
      <span
        data-payment-required-unlock
        className="invisible shrink-0 select-none text-11 font-medium text-[var(--text-secondary)] group-hover/row:visible group-focus-within/row:visible"
      >
        {paymentRequiredUnlockLabel}
      </span>
    ) : null;

  const sourceDetails = sourceLabel && config ? (
    !measurementOnly && (
      <ModelSourceDetails
        className={narrowLayout ? 'w-auto min-w-0 shrink pl-0 pt-0' : undefined}
        providerId={entry.providerId}
        label={sourceDisplayLabel ?? sourceLabel}
        customProviderName={provider?.customName}
        accountIdentity={
          provider?.openAiAccount?.identity?.trim() ||
            provider?.subscriptionAccount?.identity?.trim()
        }
        modelId={config?.wireModelId ?? entry.modelId}
        agent={config.agent}
      />
    )
  ) : description ? (
    <div
      title={descriptionLabel}
      className={cn(
        'min-w-0 max-w-[30ch] truncate text-12 font-normal leading-[1.4] text-[var(--text-secondary)]',
        !narrowLayout && 'pl-[26px] pt-px',
      )}
    >
      {descriptionLabel}
    </div>
  ) : null;
  const hasPrice = priceDisplay?.kind === 'free' || (priceDisplay?.kind === 'tier' && priceDisplay.tier !== undefined);
  const price = (
    <>
      {priceDisplay?.kind === 'free' && (
        <PriceFreeBadge label={t('newChat.modelSelector.pricing.free')} />
      )}
      {priceDisplay?.kind === 'tier' && priceDisplay.tier !== undefined && (
        <PriceTierMarks
          litOf={litWholeMarks}
          formatClipPct={String}
          exposeLit={false}
          priceDisplay={priceDisplay}
          symbol={priceSymbol}
          tier={priceDisplay.tier}
        />
      )}
    </>
  );
  const showCustomize = !!configurationEnabled && customizable;
  const renderTripleContent = (displayEffort: Effort | null) => {
    if (pluginMark) return pluginMark;
    const shownEffort = displayEffort ?? config?.effort ?? null;
    return config && engineOption ? (
      <>
        {measurementOnly
          ? <span className="h-3 w-3 shrink-0" />
          : <engineOption.Mark size={12} className="shrink-0" />}
        {configurationEnabled === true && shownEffort && (
          <span className="truncate">
            {(narrowLayout ? compactEffortLabelOf ?? effortLabelOf : effortLabelOf)(config.agent, shownEffort)}
          </span>
        )}
        {configurationEnabled === true && config.fast && (measurementOnly
          ? <span style={{ width: 11, height: 11 }} className="shrink-0" />
          : <SpeedIcon mode={config.fast} size={11} className="shrink-0" />)}
      </>
    ) : null;
  };
  const routeDetails = (
    <span data-model-row-meta className="ml-auto flex shrink-0 items-center gap-2">
      {quickConfigurable ? (
        <RowQuickConfigButton
          open={quickConfigOpen}
          tabIndex={tabIndex}
          title={tripleTitle}
          aria-label={`${t('newChat.modelSelector.options')} · ${tripleTitle}`}
          data-unified-triple
          disabled={interactionDisabled}
          effortScrub={effortScrubCapable && quickEffortScrub && config ? {
            efforts: config.efforts,
            effort: config.effort,
            recommended: config.capability?.defaultEffort ?? null,
            onEffortChange: quickEffortScrub.onEffortChange,
            onScrubStart: (element, initialPos) => quickEffortScrub.onScrubStart(anchor, element, initialPos),
            onScrubMove: quickEffortScrub.onScrubMove,
            onScrubEnd: (outcome) => quickEffortScrub.onScrubEnd(anchor, outcome),
          } : null}
          onClick={(event) => {
            event.stopPropagation();
            onQuickConfig?.(anchor, event.currentTarget);
          }}
        >
          {({ displayEffort }) => renderTripleContent(displayEffort)}
        </RowQuickConfigButton>
      ) : (
        <span
          title={tripleTitle}
          data-unified-triple
          className="flex max-w-[118px] shrink-0 items-center gap-1 truncate text-12 font-normal text-[var(--text-tertiary)]"
        >
          {renderTripleContent(null)}
        </span>
      )}
      {paymentRequiredUnlock}
      {paymentRequiredBadge}
    </span>
  );

  if (upstreamApplication) {
    return (
      <div
        {...rowRootProps}
        data-upstream-application-row
        className={cn(COMPOSER_MENU_ROW, '[&+[data-unified-anchor]]:mt-1 group/row flex min-w-0 flex-col gap-1 px-3 py-2 text-[var(--text-disabled-tertiary)]',
          interactionDisabled ? 'cursor-not-allowed' : 'cursor-pointer')}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
            {!measurementOnly && <ModelIconMark icon={entry.icon} providerId={entry.providerId} name={provider?.name}
              routing={provider?.routing} logoKind={provider?.logoKind === 'openai-spectrum' ? 'openai' : provider?.logoKind}
              colorClass="text-[var(--text-disabled-tertiary)]" withMargin={false} />}
          </span>
          <span title={displayName} className="min-w-0 flex-1 truncate font-medium leading-5 text-[var(--text-secondary)]">{displayName}</span>
          <Lock size={12} className="shrink-0" aria-hidden />
          {lockedFavorite && starButton}
        </div>
        {!upstreamApplication.grouped && <UpstreamApplicationGuide access={upstreamApplication.access}
          className="pl-[26px]" disabled={interactionDisabled || measurementOnly} />}
      </div>
    );
  }

  return (
    <div
      {...rowRootProps}
      className={cn(
        COMPOSER_MENU_ROW,
        '[&+[data-unified-anchor]]:mt-1 group/row flex w-full cursor-pointer flex-col px-3 py-2',
        'min-w-0',
        selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
        (interactionDisabled || paymentRequired) && 'cursor-not-allowed opacity-50',
        selectionUnavailable && 'cursor-not-allowed',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
          {!measurementOnly && (
            isSourceRoute ? (
              <SourceRouteModelMark modelId={entry.modelId} className="text-[var(--text-secondary)]" />
            ) : (
              <ModelIconMark
                {...(entry.icon !== undefined ? { icon: entry.icon } : {})}
                providerId={entry.providerId}
                {...(provider?.name !== undefined ? { name: provider.name } : {})}
                {...(provider?.routing !== undefined ? { routing: provider.routing } : {})}
                {...(provider?.logoKind !== undefined ? { logoKind: provider.logoKind } : {})}
                customIcon={provider?.customIcon}
                colorClass="text-[var(--text-secondary)]"
                withMargin={false}
              />
            )
          )}
        </span>
        <span
          title={displayName}
          className="min-w-0 truncate font-medium leading-5"
        >
          {displayName}
        </span>
        {groupQuota && !paymentRequired && !entry.upstreamAccess && !selectionUnavailable
          && (!interactionDisabled || measurementOnly) && <ByokGroupQuota
            {...groupQuota}
            providers={providers}
            rowSource={{ providerId: entry.providerId, modelId: wireModelId }}
            measurementOnly={measurementOnly}
          />}
        {!narrowLayout && price}
        {narrowLayout ? (
          <>
            {onStar && starPinned && starButton}
            {((onStar && !starPinned) || showCustomize) && (
              <span data-row-hover-actions className="hidden shrink-0 items-center gap-1 group-hover/row:flex group-focus-within/row:flex">
                {onStar && !starPinned && starButton}
                {showCustomize && customizeButton}
              </span>
            )}
            {routeDetails}
          </>
        ) : (
          <>
            {onStar && (measurementOnly ? <span className="h-5 w-5 shrink-0" /> : starButton)}
            {showCustomize && (measurementOnly ? <span className="h-5 w-5 shrink-0" /> : customizeButton)}
            {routeDetails}
          </>
        )}
      </div>
      {showModelId && !measurementOnly && (
        <div className="w-0 min-w-full break-words pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {wireModelId}
        </div>
      )}
      {narrowLayout && (sourceDetails || hasPrice) ? (
        <div data-model-row-second-line className="flex w-0 min-w-full items-center gap-1.5 pl-[26px] pt-px">
          {sourceDetails}
          {sourceDetails && hasPrice && (
            <span aria-hidden className="shrink-0 text-12 leading-[1.4] text-[var(--text-tertiary)]">·</span>
          )}
          {hasPrice && <span className="flex shrink-0 items-center">{price}</span>}
        </div>
      ) : sourceDetails}
      {(sourceNotice || modelNotice) && !measurementOnly && (
        <div className="w-0 min-w-full text-balance break-words pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]">
          {sourceNotice}{sourceNotice && modelNotice && ' · '}{modelNotice}
        </div>
      )}
    </div>
  );
}
