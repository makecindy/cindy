import { useEffect, useState, type ReactNode } from 'react';
import { useSelectedSourceIconScheme } from '@/hooks/useSelectedSourceIconScheme';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { useProviderShareWeeklyQuota } from '@/features/provider-share/useProviderShareWeeklyQuota';
import { History, LayoutGrid, Share2, Sparkles, Star } from 'lucide-react';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { useTranslation } from 'react-i18next';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import {
  clampPluginQuotaPercent,
  pickPluginEngineQuotaPools,
  pickPluginEngineWeeklyQuota,
  type PluginEngineQuotaPool,
} from '@cindy/maker-shared/plugin-engine-quota';
import { subscriptionQuotaOverview } from '@cindy/maker-shared/subscription-selection';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { readPluginEngineUsage } from '@/hooks/pluginEngineUsage';
import { ModelPickerAccountBoundary, ModelPickerAccountProvider, useAccountPoolPreview, useModelPickerAccount, usePluginAccountPreview } from './ModelPickerAccount';
import { ModelPoolQuotaDetails, useModelPoolQuota, type ModelPoolQuota } from './ModelPoolQuota';
import { MixedBalanceDetails, mixedBalanceDescription, useMixedBalanceLookup } from './MixedBalance';
import { QUOTA_PIE_SIZE, QuotaLeftPie } from '@/components/status/MixedBalanceCard';
import { poolRecoveryTargetPercent, summarizePoolExpiring } from '@cindy/maker-shared/quota-pool-math';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { useModelSourceNow } from './ModelSourceDetails';
import { formatPluginUsageCardWindowTitle, pluginEngineUsageBalances } from '../status/pluginEngineUsageAccount';

import type { ProviderView } from '@cindy/model-providers';

import { cn } from '@/lib/utils';
import { providerAccountLabel } from '@/lib/providerDisplayName';
import { stopWheelPropagation } from '@/lib/stopWheelPropagation';
import { Tip } from '@/components/ui/tooltip';

import {
  useProviderWeeklyQuota,
  useProviderUsageSnapshots,
  useWeeklyQuotaFromSnapshots,
  zhipuPickerQuota,
  type ProviderGroupUsageOf,
  type ProviderUsageScope,
} from './useProviderWeeklyQuota';
import { formatQuotaResetCountdown, formatQuotaResetDuration } from '../status/usageCardModel';
import { formatCompactTimeUntilReset } from '@/lib/compactQuotaCountdown';
import { agentOptionOf } from './agentOptions';
import { ProviderRailMark } from './UnifiedFlyoutHost';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import {
  engineOfAgentKind,
  railItemDeviceId,
  railItemKey,
  type DeviceModelGroupsRailTab,
  type PluginEngineRailTab,
  type UnifiedRailFilter,
  type UnifiedRailItem,
} from './unifiedModelSelection';
import { QUOTA_FILL_COLOR_CLASSES, quotaSeverity } from '../status/QuotaBar';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { OWN_ROUTES_PROVIDER_ID } from '../../../shared/auxiliaryModelSettings';

/**
 * UnifiedModelRail —— 统一面板左侧的视图筛选栏(model-selector-unified §1.2 / §1.6)。
 *
 * 格位由数据派生(见 `buildUnifiedRail`),这里只负责画:
 *   最近 → ★收藏 → 同引擎(仅会话内,图标 = 当前会话引擎的品牌 mark)→ ──分隔── → 全部 → 各来源
 *   → (新任务草稿)──分隔── → 其他电脑上的供应商(带信号波纹的 Logo,每台电脑一段)。
 * rail 常驻(2026-08-13 裁决),分隔线与设计稿 .rail-sep 同构:「个人钉的」与
 * 「目录本身的视图」两段之间画一条 22px 细线。
 */
