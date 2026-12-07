import { localizedModelDescription } from '@/lib/modelDescriptions';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { Lock, SlidersHorizontal, Star } from 'lucide-react';
import { SpeedIcon } from './SpeedIcon';
import { useTranslation } from 'react-i18next';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';

import type { ProviderView, UnifiedModelEntry } from '@cindy/model-providers';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { COMPOSER_MENU_ROW, menuRowAttrs } from '@/components/ui/menu-row';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { isCustomRoutedProvider, modelSupplierLabel } from '@cindy/model-providers';
import type { Effort } from '@/lib/userPreferences.types';

import { PriceFreeBadge, PriceTierMarks, type UnifiedRowPriceDisplay } from './priceTierMarks';

import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { ModelSourceDetails } from './ModelSourceDetails';
import { RowQuickConfigButton } from './EffortQuickMenu';

import { agentOptionOf } from './agentOptions';
// 图标规则(模型条目 icon 优先、缺省回落来源供应商标)只有一份实现,复用它而不是抄一份。
import { ModelIconMark } from './ModelSelector';
import { anchorKey, type UnifiedAnchor, type UnifiedRowConfig } from './unifiedModelSelection';

/**
 * 行内价格展示(设计稿 v4 定稿的 F 样式)的类型与档串组件已抽到 `./priceTierMarks`,
 * 与设置页 → 模型列表共用一份实现。这里 re-export 供既有 import 路径继续可用。
 */
export type { UnifiedRowPriceDisplay } from './priceTierMarks';

/** 整格点亮(classic,Chris 2026-08-14 第二版):亮几格 = round(实付比例 × 格数),至少 1 格。 */
const litWholeMarks = (paidPct: number, tier: 1 | 2 | 3): number =>
  Math.min(tier, Math.max(1, Math.round((paidPct / 100) * tier)));