export function UnifiedModelRail({
  items,
  active,
  onSelect,
  providers,
  providerLabel,
  interactionDisabled = false,
  providerUsage = null,
  providerGroupUsage,
  remoteSources,
  pluginEngineTabs,
  modelGroupDeviceTabs,
  routeUsageMember,
}: {
  /** 合并整个供应商的路由那一格显示谁的额度；缺省时那一格不显示额度。 */
  routeUsageMember?: (providerId: string) => { provider: ProviderView; agentDeviceId: string | null } | null;
  /** 插件引擎格的名字与图标，按 providerId (与所在电脑)对应 `plugin-engine` 格。 */
  pluginEngineTabs?: readonly PluginEngineRailTab[];
  /** 另一台电脑的「模型组」格的名字(悬停与读屏)。 */
  modelGroupDeviceTabs?: readonly DeviceModelGroupsRailTab[];
  items: readonly UnifiedRailItem[];
  active: UnifiedRailFilter;
  onSelect: (item: UnifiedRailItem) => void;
  providers: readonly ProviderView[];
  providerLabel: (providerId: string) => string;
  interactionDisabled?: boolean;
  /** Whose account usage the directory may show; null hides it. */
  providerUsage?: ProviderUsageScope | null;
  /** 供应商组那一格的用量读谁(provider-groups.md §10);缺省 = 都按格所在目录读。 */
  providerGroupUsage?: ProviderGroupUsageOf;
  /**
   * 可选远程 Agent 的供应商格。localProviders 属于任务所在电脑，远控时未必是控制端本机；
   * 图标 / 名字 / 用量都跟随该电脑，不随面板正在浏览的目录切换。
   */
  remoteSources?: {
    localProviders: readonly ProviderView[];
    /** localProviders 所在电脑；null / 缺省 = 控制端本机。 */
    localUsageDeviceId?: string | null;
    localProviderLabel: (providerId: string) => string;
    providersOf: (deviceId: string) => readonly ProviderView[];
    labelOf: (deviceId: string, providerId: string) => string;
  };
}) {
  const { t } = useTranslation();
  // 一条路由、或一个有几个账号的本机供应商：这一格写成员的平均余额(MixedBalance.tsx)，不再只写其中一个账号的。
  const mixedOf = useMixedBalanceLookup();
  // rail 常驻,不做「项数少就整条隐藏」——设计稿的分类栏在单来源时也在(★/全部/来源),
  // 隐藏会让收藏与快速切换不可发现(Chris 2026-08-13 实测反馈)。
  const activeKey = railItemKey(active);
  return (
    // 设计稿 .rail:宽 48(含 6px 侧距 + 1px 右分隔线)、纵向 8px、格间 2px。
    // 与侧栏窄图标栏一致：滚动条不占宽度，避免挤压按钮并触发横向溢出。
    // onWheel:模态对话框里 react-remove-scroll 会拦下浮层的滚轮,rail 又藏着
    // 滚动条,不放行的话供应商一多就完全滚不到(stopWheelPropagation 注释有全景)。
    <div
      className="flex min-h-0 w-12 shrink-0 flex-col items-center gap-0.5 overflow-x-hidden overflow-y-auto scrollbar-hide border-r border-[var(--model-dropdown-border)] px-1.5 py-2"
      onWheel={stopWheelPropagation}
    >
      {items.map((item, index) => {
        const key = railItemKey(item);
        const isActive = activeKey === key;
        // 设计稿 .rail-sep:「★/同引擎」与「全部/来源」两段之间的 22px 细线;
        // 远程供应商每台电脑一段,段首同样一条细线。
        const previous = index > 0 ? items[index - 1] : undefined;
        // 另一台电脑上的插件引擎格与那台的供应商格同属一段。
        const itemDeviceId = railItemDeviceId(item);
        // 路由一组(「智能路由」那一格 + 合并了整个供应商的路由)与后面的普通供应商之间也画一条：
        // 混在一排品牌图标里分不出哪些是路由(2026-11-25 用户反馈)。
        const routeItem = (candidate: UnifiedRailItem | undefined) => !!candidate && (
          (candidate.kind === 'model-groups' && !candidate.deviceId)
          || (candidate.kind === 'provider' && isSourceRouteProviderId(candidate.providerId)));
        const separatorBefore =
          (item.kind === 'all' && previous !== undefined) ||
          (itemDeviceId !== null && (!previous || railItemDeviceId(previous) !== itemDeviceId)) ||
          (itemDeviceId === null && routeItem(previous) && !routeItem(item));
        const engineTab = item.kind === 'plugin-engine'
          ? pluginEngineTabs?.find((tab) => tab.providerId === item.providerId && (tab.deviceId ?? null) === (item.deviceId ?? null))
          : undefined;
        const engineOption =
          item.kind === 'engine' ? agentOptionOf(engineOfAgentKind(item.agent)) : null;
        const railProviders =
          item.kind === 'remote-provider'
            ? (remoteSources?.providersOf(item.deviceId) ?? [])
            : (remoteSources?.localProviders ?? providers);
        const provider =
          item.kind === 'provider' || item.kind === 'remote-provider'
            ? railProviders.find((entry) => entry.id === item.providerId)
            : undefined;
        // 普通格读任务所在电脑，远程格读指定电脑；两者都不借用当前浏览目录的归属。
        const usageDeviceId =
          item.kind === 'remote-provider'
            ? item.deviceId
            : item.kind === 'plugin-engine' && item.deviceId
              ? item.deviceId
              : remoteSources
                ? (remoteSources.localUsageDeviceId ?? null)
                : (providerUsage?.deviceId ?? null);
        const pluginEngineQuotaTarget =
          item.kind === 'plugin-engine' &&
          !isSourceRouteProviderId(item.providerId) &&
          providerUsage !== null &&
          engineTab?.reportsUsage &&
          engineTab.key &&
          !isProviderShareAgentDeviceId(usageDeviceId)
            ? { key: engineTab.key, deviceId: usageDeviceId, providerId: item.providerId, accountPool: !!engineTab.accountPool }
            : undefined;
        // 供应商组那一格代表组里的几台电脑：任务正经组在某台运行时读那台的账号(与输入框下方的用量
        // 一致)，还没分到电脑时不显示某一台的配额；悬停多写一句说明是哪台。
        const groupUsage =
          provider && (item.kind === 'provider' || item.kind === 'remote-provider')
            ? (providerGroupUsage?.(
                item.kind === 'remote-provider' ? item.deviceId : null,
                item.providerId,
              ) ?? null)
            : null;
        const usageProvider = groupUsage
          ? groupUsage.kind === 'running'
            ? groupUsage.usage?.provider
            : undefined
          : provider;
        const accountIdentity =
          usageProvider?.openAiAccount?.identity?.trim() ||
          usageProvider?.subscriptionAccount?.identity?.trim();
        const groupNote = groupUsage
          ? groupUsage.kind !== 'running'
            ? t('newChat.modelSelector.unified.providerGroupUnassigned')
            : groupUsage.deviceName === null
              ? t('newChat.modelSelector.unified.providerGroupRunningHere')
              : t('newChat.modelSelector.unified.providerGroupRunningOn', {
                  device: groupUsage.deviceName,
                })
          : undefined;
        // 合并整个供应商的路由：额度按排在最前、没停用的那个成员显示，悬停写明是谁的(它自己没有账号)。
        const isSourceRoute = item.kind === 'provider' && isSourceRouteProviderId(item.providerId);
        const routeMember = isSourceRoute
          ? routeUsageMember?.(item.providerId) ?? null : null;
        const routeMemberShare = routeMember && isProviderShareAgentDeviceId(routeMember.agentDeviceId) ? routeMember.agentDeviceId : null;
        // 只认任务所在电脑上的格：别的电脑上的供应商与引擎按那台电脑自己读到的显示。读不到混合余额时走下面原来的写法。
        const mixed = providerUsage !== null && (item.kind === 'provider' || (item.kind === 'plugin-engine' && !item.deviceId))
          ? mixedOf(item.providerId) : null;
        const routeMemberName = routeMember
          ? (routeMember.agentDeviceId ? remoteSources?.labelOf(routeMember.agentDeviceId, routeMember.provider.id) : undefined)
            ?? routeMember.provider.name
          : null;
        const label =
          item.kind === 'recent'
            ? t('newChat.modelSelector.unified.railRecent')
            : item.kind === 'favorites'
              ? t('newChat.modelSelector.unified.railFavorites')
              : item.kind === 'engine'
                ? t('newChat.modelSelector.unified.railSameEngine', {
                    agent: engineOption?.label ?? '',
                  })
                : item.kind === 'all'
                  ? t('newChat.modelSelector.unified.railAll')
                  : item.kind === 'model-groups' && item.deviceId
                    ? t('modelGroups.picker.deviceTitle', {
                        device: modelGroupDeviceTabs?.find((tab) => tab.deviceId === item.deviceId)?.name ?? '',
                      })
                  : item.kind === 'model-groups'
                    ? t('modelGroups.title')
                  : item.kind === 'plugin-engine'
                    ? (engineTab?.name ?? t('newChat.pluginEngines.genericName'))
                  : item.kind === 'remote-provider'
                    ? (remoteSources?.labelOf(item.deviceId, item.providerId) ?? item.providerId)
                    : (remoteSources?.localProviderLabel ?? providerLabel)(item.providerId);
        const railMark = item.kind === 'recent' ? (
                // 最近格用 History(时钟 + 回拨箭头)表达「用过的时间序」,与 ★ 的「钉住」
                // 语义区分;与其它非激活格同灰,hover 提亮,不抢视线。
                <History size={16} />
              ) : item.kind === 'favorites' ? (
                // ☆ 未激活与其它格同灰(hover 提亮)—— 常亮金色会在没进收藏视图时也
                // 抢视线(2026-08-14 实机自查);激活时整格反色 + 实心星跟随 currentColor。
                <Star size={16} fill={isActive ? 'currentColor' : 'none'} />
              ) : item.kind === 'engine' && engineOption ? (
                // 同引擎格用**当前会话引擎自己的品牌 mark**(规格 §1.6),用户一眼知道
                // 这个过滤器是按什么筛的。
                <engineOption.Mark size={14} className="shrink-0" />
              ) : item.kind === 'all' ? (
                <LayoutGrid size={16} />
              ) : item.kind === 'model-groups' && item.deviceId ? (
                // 另一台电脑的模式：与远程供应商格同一个信号波纹。
                <RemoteSourceMark markSize={16}>
                  <Sparkles size={16} />
                </RemoteSourceMark>
              ) : item.kind === 'model-groups' ? (
                <Sparkles size={16} />
              ) : item.kind === 'plugin-engine' && item.deviceId ? (
                // 另一台电脑上的引擎：与远程供应商格同一个信号波纹。
                <RemoteSourceMark markSize={16}>
                  <PluginEngineIcon size={16} iconDataUrl={engineTab?.iconDataUrl} className="" />
                </RemoteSourceMark>
              ) : item.kind === 'plugin-engine' && isSourceRouteProviderId(item.providerId) ? (
                // 合并了插件执行引擎的供应商路由：插件图标 + 路由角标，与内置供应商路由一致。
                <RouteSourceMark markSize={16}>
                  <PluginEngineIcon size={16} iconDataUrl={engineTab?.iconDataUrl} className="" />
                </RouteSourceMark>
              ) : item.kind === 'plugin-engine' ? (
                // 和供应商格一样画来源自己的标：提供引擎的插件图标(没有时画通用拼图，跟随格的前景色)。
                <PluginEngineIcon
                  size={16}
                  iconDataUrl={engineTab?.iconDataUrl}
                  className=""
                />
              ) : item.kind === 'provider' && item.providerId === OWN_ROUTES_PROVIDER_ID ? (
                // 自己排的路由合在一格(辅助模型)：与「智能路由」格同一个图形，不叠合并供应商的角标。
                <Sparkles size={16} />
              ) : item.kind === 'provider' && isSourceRouteProviderId(item.providerId) ? (
                // 合并了整个供应商的路由：品牌图形 + 路由角标，不与普通供应商混淆。
                <RouteSourceMark markSize={16}>
                  <ProviderRailMark providerId={item.providerId} providers={railProviders} />
                </RouteSourceMark>
              ) : item.kind === 'provider' ? (
                <ProviderRailMark providerId={item.providerId} providers={railProviders} />
              ) : item.kind === 'remote-provider' ? (
                !item.providerId && isProviderShareAgentDeviceId(item.deviceId) ? <Share2 size={16} /> : (
                  <RemoteSourceMark>
                    <ProviderRailMark providerId={item.providerId} providers={railProviders} />
                  </RemoteSourceMark>
                )
              ) : null;
        return (
          <div key={key} className="contents">
            {separatorBefore && (
              <div
                aria-hidden
                className="my-[3px] w-[22px] border-t border-[var(--model-dropdown-border)]"
              />
            )}
            {mixed ? (
              <RailButtonView
                label={label}
                selectedUpload={isActive && !!provider?.customIcon}
                isActive={isActive}
                itemKey={key}
                onClick={() => onSelect(item)}
                disabled={interactionDisabled}
                usageDeviceId={usageDeviceId}
                mixed={mixed}
              >
                {railMark}
              </RailButtonView>
            ) : (
            <RailButton
              shareDeviceId={
                routeMember
                  ? routeMemberShare
                  : (item.kind === 'provider' || item.kind === 'remote-provider') &&
                      isProviderShareAgentDeviceId(usageDeviceId)
                    ? usageDeviceId
                    : null
              }
              label={label}
              customProviderName={provider?.customName}
              accountIdentity={isSourceRoute ? undefined : accountIdentity}
              {...(routeMemberName
                ? { groupNote: t('modelGroups.picker.quotaOf', { name: routeMemberName }) }
                : groupNote ? { groupNote } : {})}
              selectedUpload={isActive && !!provider?.customIcon}
              isActive={isActive}
              itemKey={key}
              onClick={() => onSelect(item)}
              disabled={interactionDisabled}
              provider={providerUsage ? (isSourceRoute ? (routeMember && !routeMemberShare ? routeMember.provider : undefined) : usageProvider) : undefined}
              routeQuota={isSourceRoute}
              pluginEngine={pluginEngineQuotaTarget}
              usageDeviceId={
                routeMember
                  ? routeMember.agentDeviceId ?? usageDeviceId
                  : groupUsage?.kind === 'running' && groupUsage.usage
                    ? groupUsage.usage.scope.deviceId
                    : usageDeviceId
              }
            >
              {railMark}
            </RailButton>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface RailButtonProps {
  label: string;
  customProviderName?: boolean;
  accountIdentity?: string;
  /** 供应商组那一格:用量读的是哪台(或还没分到电脑),账号名跟在这一句后面。 */
  groupNote?: string;
  selectedUpload: boolean;
  isActive: boolean;
  itemKey: string;
  onClick: () => void;
  disabled: boolean;
  provider?: ProviderView;
  routeQuota?: boolean;
  pluginEngine?: { key: string; deviceId: string | null; providerId: string; accountPool: boolean };
  usageDeviceId: string | null;
  shareDeviceId?: string | null;
  children: ReactNode;
}

function RailButton(props: RailButtonProps) {
  // Quota follows the directory's owner: remote directories read that device's mirrors
  // and must never borrow this desktop's account quota.
  if (props.shareDeviceId) {
    return <SharedProviderQuotaButton {...props} shareDeviceId={props.shareDeviceId} />;
  }
  if (props.pluginEngine) {
    return <PluginEngineQuotaButton {...props} pluginEngine={props.pluginEngine} />;
  }
  // Groups already resolve an executing member. Keep that member's runtime
  // mirror, rather than previewing a new allocation on the same computer.
  if (props.provider && props.groupNote)
    return <ProviderQuotaButton {...props} provider={props.provider} />;
  return props.provider ? (
    <ModelPickerAccountBoundary
      providerId={props.provider.auth?.method === 'oauth' ? props.provider.id : ''}
      subscriptionPool={!!props.provider.subscriptionPool || !!props.provider.subscriptionAccountPool}
      deviceId={props.usageDeviceId}
    >
      <ProviderQuotaButton {...props} provider={props.provider} />
    </ModelPickerAccountBoundary>
  ) : (
    <RailButtonView {...props} />
  );
}

function PluginEngineQuotaButton(props: RailButtonProps & { pluginEngine: NonNullable<RailButtonProps['pluginEngine']> }) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const deviceId = props.pluginEngine.deviceId === selfDeviceId ? null : props.pluginEngine.deviceId;
  const shared = usePluginAccountPreview(props.pluginEngine.providerId, deviceId);
  if (!props.pluginEngine.accountPool || shared !== undefined) return <PluginEngineQuotaButtonContent {...props} sharedAccount={shared} />;
  return <ModelPickerAccountProvider enabled deviceId={deviceId} providerIds={[props.pluginEngine.providerId]}>
    <PluginEngineQuotaButtonContent {...props} />
  </ModelPickerAccountProvider>;
}

function PluginEngineQuotaButtonContent(props: RailButtonProps & { pluginEngine: NonNullable<RailButtonProps['pluginEngine']>; sharedAccount?: ReturnType<typeof usePluginAccountPreview> }) {
  const { t, i18n } = useTranslation();
  const selfDeviceId = useOptionalAuthDeviceId();
  // This computer's own id reads locally, not through a device link to itself.
  const usageDeviceId = props.pluginEngine.deviceId && props.pluginEngine.deviceId === selfDeviceId
    ? null
    : props.pluginEngine.deviceId;
  const targetKey = `${usageDeviceId ?? ''}:${props.pluginEngine.key}`;
  const localAccount = useAccountPoolPreview(props.pluginEngine.providerId, usageDeviceId);
  const account = props.sharedAccount === undefined ? localAccount : props.sharedAccount;
  const [reading, setReading] = useState<{ targetKey: string; usage: GhostHarnessUsage } | null>(null);
  const contextNow = useModelSourceNow();
  const now = contextNow || Date.now();
  useEffect(() => {
    if (props.pluginEngine.accountPool && account) return;
    const owner = getDataOwnerGeneration();
    let active = true;
    void readPluginEngineUsage(owner, usageDeviceId, props.pluginEngine.key).result.then((usage) => {
      if (!active || !isDataOwnerGenerationCurrent(owner)) return;
      setReading(usage ? { targetKey, usage } : null);
    });
    return () => { active = false; };
  }, [usageDeviceId, props.pluginEngine.key, props.pluginEngine.accountPool, account, targetKey]);
  const members = account?.members;
  const usage = props.pluginEngine.accountPool && account
    ? (members ? (members.length === 1 ? members[0].usage?.plugin ?? null : null) : account.usage?.plugin ?? null)
    : reading?.targetKey === targetKey ? reading.usage : null;
  // Engines with separate model pools (Antigravity: Gemini vs Claude & GPT) keep one rail bar for
  // the tightest still-available pool (falling back to all pools only if every pool is exhausted),
  // so an unactionable exhausted pool never hides another pool's low weekly quota or lights a red dot.
  const pools = pickPluginEngineQuotaPools(usage, now);
  const availablePools = pools ? pools.filter((pool) => !pool.overview.limited) : null;
  const barPool = pools
    ? (availablePools && availablePools.length > 0 ? availablePools : pools).reduce((lowest, pool) =>
        pool.remaining < lowest.remaining ? pool : lowest,
      )
    : null;
  const shortLowPool = availablePools
    ?.filter((pool) => pool.overview.shortLow && pool.overview.shortWindow)
    .reduce<PluginEngineQuotaPool | null>(
      (lowest, pool) => (!lowest || pool.remaining < lowest.remaining ? pool : lowest),
      null,
    ) ?? null;
  const overview = barPool ? barPool.overview : pickPluginEngineWeeklyQuota(usage, now);
  const balances = usage ? pluginEngineUsageBalances(usage, i18n.language, t) : [];
  const primaryResetsAtSec =
    overview.primary && typeof overview.primary.resetsAt === 'number' && overview.primary.resetsAt > 0
      ? overview.primary.resetsAt / 1000
      : null;
  const weeklyRemaining = overview.primary ? Math.round(overview.primary.remainingPercent) : null;
  const shortRemaining = overview.shortWindow ? Math.round(overview.shortWindow.remainingPercent) : null;
  const pluginShortThrottled =
    weeklyRemaining !== null && shortRemaining !== null && shortRemaining < weeklyRemaining;
  const quota = overview.primary
    ? pluginShortThrottled
      ? {
          usedPercent: 100 - overview.shortWindow!.remainingPercent,
          resetsAt:
            typeof overview.shortWindow?.resetsAt === 'number' && overview.shortWindow.resetsAt > 0
              ? overview.shortWindow.resetsAt / 1000
              : primaryResetsAtSec,
          cycleRemaining: weeklyRemaining,
          shortThrottled: true,
        }
      : { usedPercent: 100 - overview.primary.remainingPercent, resetsAt: primaryResetsAtSec }
    : null;
  const subOverview = weeklyRemaining !== null
    ? subscriptionQuotaOverview([{ remaining: weeklyRemaining, resetsAt: primaryResetsAtSec }], now)
    : null;
  const allPoolsLimited = pools ? availablePools?.length === 0 : overview.limited;
  const earliestPoolRecoveryMs = pools && allPoolsLimited
    ? pools.reduce<number | null>((earliest, pool) => {
        const candidate = pool.overview.recoveryResetsAt;
        if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate <= now) {
          return earliest;
        }
        return earliest === null || candidate < earliest ? candidate : earliest;
      }, null)
    : null;
  const earliestRecoveryPool = pools && allPoolsLimited && earliestPoolRecoveryMs !== null
    ? pools.find((pool) => pool.overview.recoveryResetsAt === earliestPoolRecoveryMs) ?? barPool
    : null;
  const recoveryMs = pools && allPoolsLimited ? earliestPoolRecoveryMs : overview.recoveryResetsAt;
  const recoverySec = recoveryMs !== null ? recoveryMs / 1000 : null;
  const pluginWarning = allPoolsLimited
    ? {
        kind: 'limited' as const,
        label: (earliestRecoveryPool ? `${earliestRecoveryPool.label} · ` : '') + (recoverySec
          ? t('subscriptionAccounts.quotaRecoverIn', { duration: formatQuotaResetDuration(recoverySec, now, t) })
          : t('subscriptionAccounts.quotaExhausted')),
      }
    : shortLowPool && shortLowPool.overview.shortWindow
      ? {
          kind: 'low' as const,
          label: `${shortLowPool.label} · ${t('subscriptionAccounts.quotaFiveHourRemaining', { percent: Math.round(shortLowPool.overview.shortWindow.remainingPercent) })}`,
        }
      : !pools && overview.shortLow && overview.shortWindow
        ? {
            kind: 'low' as const,
            label: t('subscriptionAccounts.quotaFiveHourRemaining', { percent: Math.round(overview.shortWindow.remainingPercent) }),
          }
        : null;
  const tooltipWindows = pools ? pools.flatMap((pool) => pool.overview.liveWindows) : overview.liveWindows;
  const pluginTooltipLines = [
    ...tooltipWindows.map((row) =>
      [
        formatPluginUsageCardWindowTitle(row, t),
        row.remainingPercent <= 0
          ? t('quotaCard.exhausted')
          : t('quotaCard.remainingPercent', { percent: Math.round(clampPluginQuotaPercent(row.remainingPercent)) }),
        row.resetsAt ? formatQuotaResetCountdown(row.resetsAt / 1000, now, t) : null,
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    ...balances,
  ];
  return (
    <RailButtonView
      {...props}
      quota={quota}
      pluginWarning={pluginWarning}
      pluginResetSoon={!!subOverview?.resetSoonCount}
      pluginTooltipLines={pluginTooltipLines.length > 0 ? pluginTooltipLines : undefined}
    />
  );
}

function SharedProviderQuotaButton(props: RailButtonProps & { shareDeviceId: string }) {
  const quota = useProviderShareWeeklyQuota(props.shareDeviceId);
  return <RailButtonView {...props} quota={quota} />;
}

function ProviderQuotaButton(props: RailButtonProps & { provider: ProviderView }) {
  const { t } = useTranslation();
  const pickerAccount = useModelPickerAccount(props.provider.id, props.usageDeviceId);
  const usage = useProviderUsageSnapshots(props.provider, { deviceId: props.usageDeviceId ?? null }, {
    allowBailianPersonal: !props.routeQuota,
  });
  const quota = useWeeklyQuotaFromSnapshots(usage);
  const pool = useModelPoolQuota(props.provider.id, props.usageDeviceId, usage);
  const identity = pool?.isPool
    ? t('providerGroup.member.accountCount', { count: pool.members.length })
    : pool && pickerAccount ? pool.members[0].identity
    : pickerAccount
      ? pickerAccount.identity
      : props.accountIdentity;
  const displayedQuota = pool
    ? pool.average === null
      ? null
      : {
          usedPercent: 100 - pool.average,
          resetsAt: pool.isPool ? null : pool.members[0]?.resetsAt ?? null,
          cycleRemaining: pool.shortThrottled ? pool.cycleRemaining : null,
          shortThrottled: pool.shortThrottled,
        }
    : quota;
  // A reset invalidates the percentage, not the tier in the ready snapshot.
  const zhipuPlanLabel = !pool && usage.source === 'zhipu-coding-plan'
    ? quota?.zhipuPlan?.plan ?? zhipuPickerQuota(usage.zhipuCodingPlan).plan
    : null;
  return <RailButtonView {...props} accountIdentity={identity} quota={displayedQuota} pool={pool} zhipuPlanLabel={zhipuPlanLabel} />;
}

function RailButtonView({
  label,
  customProviderName,
  accountIdentity,
  groupNote,
  isActive,
  itemKey,
  onClick,
  disabled,
  children,
  selectedUpload,
  quota: ownQuota,
  zhipuPlanLabel,
  pool,
  pluginWarning,
  pluginResetSoon = false,
  pluginTooltipLines,
  mixed,
}: RailButtonProps & {
  quota?: ReturnType<typeof useProviderWeeklyQuota>;
  zhipuPlanLabel?: string | null;
  pool?: ModelPoolQuota | null;
  pluginWarning?: { kind: 'limited' | 'low'; label: string } | null;
  pluginResetSoon?: boolean;
  pluginTooltipLines?: string[];
  /** 这一格写成员的平均余额：条、悬停内容和提醒都按它来，不看单个账号。 */
  mixed?: RouteBalance;
}) {
  const { t } = useTranslation();
  const mark = useSelectedSourceIconScheme(selectedUpload);
  const nowMs = pool?.now ?? Date.now();
  const quota = mixed?.left != null ? { usedPercent: 100 - mixed.left, resetsAt: null } : ownQuota;
  const remaining = quota ? Math.round(100 - quota.usedPercent) : null;
  const cycleRemaining =
    mixed?.left != null
      ? poolRecoveryTargetPercent(mixed.pool, nowMs)
      : pool?.weightedPool
        ? poolRecoveryTargetPercent(pool.weightedPool, nowMs)
        : ownQuota?.shortThrottled && ownQuota.cycleRemaining != null
          ? ownQuota.cycleRemaining
          : null;
  const showDualLayer = cycleRemaining !== null && remaining !== null && cycleRemaining > remaining + 1;
  const isShortThrottled =
    mixed?.left != null
      ? mixed.pool?.shortThrottled === true
      : pool?.shortThrottled === true || ownQuota?.shortThrottled === true;
  const quotaLabelKey = mixed?.left == null && ownQuota?.monthly
    ? 'quotaCard.monthlyLabel'
    : ownQuota?.planAllowance && mixed?.left == null ? 'providerAccountUsage.stepFunPlan.allowance' : 'quotaCard.weeklyLabel';
  const quotaLabel = pool?.hasAccountDetails
    ? pool.label
    : remaining === null
      ? null
      : showDualLayer && isShortThrottled
        ? `${t('quotaCard.remainingPercent', { percent: remaining })} · ${t('modelGroups.balance.cycleRemaining', { percent: cycleRemaining })}`
        : `${t(mixed?.left == null ? ownQuota?.labelKey ?? quotaLabelKey : quotaLabelKey)} · ${t('quotaCard.remainingPercent', { percent: remaining })}`;
  const reset = formatQuotaResetCountdown(quota?.resetsAt, nowMs, t);
  const zhipuWindows = mixed?.left == null ? ownQuota?.zhipuPlan?.windows : undefined;
  const showZhipuPlan = mixed?.left == null && (zhipuPlanLabel || zhipuWindows?.length);
  const zhipuLines = zhipuWindows?.map(window => [
    t(window.labelKey),
    t('quotaCard.remainingPercent', { percent: Math.round(100 - window.usedPercent) }),
    formatCompactTimeUntilReset(window.resetsAt, nowMs, t, window.windowMinutes),
  ].filter(Boolean).join(' · '));
  // 供应商组：组名不带某一台的账号，账号跟在「当前在 {电脑} 上运行」后面。
  const displayLabel = groupNote ? label : providerAccountLabel(label, accountIdentity, t, customProviderName);
  const note = groupNote ? providerAccountLabel(groupNote, accountIdentity, t) : null;
  const accountLines = pool?.hasAccountDetails ? pool.members.map((member) =>
    [
      member.identity,
      // A number held down by the 5h window is not the weekly figure: say both, as the tooltip does.
      member.remaining === null
        ? '—'
        : member.cycleRemaining !== null && member.cycleRemaining > member.remaining + 1
          ? `${t('quotaCard.remainingPercent', { percent: member.remaining })} · ${t('modelGroups.balance.cycleRemaining', { percent: member.cycleRemaining })}`
          : `${t('quotaCard.weeklyLabel')} · ${t('quotaCard.remainingPercent', { percent: member.remaining })}`,
      member.fiveHourLabel,
      member.recovery,
      member.resetSoon && member.cycleReset
        ? `${t('subscriptionAccounts.quotaResetSoon')} · ${member.cycleReset}`
        : member.reset,
    ]
      .filter(Boolean)
      .join(' · '),
  ) : undefined;
  // 混合余额的格不为「快用完」提醒(换账号是路由的事)，角上只表示有配额可以尽情用(快重置、还用不完)：一个与提示点一样大的小饼图
  // (青绿色的那一块是还没用完的部分)，不用黄色或红色(是邀请放手去用，不是报警)。
  const mixedExpiringLeft = mixed ? (summarizePoolExpiring(mixed.resetSoon, mixed.pool)?.poolPercent ?? null) : null;
  const warning = mixed ? null : pool?.warning ?? pluginWarning ?? null;
  const resetSoonCount = mixed ? mixed.resetSoon.length : pool?.resetSoonCount ?? (pluginResetSoon ? 1 : 0);
  const warningText = pool?.warningLabel ?? pluginWarning?.label ?? null;
  const description = mixed
    ? mixedBalanceDescription(mixed, t)
    : [note, ...(showZhipuPlan ? [zhipuPlanLabel, ...(zhipuLines ?? [])] : [quotaLabel]), ...(!pool?.hasAccountDetails ? [warningText] : []), ...(accountLines ?? []), ...(pluginTooltipLines ?? [])].filter(Boolean).join(' · ');
  const tooltip = mixed ? (
    <MixedBalanceDetails balance={mixed} title={displayLabel} />
  ) : pool && (pool.hasAccountDetails || pool.warning) ? (
    <>
      <div>{displayLabel}</div>
      {/* 标题已含完整账号时明细不再重复；供应商组标题不带账号、生成名截断到 50 字时只有半个账号，照常列出。 */}
      <ModelPoolQuotaDetails pool={pool} accountInTitle={!groupNote && !!accountIdentity && displayLabel.includes(accountIdentity)} />
    </>
  ) : pluginTooltipLines?.length ? (
    <div className="space-y-1">
      <div>{displayLabel}</div>
      {pluginTooltipLines.map((line, index) => (
        <div key={index}>{line}</div>
      ))}
      {pluginResetSoon && <div className="text-11">{t('subscriptionAccounts.quotaResetHint')}</div>}
    </div>
  ) : showZhipuPlan ? (
    <>
      <div>{[displayLabel, zhipuPlanLabel].filter(Boolean).join(' · ')}</div>
      {note && <div>{note}</div>}
      {zhipuLines?.map(line => <div key={line}>{line}</div>)}
    </>
  ) : quotaLabel || note ? (
    <>
      <div>{displayLabel}</div>
      {note && <div>{note}</div>}
      {quotaLabel && <div>{quotaLabel}</div>}
      {reset && <div>{reset}</div>}
    </>
  ) : (
    displayLabel
  );
  return (
    <Tip
      text={tooltip}
      side="right"
      contentClassName="max-w-[360px] break-words"
      disabled={disabled}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        aria-label={displayLabel}
        aria-description={description || undefined}
        aria-pressed={isActive}
        data-rail-item={itemKey}
        className={cn(
          'relative flex h-[38px] w-[34px] shrink-0 flex-col items-center justify-center rounded-lg transition-colors',
          isActive
            ? 'bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]'
            : 'text-[var(--text-tertiary)] hover:bg-[var(--model-item-hover)] hover:text-[var(--text-secondary)]',
          disabled && 'cursor-not-allowed opacity-50',
        )}
      >
        <span ref={mark} className="flex h-[24px] items-center justify-center">{children}</span>
        {mixedExpiringLeft !== null ? (
          <span aria-hidden data-pool-reset-soon="" className="pointer-events-none absolute right-0.5 top-0.5 flex">
            <QuotaLeftPie percent={mixedExpiringLeft} size={QUOTA_PIE_SIZE.corner} />
          </span>
        ) : (warning?.kind === 'low' || !!resetSoonCount) && (
          <span
            aria-hidden
            data-pool-reset-soon={resetSoonCount ? '' : undefined}
            data-quota-warning={warning?.kind === 'low' ? warning.kind : undefined}
            className={cn(
              'pointer-events-none absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full',
              // 余量偏低才是提醒(黄)；只是到重置时用不完，是「尽情用」的邀请(青绿)。
              warning?.kind === 'low' ? 'bg-[var(--warning-fg)]' : 'bg-[var(--quota-bar-spare)]',
            )}
          />
        )}
        {quota && (
          <span
            aria-hidden="true"
            data-weekly-remaining={remaining}
            data-cycle-remaining={showDualLayer ? cycleRemaining : undefined}
            data-mixed-remaining={mixed ? remaining : undefined}
            className="absolute bottom-[3px] h-[3px] w-[22px] overflow-hidden rounded-full"
            style={{
              color: isActive
                ? undefined
                : 'color-mix(in srgb, var(--text-primary) 40%, var(--text-secondary))',
              backgroundColor: 'color-mix(in srgb, currentColor 18%, transparent)',
            }}
          >
            <span
              className={cn(
                'relative z-[1] block h-full rounded-full',
                quotaSeverity(quota.usedPercent) === 'normal'
                  ? 'bg-current'
                  : QUOTA_FILL_COLOR_CLASSES[quotaSeverity(quota.usedPercent)],
              )}
              style={{ width: `${100 - quota.usedPercent}%` }}
            />
            {showDualLayer && (
              <span
                className={cn(
                  'pointer-events-none absolute inset-y-0 left-0 z-0 block h-full rounded-full bg-current opacity-45',
                  cycleRemaining < 98.5 && 'border-r border-dashed border-current',
                )}
                style={{ width: `${cycleRemaining}%` }}
              />
            )}
          </span>
        )}
      </button>
    </Tip>
  );
}