// Catalog provider snapshots are immutable. Resolve duplicate display labels once
// per snapshot rather than scanning the entire gateway catalog for every row.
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
/** 单行(双行布局):L1 图标 · 名称 · ☆ · 三元组 · 勾;L2 一句描述。 */
export function UnifiedModelRow({
  entry,
  anchor,
  config,
  selected,
  active,
  isFavoriteRow,
  justFavorited,
  interactionDisabled,
  effortLabelOf,
  compactEffortLabelOf,
  providers,
  onReveal,
  onSelect,
  onQuickConfig,
  quickConfigOpen = false,
  onStar,
  onRevealForKeyboard,
  priceDisplay,
  configurationEnabled = true,
  customizable = true,
  paymentRequired = false,
  paymentRequiredLabel,
  paymentRequiredUnlockLabel,
  onPaymentRequired,
  sourceLabel,
  sourceNotice,
  measurementOnly = false,
  narrow = false,
  tabIndex = 0,
  position,
}: {
  /** Hidden intrinsic-width probe: share row typography, omit interaction and fixed-size artwork. */
  measurementOnly?: boolean;
  /**
   * 窄面板(宽不足 400px)的行排法(model-selector-unified §1.2 行规则):价格挪到第二行来源后面,
   * 档位用缩写,未收藏的 ☆ 与「自定义」只在悬停 / 聚焦时盖在三元组上出现、不占宽度。
   * 模型名最后才让位。定宽测量(measurementOnly)始终按宽排法量,窄排法不反过来缩面板。
   */
  narrow?: boolean;
  tabIndex?: number | undefined;
  position?: { index: number; total: number } | undefined;
  /**
   * Supplied only in the combined All / Favorites views; omitted = the local description.
   * The panel omits it only for this catalog's own Cindy AI (see UnifiedModelPanel aggregateSourceLabel).
   */
  sourceLabel?: string;
  sourceNotice?: string | undefined;
  entry: UnifiedModelEntry;
  anchor: UnifiedAnchor;
  config: UnifiedRowConfig;
  selected: boolean;
  active: boolean;
  isFavoriteRow: boolean;
  justFavorited: boolean;
  interactionDisabled: boolean;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  /** 窄排法的档位缩写;不传时用 effortLabelOf。 */
  compactEffortLabelOf?: (agent: AgentKind, effort: Effort) => string;
  providers: readonly ProviderView[];
  onReveal: (anchor: UnifiedAnchor, element: HTMLElement, toggle?: boolean) => void;
  /** 单击 / Enter / 空格:选中这一行并收起面板。 */
  onSelect: () => void;
  /**
   * 行尾的「引擎 · 强度 · 速度」标可点:就地打开强度拉杆 + 速度档的小浮层(不选中这一行、
   * 面板不收)。不传 = 行尾只是说明文字。这一行没有可调的强度或速度时同样只是文字。
   */
  onQuickConfig?: (anchor: UnifiedAnchor, element: HTMLElement) => void;
  /** 这一行的小浮层正开着:行尾标保持按下态。 */
  quickConfigOpen?: boolean;
  /** Omit for model-only selectors that do not expose personal favorite configs. */
  onStar?: () => void;
  /** Keyboard opening also moves focus into the configuration. */
  onRevealForKeyboard: (anchor: UnifiedAnchor, element: HTMLElement) => void;
  /** 行内价格展示;不传 = 无报价。字段语义见 `UnifiedRowPriceDisplay`。 */
  priceDisplay?: UnifiedRowPriceDisplay;
  configurationEnabled?: boolean | 'harness';
  /**
   * false = 这一行不出配置浮层(不画自定义按钮、不响应右键 / ←),行内仍按 configurationEnabled
   * 显示深度与 Fast。用于收藏区里另一台电脑的收藏:它的配置要在那台电脑的目录里调。
   */
  customizable?: boolean;
  /** 付费锁定行保留在原位置，可聚焦但不能选中、收藏或打开配置。 */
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
  const wireModelId = config.wireModelId ?? entry.modelId;
  const showModelId = isCustomRoutedProvider(provider) && wireModelId !== displayName;
  // Read the effective engine's exact wire entry, never the recommended sibling's source.
  const source = entry.capabilities[config.agent]?.discoveredSource;
  const supplier = modelSupplierLabel(source);
  const duplicateSupplier = hasDuplicateSupplier(provider, supplier);
  const supplierLabel = duplicateSupplier ? `${supplier} (${source!.providerId})` : supplier;
  const connectionLabel = provider ? providerDisplayName(provider, t) : entry.providerId;
  const descriptionLabel = supplierLabel ?? connectionLabel;
  // Remote rows append device/group/unavailability information to this exact
  // connection label. Replace only that prefix; keep the rest of the source.
  const sourceDisplayLabel = supplierLabel && sourceLabel
    ? sourceLabel === connectionLabel ? supplierLabel
      : sourceLabel.startsWith(`${connectionLabel} · `)
        ? supplierLabel + sourceLabel.slice(connectionLabel.length) : sourceLabel
    : sourceLabel;
  const priceSymbol = priceDisplay?.symbol ?? '$';
  const engineOption = agentOptionOf(config.engine);
  const openConfig = (element: HTMLElement, toggle = false) => {
    if (!paymentRequired && customizable) onReveal(anchor, element, toggle);
  };
  const tripleTitle = `${engineOption.label}${
    configurationEnabled === true && config.effort ? ` · ${effortLabelOf(config.agent, config.effort)}` : ''
  }${configurationEnabled === true && config.fast ? ` · ${t(config.fast === 'ultrafast' ? 'newChat.modelSelector.speed.ultrafast' : 'newChat.modelSelector.speed.fast')}` : ''}`;
  // 行尾标可点 = 这一行出配置、且真有可调的强度(≥2 档)或速度。pi 的「思考」是开关,留在配置浮层里。
  const quickConfigurable = !measurementOnly && !!onQuickConfig && customizable && !paymentRequired &&
    configurationEnabled === true && (
      config.fastCapable ||
      (config.efforts.length > 1 && !!config.effort &&
        !(config.agent === 'pi' && config.capability?.thinkingToggle === true))
    );
  const paymentRequiredActionLabel = paymentRequired
    ? [displayName, showModelId ? wireModelId : null, paymentRequiredUnlockLabel ?? paymentRequiredLabel]
        .filter(Boolean)
        .join(' · ')
    : undefined;

  // 行根节点统一处理选中、浮层与键盘，内嵌按钮阻止事件冒泡。
  const rowRootProps = measurementOnly ? {} : {
    role: 'option' as const,
    'aria-selected': selected,
    // 付费行不能被选为模型，但它本身是“查看付费说明”的可执行入口；只有真正
    // 阻断全部交互的状态才声明 disabled，避免读屏软件抑制 Enter / Space 激活。
    'aria-disabled': interactionDisabled ? true : undefined,
    'aria-label': paymentRequiredActionLabel,
    // ← 开配置浮层是这一行唯一的键盘入口,不声明就只有摸索得到(读屏用户尤甚)。
    'aria-keyshortcuts': paymentRequired || !customizable ? undefined : 'ArrowLeft',
    tabIndex: interactionDisabled ? -1 : tabIndex,
    'aria-posinset': position?.index,
    'aria-setsize': position?.total,
    'data-model-selected': selected ? ('true' as const) : undefined,
    // Shared menu row: the panel's glide highlight; the chosen row keeps its static fill (below).
    ...menuRowAttrs(),
    'data-state': active || quickConfigOpen ? 'open' : selected ? 'checked' : undefined,
    'data-unified-anchor': anchorKey(anchor),
    onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => {
      // 不出配置浮层的行(远程收藏 / 最近行 / 设置类入口)不抢原生右键菜单。
      if (interactionDisabled || paymentRequired || !customizable) return;
      event.preventDefault();
      openConfig(event.currentTarget);
    },
    onClick: () => {
      if (interactionDisabled) return;
      if (paymentRequired) onPaymentRequired?.();
      else onSelect();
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
      onSelect();
    },
  };

  const starPinned = isFavoriteRow || justFavorited;
  const starButton = !measurementOnly && onStar ? (
    <button
      type="button"
      tabIndex={tabIndex}
      disabled={interactionDisabled || paymentRequired}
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

  const sourceDetails = sourceLabel ? (
    // Reuse the source/account details without mounting another quota subscriber.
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
        modelId={config.wireModelId ?? entry.modelId}
        agent={config.agent}
      />
    )
  ) : description ? (
    // 单行截断 + title 全文;宽度上限收紧到约等于最长模型名的量级(~30ch)——
    // 描述是辅助信息,不该比模型名更长地占据视线(2026-08-13 实测反馈)。
    // 颜色按旧选择器恢复用 --text-secondary(同日裁决:tertiary 太淡看不清;
    // 与名字的区分靠名字的 14px/medium,不靠把描述压淡)。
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
  const tripleContent = (
    <>
      {measurementOnly
        ? <span className="h-3 w-3 shrink-0" />
        : <engineOption.Mark size={12} className="shrink-0" />}
      {configurationEnabled === true && config.effort && (
        <span className="truncate">
          {(narrowLayout ? compactEffortLabelOf ?? effortLabelOf : effortLabelOf)(config.agent, config.effort)}
        </span>
      )}
      {configurationEnabled === true && config.fast && (measurementOnly
        ? <span style={{ width: 11, height: 11 }} className="shrink-0" />
        : <SpeedIcon mode={config.fast} size={11} className="shrink-0" />)}
    </>
  );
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
          onClick={(event) => {
            event.stopPropagation();
            onQuickConfig?.(anchor, event.currentTarget);
          }}
        >
          {tripleContent}
        </RowQuickConfigButton>
      ) : (
        <span
          title={tripleTitle}
          data-unified-triple
          // 颜色恒定,不随「已自定义」提亮(Chris 2026-08-16 裁决,所有行一致)。
          className="flex max-w-[118px] shrink-0 items-center gap-1 truncate text-12 font-normal text-[var(--text-tertiary)]"
        >
          {tripleContent}
        </span>
      )}
      {paymentRequiredUnlock}
      {paymentRequiredBadge}
    </span>
  );

  return (
    <div
      {...rowRootProps}
      className={cn(
        // DESIGN §4 Composer dropdown rows: shared row text and motion; the list's glide
        // highlight marks the pointer / keyboard-focused row and the row whose config is open.
        // The model panel is the one exception on the chosen row: whole-row fill, no check.
        COMPOSER_MENU_ROW,
        '[&+[data-unified-anchor]]:mt-1 group/row flex w-full cursor-pointer flex-col px-3 py-2',
        'min-w-0',
        // The glide layer covers the hovered row, so the static fill steps aside there.
        selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
        (interactionDisabled || paymentRequired) && 'cursor-not-allowed opacity-50',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {/* 设计稿 .mark:18×18 定位盒(图标本体 13-17px 居中)。没有这个盒,名字起点
            随图标实际宽度浮动,第二行描述的 26px 缩进(18+8)就对不上第一行的名字。 */}
        <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
          {!measurementOnly && (
            isSourceRouteProviderId(entry.providerId) ? (
              <RouteSourceMark markSize={14} className="text-[var(--text-secondary)]">
                <ModelIconMark
                  {...(entry.icon !== undefined ? { icon: entry.icon } : {})}
                  providerId={entry.providerId}
                  {...(provider?.name !== undefined ? { name: provider.name } : {})}
                  {...(provider?.routing !== undefined ? { routing: provider.routing } : {})}
                  {...(provider?.logoKind !== undefined ? { logoKind: provider.logoKind } : {})}
                  customIcon={provider?.customIcon}
                  colorClass="text-current"
                  withMargin={false}
                />
              </RouteSourceMark>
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
        {!narrowLayout && price}
        {narrowLayout ? (
          <>
            {onStar && starPinned && starButton}
            {/* 窄排法:未收藏的 ☆ 与「自定义」平时不占宽度，悬停或聚焦这一行时才出现;
                行尾档位标是可点的快捷菜单(#13993)，不被遮住。 */}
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
        {/* 行尾不放 ✅(Chris 2026-08-13 裁决:选中已有整行底色,再加勾是重复信号,
            还平白吃掉一列宽度);选中态语义由 aria-selected 承载。模型面板是输入框菜单
            「选中 = 勾 + 500」约定的唯一例外,2026-10-04 用户再次确认保留整行底色、不加勾。 */}
      </div>
      {showModelId && !measurementOnly && (
        <div className="w-0 min-w-full break-words pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {wireModelId}
        </div>
      )}
      {narrowLayout && (sourceDetails || hasPrice) ? (
        // 窄排法第二行:来源 / 描述 · 价格。外层 w-0 min-w-full 不撑宽 w-max 面板;价格定宽不缩,来源先截断。
        <div data-model-row-second-line className="flex w-0 min-w-full items-center gap-1.5 pl-[26px] pt-px">
          {sourceDetails}
          {sourceDetails && hasPrice && (
            <span aria-hidden className="shrink-0 text-12 leading-[1.4] text-[var(--text-tertiary)]">·</span>
          )}
          {hasPrice && <span className="flex shrink-0 items-center">{price}</span>}
        </div>
      ) : sourceDetails}
      {sourceNotice && !measurementOnly && (
        <div className="w-0 min-w-full text-balance break-words pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]">
          {sourceNotice}
        </div>
      )}
    </div>
  );
}
