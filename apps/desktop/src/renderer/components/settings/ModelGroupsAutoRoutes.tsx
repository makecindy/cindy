/**
 * 设置 → 智能路由里「整个供应商」这一类来源的界面部件。路由只有一种(一个名字、几个来源、一种选法)：
 * 来源可以是某个供应商的某个模型，也可以是一整个供应商——后者在选模型时像一个合并后的供应商，照常选模型，
 * 由路由决定这次用哪个成员(shared/modelGroups.ts 的 ModelGroupSourceRoute)。同一家的会自动合好。
 *
 * 一个供应商里的几个账号、几台电脑上同一个供应商合成的组，也是同一套选法、同一个选择函数；它们的选法与先后在供应商页里
 * 设置(2026-11-28 用户裁决)，这里只写现状、点了过去(ProviderAllocationRows)。
 * 成员可以是本机的供应商，也可以是其他电脑上的或别人分享来的。
 */
import { wholeSourceStatus } from '@/features/model-groups/sourceAvailability';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Sparkles, X } from 'lucide-react';
import { useInRouterContext } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { ProviderMark } from '@/components/new-chat/ModelSelector';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  SettingsBlock,
  SettingsCard,
  SettingsPageHeader,
  SettingsPageScope,
  SettingsRow,
  SettingsRowIcon,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { useLocalProviderGroups } from '@/features/provider-group/useLocalProviderGroups';
import { providerShareAgentDeviceId } from '@/features/provider-share/providerShareFormat';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import type { StandaloneProvider } from '@/features/model-groups/relationGraph';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { useDevicesPluginEngines, usePluginEngines } from '@/hooks/usePluginEngines';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { useProviders } from '@/hooks/useProviders';
import { isPluginEngineSelectable } from '@/lib/pluginEngineSelection';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  isPluginEngineOfferedRemotely,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { defaultModelGroupSourceTier } from '../../../shared/providerQuotaSource';
import { cn } from '@/lib/utils';

import {
  isMergedRouteSource,
  MODEL_GROUP_LIMITS,
  MODEL_GROUP_STRATEGIES,
  modelGroupAutoSwitchOn,
  modelGroupSourceKey,
  modelGroupWeight,
  sourceRouteModelShown,
  type ModelGroupException,
  type ModelGroupsConfig,
  type ModelGroupSource,
  type ModelGroupRoute,
  type ModelGroupSourceRoute,
} from '../../../shared/modelGroups';
import { ModelGroupRouteExceptions } from './ModelGroupRouteExceptions';
import { ProviderLink, useProviderOpen } from './ProviderLink';
import { orderByKeys, SortableSettingsRows } from './SortableSettingsRows';
import { ModelGroupRoutePreview } from './ModelGroupRoutePreview';
import {
  providerGroupDeviceCount,
  withLocalProviderGroupAccounts,
  type ProviderGroupConfig,
} from '../../../shared/providerGroup';
import type { RouteStrategy } from '../../../shared/routeStrategy';
import { routeStrategySelectGroups } from '@/features/model-groups/routeStrategyOptions';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import {
  formatPluginEngineAccountLabel,
  formatProviderAccountLabel,
  isGeneratedSubscriptionProviderName,
  pluginEngineContainerName,
  sameSubscriptionBrand,
  subscriptionAccountDisplayName,
  subscriptionProviderContainerName,
} from '../../../shared/subscriptionProviderName';
import { EditableRouteTitle, RouteTypeSection, RouteTypeSelect, RowIconButton, sourceRowClassName, sourceRowHint, TierSelect, WeightInput } from './ModelGroupRowControls';

import { sourceRouteMembersShow, sourceRouteRowMember } from '@/features/model-groups/sourceRouteProviders';
import { isDeviceModelVisible } from '@/lib/providerModels';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';

type Provider = ReturnType<typeof useProviders>['providers'][number];

// Subagent 模型与辅助模型两块设置：路由页画出来以后再取，不拖慢它的第一屏。
const OtherModelSettings = lazy(() => import('./OtherModelSettings').then(module => ({ default: module.OtherModelSettings })));

/** 几个不同供应商合成的路由的选法(同一个供应商内部怎么分在它的供应商页里设置，见 RouteStrategyControl.tsx)。 */
function StrategySelect({ label, value, disabled, onChange, strategies }: {
  label: string; value: RouteStrategy; disabled?: boolean; onChange(next: RouteStrategy): void;
  strategies: readonly RouteStrategy[];
}) {
  const { t } = useTranslation();
  const groups = useMemo(() => routeStrategySelectGroups(strategies, t), [t, strategies]);
  return (
    <Select data-settings-search-action="Sets how a route, an account pool or a computer group picks its next member" label={label} value={value} groups={groups} width="sm" disabled={disabled}
      onValueChange={(next) => { if (next !== value) onChange(next as RouteStrategy); }} />
  );
}

function ProviderLead({ provider, pluginEngine }: { provider?: Provider; pluginEngine?: PluginEngineView }) {
  if (pluginEngine) {
    return (
      <SettingsRowIcon>
        <PluginEngineIcon size={16} iconDataUrl={pluginEngine.iconDataUrl} />
      </SettingsRowIcon>
    );
  }
  if (!provider) return <SettingsRowIcon><Sparkles size={16} aria-hidden /></SettingsRowIcon>;
  return (
    <SettingsRowIcon>
      <ProviderMark providerId={provider.id} name={provider.name} routing={provider.routing} logoKind={provider.logoKind}
        customIcon={provider.customIcon} colorClass="text-[var(--text-primary)]" withMargin={false} />
    </SettingsRowIcon>
  );
}

/** 可以调先后的那几行最左边：拖动手柄，后面跟着它排第几。 */
function OrderLead({ handle, index }: { handle: ReactNode; index: number }) {
  return (
    <span className="flex items-center gap-1">
      {handle}
      <span className="w-5 text-center text-12 tabular-nums leading-[1.33] text-[var(--text-tertiary)]">{index + 1}</span>
    </span>
  );
}

/**
 * 可能有几个账号的本机供应商：账号池管着它，或已核实两个以上登录。有没有两个以上账号读了再定；
 * 「现在怎么走」画账号用的是同一个范围(2026-11-28 dash：图上画了、列表里却没有这一行)。
 * 不要求每个账号都核实过登录：有一个账号登录失效时，这一行照样要在。
 */
function mayHaveAccounts(provider: Pick<Provider, 'subscriptionAccountPool' | 'subscriptionAccountKeys'>): boolean {
  return !!provider.subscriptionAccountPool || (provider.subscriptionAccountKeys?.length ?? 0) >= 2;
}

/** 读一个供应商的账号池(有几个账号、现在按什么选法分)：只读；`providerId` 为 null 时不读。账号变了重读一次。 */
function useAccountPool(providerId: string | null): SubscriptionPoolView | null {
  const [view, setView] = useState<SubscriptionPoolView | null>(null);
  // 正在读时再来的变化合成读完后补读一次：账号池连发变化(额度刷新、几个账号依次更新)时不堆起并发读取。
  const reading = useRef<{ providerId: string; again: boolean } | null>(null);
  const read = useCallback(async () => {
    if (!providerId) return;
    if (reading.current?.providerId === providerId) {
      reading.current.again = true;
      return;
    }
    reading.current = { providerId, again: false };
    try {
      do {
        reading.current.again = false;
        let next: SubscriptionPoolView | null;
        try {
          next = await window.electronAPI.subscriptionAccounts.command({ action: 'read', providerId });
        } catch {
          // 读不到就不写这一句；供应商页里仍能看到账号和原因。
          next = null;
        }
        if (reading.current?.providerId !== providerId) return;
        setView(next);
      } while (reading.current.again);
    } finally {
      if (reading.current?.providerId === providerId) reading.current = null;
    }
  }, [providerId]);
  useEffect(() => {
    if (!providerId) {
      setView(null);
      return undefined;
    }
    void read();
    // 只响应这个供应商的账号变化：页上每个供应商各有一行，别的连接变了不重读。
    const off = window.electronAPI.subscriptionAccounts.onChanged((event) => { if (event.providerId === providerId) void read(); });
    return () => {
      off();
      reading.current = null;
    };
  }, [providerId, read]);
  return providerId ? view : null;
}

/**
 * 一个本机供应商自己内部怎么分，写成一句：「2 个账号 · 自动」「3 台电脑 · 按顺序」。没有可分的(只有一个账号、也没有组)为 null。
 * 怎么分、账号与电脑的先后都在它的供应商页里设置(2026-11-28 用户裁决，取代 11-26 的「选法只在智能路由里改」)，
 * 智能路由里只写现状，点这一行过去。
 */
function useAllocationSummary(providerId: string, group: ProviderGroupConfig | undefined, pooled: boolean): string | null {
  const { t } = useTranslation();
  const pool = useAccountPool(!group && pooled ? providerId : null);
  if (group) {
    // 本机的几个账号存在 localAccountIds 里，要展开才数得出来。
    const mixed = (group.localAccountIds?.length ?? 0) > 0;
    const members = mixed ? withLocalProviderGroupAccounts(group, providerId).members : group.members;
    const localCount = members.filter((member) => member.kind === 'local').length;
    const remoteCount = providerGroupDeviceCount(group.members.filter((member) => member.kind !== 'local'));
    const size = mixed
      ? [t('modelGroups.auto.accounts', { count: localCount }), ...(remoteCount ? [t('modelGroups.auto.computers', { count: remoteCount + 1 })] : [])].join(' · ')
      : t('modelGroups.auto.computers', { count: providerGroupDeviceCount(group.members) });
    return `${size} · ${t(`modelGroups.strategy.${group.strategy}.title`)}`;
  }
  if (!pool || pool.accounts.length < 2) return null;
  return `${t('modelGroups.auto.accounts', { count: pool.accounts.length })} · ${t(`modelGroups.strategy.${pool.strategy}.title`)}`;
}

/** 给一行供应商补上「内部怎么分」那一句(读账号池要用 hook，按行各用一个)。 */
function AllocationSummary({ providerId, group, pooled, children }: {
  providerId: string; group: ProviderGroupConfig | undefined; pooled: boolean; children(summary: string | null): ReactNode;
}) {
  return <>{children(useAllocationSummary(providerId, group, pooled))}</>;
}

/**
 * 路由列表里单个供应商那一行：它不在任何合并路由里，自己内部有几个账号或几台电脑可分。画法与路由那一行一样(图标、名字、
 * 一句现状、右边箭头，整行可点)，点了去它的供应商页，在那里设置怎么分(2026-11-28 用户裁决)。没有可分的不列。
 */
function ProviderAllocationRow({ providerId, name, lead, group, pooled }: {
  providerId: string; name: string; lead: ReactNode; group: ProviderGroupConfig | undefined; pooled: boolean;
}) {
  const summary = useAllocationSummary(providerId, group, pooled);
  const open = useProviderOpen({ providerId });
  if (!summary) return null;
  return (
    <SettingsRow
      media
      data-auto-route={`${group ? 'computers' : 'accounts'}:${providerId}`}
      data-route-provider={providerId}
      data-settings-search-action="Opens one provider's page in Model providers, where its accounts and how they are picked are set"
      lead={lead}
      title={name}
      hint={summary}
      {...(open ? { chevron: true, onClick: open } : {})}
    />
  );
}

/** 可以加进供应商路由的独立来源：本机单账号供应商、本机多账号池拆平后的各个账号、插件执行引擎，以及其他电脑与分享来的来源。 */
export interface SourceOption {
  key: string;
  providerId: string;
  agentDeviceId?: string;
  accountId?: string;
  label: string;
  /** 路由详情「可用的来源」行主标题（账号优先，如邮箱或账号备注名）；缺省时直接用 label。 */
  displayTitle?: string;
  /** 来源所属供应商/容器基础名（如 OpenAI 或用户自定义的「工作池」）；与当前路由同名时在行副标题里省略去噪。 */
  displayContainer?: string;
  /** 始终值得保留的行副标题补充（如账号备注下的原始邮箱，或远端电脑名）。 */
  displayDetail?: string;
  provider?: Provider;
  pluginEngine?: PluginEngineView;
  /** 现在能用(已连接、没暂停)。不能用的也列着，只为成员行照样显示名字、标出「未连接」，不能新加。 */
  usable: boolean;
  /** 本机多账号池内并入的按量 API Key 成员：自动选法下默认归入兜底档。 */
  accountPayAsYouGo?: boolean;
  /** 本机多账号供应商已拆平为多个单账号项时，原整供应商项仅作历史回退显示，不再放进「添加来源」下拉（避免嵌套两层自动）。 */
  fallbackOnly?: boolean;
  pool?: SubscriptionPoolView;
  retained?: boolean;
  /** 不在本机的来源：那台电脑自己的模型显示开关(随它的供应商目录带来)；读不到时没有。 */
  visibility?: Record<string, boolean>;
}

const optionKey = (source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>) => modelGroupSourceKey(source);
const usableProvider = (provider: Provider) => provider.connected && !provider.suspended && !provider.removed && !provider.subscriptionPoolAlias;
const usableLocalPluginEngine = (engine: PluginEngineView) =>
  !engine.suspended && isPluginEngineSelectable(engine) && (engine.models.length > 0 || engine.defaultModelAllowed !== false);
const usableRemotePluginEngine = (engine: PluginEngineView) =>
  isPluginEngineOfferedRemotely(engine) && (engine.models.length > 0 || engine.defaultModelAllowed !== false);

export function useSourceOptions(rememberedDeviceIds: readonly (string | null | undefined)[] = []) {
  const { t } = useTranslation();
  const { providers, loading, loadFailed, error } = useProviders();
  const { devices } = useModelRouteDevices({ controlledDeviceId: null, leadAgentDeviceId: null });
  const deviceIds = useMemo(() => (devices ?? []).map((device) => device.deviceId), [devices]);
  const catalogs = useDevicesProviders(deviceIds, { retainDisplaySnapshot: true });
  const localPluginEngines = usePluginEngines(true);
  const { devices: selectableDevices } = useSelectableDevices();
  const { pluginEngineDevices: sharedPluginEngineDevices = [] } = useProviderShareAgentDevices(rememberedDeviceIds);
  const { received: receivedShares } = useProviderShareReceived();
  const pluginDeviceList = useMemo(() => [
    ...selectableDevices
      .filter((device) => device.online && !isProviderShareAgentDeviceId(device.deviceId) && !isSharedTaskPeer(device.deviceId))
      .map((device) => ({ deviceId: device.deviceId, name: device.name || device.deviceId })),
    ...sharedPluginEngineDevices,
  ], [selectableDevices, sharedPluginEngineDevices]);
  const pluginDeviceIds = useMemo(() => pluginDeviceList.map((device) => device.deviceId), [pluginDeviceList]);
  const { catalogues: remotePluginCatalogues, read: readRemotePluginCatalogues } = useDevicesPluginEngines(pluginDeviceIds, true);
  useEffect(() => {
    if (pluginDeviceIds.length > 0) readRemotePluginCatalogues();
  }, [pluginDeviceIds, readRemotePluginCatalogues]);

  // 读取本机多账号订阅池与插件引擎账号池的账号列表，把每个账号平铺成独立来源选项，彻底消除两层自动。
  const poolProviderKey = useMemo(() => [
    ...providers
      .filter((provider) => !provider.removed && !provider.subscriptionPoolAlias && ((provider.subscriptionAccountKeys?.length ?? 0) >= 2 || Boolean(provider.subscriptionPool) || Boolean(provider.subscriptionAccountPool)))
      .map((provider) => provider.id),
    ...localPluginEngines
      .filter((engine) => !engine.suspended && Boolean(engine.accounts?.methods.length))
      .map((engine) => engine.providerId),
  ]
    .sort()
    .join('\n'), [providers, localPluginEngines]);
  const [poolViews, setPoolViews] = useState<Record<string, SubscriptionPoolView>>({});
  useEffect(() => {
    const api = window.electronAPI?.subscriptionAccounts;
    const ids = poolProviderKey ? poolProviderKey.split('\n') : [];
    if (!api || ids.length === 0) {
      setPoolViews({});
      return;
    }
    let cancelled = false;
    const readOne = async (providerId: string) => {
      try {
        const view = await api.command({ action: 'read', providerId });
        if (!cancelled && view) {
          setPoolViews((previous) => ({ ...previous, [providerId]: view }));
        }
      } catch {
        // 读不到时保持原供应商显示，不阻断页面。
      }
    };
    for (const id of ids) void readOne(id);
    const off = api.onChanged?.((event) => {
      if (ids.includes(event.providerId)) void readOne(event.providerId);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, [poolProviderKey]);

  const options = useMemo(() => [
    ...providers.filter((provider) => !provider.removed).flatMap((provider): SourceOption[] => {
      // A detached Key may still have a cached pool view, but no longer owns it.
      const pool = !provider.subscriptionPoolAlias && (provider.subscriptionPool || provider.subscriptionAccountPool || (provider.subscriptionAccountKeys?.length ?? 0) >= 2)
        ? poolViews[provider.id] : undefined;
      const poolIdentities = (pool?.accounts ?? []).map((account) => account.identity?.trim()).filter((value): value is string => Boolean(value));
      const containerName = subscriptionProviderContainerName(provider, poolIdentities);
      const accountFields = (account: SubscriptionPoolView['accounts'][number], fallbackIndex: number) => {
        const fallback = t('providerGroup.member.accountFallback', { index: fallbackIndex });
        const customLabel = account.label?.trim();
        const identity = account.identity?.trim();
        const accountName = subscriptionAccountDisplayName(account, fallback);
        const label = formatProviderAccountLabel(provider, accountName, poolIdentities);
        return {
          label,
          displayTitle: accountName,
          displayContainer: containerName !== accountName ? containerName : undefined,
          displayDetail: customLabel && identity && identity !== customLabel ? identity : undefined,
        };
      };
      // 与主进程拆平口径一致：按账号数决定是否拆开，只列未暂停的账号；
      // 暂停的账号仍以 fallbackOnly 保留元数据，便于已有引用展示真实名称与按量默认档位，不进入「添加来源」。
      const activeAccounts = pool?.accounts.filter((account) => !account.paused) ?? [];
      const pausedAccountOptions = (pool?.accounts ?? [])
        .filter((account) => account.paused)
        .map((account, index): SourceOption => ({
          key: optionKey({ providerId: provider.id, accountId: account.id }),
          providerId: provider.id,
          accountId: account.id,
          ...accountFields(account, activeAccounts.length + index + 1),
          provider,
          ...(account.apiKey ? { accountPayAsYouGo: true } : {}),
          usable: false,
          fallbackOnly: true,
        }));
      if ((pool?.accounts.length ?? 0) >= 2 && activeAccounts.length > 0) {
        const accountOptions = activeAccounts.map((account, index): SourceOption => ({
          key: optionKey({ providerId: provider.id, accountId: account.id }),
          providerId: provider.id,
          accountId: account.id,
          ...accountFields(account, index + 1),
          provider,
          ...(account.apiKey ? { accountPayAsYouGo: true } : {}),
          usable: usableProvider(provider) && account.status !== 'signed-out' && account.status !== 'unavailable',
        }));
        return [
          ...accountOptions,
          ...pausedAccountOptions,
          {
            key: optionKey({ providerId: provider.id }),
            providerId: provider.id,
            label: containerName,
            provider,
            usable: usableProvider(provider),
            pool,
            fallbackOnly: true,
          },
        ];
      }
      // 单账号订阅供应商：未手动改名时也按同一层级把账号放到主标题、品牌放到容器位，
      // 无论多个账号是合在同一池里还是各自单独供应商，在「可用的来源」里视觉和心智完全一致。
      // 多账号池尚未读完或全员暂停时绝不退回单个默认账号身份误标整池。
      const poolLikelyMulti = (pool?.accounts.length ?? 0) >= 2
        || (provider.subscriptionAccountKeys?.length ?? 0) >= 2
        || (mayHaveAccounts(provider) && !pool);
      const singleAccount = pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      const singleCustomLabel = !poolLikelyMulti ? singleAccount?.label?.trim() : undefined;
      const singleIdentity = !poolLikelyMulti
        ? (singleAccount?.identity?.trim()
          || provider.openAiAccount?.identity?.trim()
          || provider.subscriptionAccount?.identity?.trim())
        : undefined;
      const singleAccountName = singleCustomLabel || singleIdentity;
      const singleContainer = subscriptionProviderContainerName(provider, [singleIdentity]);
      const usesGeneratedName = provider.customName !== true
        && (provider.source === 'builtin' || isGeneratedSubscriptionProviderName(provider.name, [singleIdentity]));
      const singleDisplay = singleAccountName
        ? usesGeneratedName
          ? {
              label: formatProviderAccountLabel(provider, singleAccountName, [singleIdentity]),
              displayTitle: singleAccountName,
              displayContainer: singleContainer !== singleAccountName ? singleContainer : undefined,
              displayDetail: singleCustomLabel && singleIdentity && singleIdentity !== singleCustomLabel ? singleIdentity : undefined,
            }
          : {
              label: provider.name,
              displayTitle: provider.name,
              displayDetail: singleAccountName !== provider.name ? singleAccountName : undefined,
            }
        : { label: poolLikelyMulti ? containerName : provider.name };
      return [
        {
          key: optionKey({ providerId: provider.id }),
          providerId: provider.id,
          ...singleDisplay,
          pool,
          provider,
          usable: usableProvider(provider),
        },
        ...pausedAccountOptions,
      ];
    }),
    ...localPluginEngines.flatMap((engine): SourceOption[] => {
      const pool = !engine.suspended && engine.accounts?.methods.length ? poolViews[engine.providerId] : undefined;
      const poolIdentities = (pool?.accounts ?? []).map((account) => account.identity?.trim()).filter((value): value is string => Boolean(value));
      const containerName = pluginEngineContainerName(engine, poolIdentities);
      const engineAccountFields = (account: SubscriptionPoolView['accounts'][number], fallbackIndex: number) => {
        const fallback = t('providerGroup.member.accountFallback', { index: fallbackIndex });
        const customLabel = account.label?.trim();
        const identity = account.identity?.trim();
        const accountName = subscriptionAccountDisplayName(account, fallback);
        return {
          label: formatPluginEngineAccountLabel(engine, accountName, poolIdentities),
          displayTitle: accountName,
          displayContainer: containerName !== accountName ? containerName : undefined,
          displayDetail: customLabel && identity && identity !== customLabel ? identity : undefined,
        };
      };
      const activeAccounts = pool?.accounts.filter((account) => !account.paused) ?? [];
      const pausedAccountOptions = (pool?.accounts ?? [])
        .filter((account) => account.paused)
        .map((account, index): SourceOption => ({
          key: optionKey({ providerId: engine.providerId, accountId: account.id }),
          providerId: engine.providerId,
          accountId: account.id,
          ...engineAccountFields(account, activeAccounts.length + index + 1),
          pluginEngine: engine,
          usable: false,
          fallbackOnly: true,
        }));
      if ((pool?.accounts.length ?? 0) >= 2 && activeAccounts.length > 0) {
        const accountOptions = activeAccounts.map((account, index): SourceOption => ({
          key: optionKey({ providerId: engine.providerId, accountId: account.id }),
          providerId: engine.providerId,
          accountId: account.id,
          ...engineAccountFields(account, index + 1),
          pluginEngine: engine,
          usable: usableLocalPluginEngine(engine) && account.status !== 'signed-out' && account.status !== 'unavailable',
        }));
        return [
          ...accountOptions,
          ...pausedAccountOptions,
          {
            key: optionKey({ providerId: engine.providerId }),
            providerId: engine.providerId,
            label: containerName,
            pluginEngine: engine,
            usable: usableLocalPluginEngine(engine),
            pool,
            fallbackOnly: true,
          },
        ];
      }
      const singleAccount = pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      const singleCustomLabel = singleAccount?.label?.trim();
      const singleIdentity = singleAccount?.identity?.trim();
      const singleAccountName = singleCustomLabel || singleIdentity;
      const hasCustomEngineName = Boolean(engine.declaredName && engine.declaredName.trim() !== engine.name.trim());
      const singleDisplay = singleAccountName
        ? !hasCustomEngineName
          ? {
              label: formatPluginEngineAccountLabel(engine, singleAccountName, [singleIdentity]),
              displayTitle: singleAccountName,
              displayContainer: containerName !== singleAccountName ? containerName : undefined,
              displayDetail: singleCustomLabel && singleIdentity && singleIdentity !== singleCustomLabel ? singleIdentity : undefined,
            }
          : {
              label: engine.name,
              displayTitle: engine.name,
              displayDetail: singleAccountName !== engine.name ? singleAccountName : undefined,
            }
        : { label: engine.name };
      return [
        {
          key: optionKey({ providerId: engine.providerId }),
          providerId: engine.providerId,
          ...singleDisplay,
          pool,
          pluginEngine: engine,
          usable: usableLocalPluginEngine(engine),
        },
        ...pausedAccountOptions,
      ];
    }),
    ...(devices ?? []).flatMap((device) => (catalogs.get(device.deviceId)?.providers ?? [])
      .filter((provider) => !provider.removed && provider.remoteInvocationEnabled !== false)
      .map((provider): SourceOption => {
        if (isProviderShareAgentDeviceId(device.deviceId)) {
          return {
            usable: usableProvider(provider),
            key: optionKey({ providerId: provider.id, agentDeviceId: device.deviceId }),
            providerId: provider.id, agentDeviceId: device.deviceId,
            retained: catalogs.get(device.deviceId)?.retained,
            visibility: catalogs.get(device.deviceId)?.modelVisibilityOverrides,
            // 分享的名字已经是「供应商 · 分享者」。
            label: device.name,
            provider,
          };
        }
        // 远端多账号池（或无法证明只有单账号的订阅池）不能用默认 CLI 身份冒充整池。
        const remoteMultiOrUnknownPool = (provider.subscriptionAccountKeys?.length ?? 0) >= 2
          || (Boolean(provider.subscriptionAccountPool) && provider.subscriptionAccountKeys?.length !== 1);
        const remoteIdentity = !remoteMultiOrUnknownPool
          ? (provider.openAiAccount?.identity?.trim() || provider.subscriptionAccount?.identity?.trim())
          : undefined;
        const containerName = subscriptionProviderContainerName(provider, [remoteIdentity]);
        const usesGeneratedName = provider.customName !== true
          && (provider.source === 'builtin' || isGeneratedSubscriptionProviderName(provider.name, [remoteIdentity]));
        const remoteBaseName = remoteMultiOrUnknownPool ? containerName : provider.name;
        const remoteDisplay = remoteIdentity && usesGeneratedName
          ? {
              label: `${formatProviderAccountLabel(provider, remoteIdentity)} · ${device.name}`,
              displayTitle: remoteIdentity,
              displayContainer: containerName !== remoteIdentity ? containerName : undefined,
              displayDetail: device.name,
            }
          : {
              label: `${remoteBaseName} · ${device.name}`,
              displayTitle: remoteBaseName,
              displayDetail: device.name,
            };
        return {
          usable: usableProvider(provider),
          key: optionKey({ providerId: provider.id, agentDeviceId: device.deviceId }),
          providerId: provider.id, agentDeviceId: device.deviceId,
          retained: catalogs.get(device.deviceId)?.retained,
          visibility: catalogs.get(device.deviceId)?.modelVisibilityOverrides,
          ...remoteDisplay,
          provider,
        };
      })),
    ...pluginDeviceList.flatMap((device) => {
      const listed = (remotePluginCatalogues.get(device.deviceId) ?? [])
        .filter((engine) => !!pluginEngineKeyFromProviderId(engine.providerId))
        .map((engine): SourceOption => ({
          usable: usableRemotePluginEngine(engine),
          key: optionKey({ providerId: engine.providerId, agentDeviceId: device.deviceId }),
          providerId: engine.providerId,
          agentDeviceId: device.deviceId,
          label: device.name ? `${engine.name} · ${device.name}` : engine.name,
          pluginEngine: engine,
        }));
      if (listed.length > 0 || !isProviderShareAgentDeviceId(device.deviceId)) return listed;
      // 已收到的插件引擎分享暂时离线或目录未返回时保留名称回退，避免已加入路由的成员露出原始 providerId。
      const share = receivedShares.find((item) => providerShareAgentDeviceId(item.shareId) === device.deviceId);
      if (!share || !pluginEngineKeyFromProviderId(share.providerId)) return [];
      const baseName = share.providerLabel || share.providerId;
      return [{
        usable: false,
        key: optionKey({ providerId: share.providerId, agentDeviceId: device.deviceId }),
        providerId: share.providerId,
        agentDeviceId: device.deviceId,
        label: device.name ? `${baseName} · ${device.name}` : baseName,
      }];
    }),
  ], [providers, poolViews, localPluginEngines, devices, catalogs, pluginDeviceList, remotePluginCatalogues, receivedShares, t]);
  return { options, localProvidersLoaded: loading === false && !loadFailed && !error };
}

export interface StandaloneSharedPluginEngine extends StandaloneProvider {
  agentDeviceId: string;
  location: string;
  pluginEngine?: PluginEngineView;
}

/**
 * 已收到的、尚未整家并入任何显示中合并路由的共享插件引擎(本机没装同名插件时也能在智能路由列表和关系图里看到并点进详情)。
 * 只并同名模型的来源(sameModelsOnly，如借给 Anthropic 路由的 Claude 模型)不算整家并入，仍在这里独立列出。
 */
export function useStandaloneSharedPluginEngines(config: ModelGroupsConfig): StandaloneSharedPluginEngine[] {
  const { pluginEngineDevices: sharedPluginEngineDevices = [] } = useProviderShareAgentDevices();
  const { received: receivedShares } = useProviderShareReceived();
  const shareDeviceIds = useMemo(
    () => sharedPluginEngineDevices.map((device) => device.deviceId),
    [sharedPluginEngineDevices],
  );
  const { catalogues, read } = useDevicesPluginEngines(shareDeviceIds, true);
  useEffect(() => {
    if (shareDeviceIds.length > 0) read();
  }, [shareDeviceIds, read]);

  return useMemo(() => {
    if (sharedPluginEngineDevices.length === 0) return [];
    const mergedKeys = new Set(
      (config.sourceRoutes ?? [])
        .filter((route) => !route.hidden)
        .flatMap((route) => route.sources
          .filter((source) => isMergedRouteSource(source) && !!source.agentDeviceId)
          .map((source) => optionKey(source))),
    );
    const out: StandaloneSharedPluginEngine[] = [];
    for (const device of sharedPluginEngineDevices) {
      const offered = (catalogues.get(device.deviceId) ?? [])
        .filter((engine) => !!pluginEngineKeyFromProviderId(engine.providerId) && usableRemotePluginEngine(engine));
      if (offered.length > 0) {
        for (const engine of offered) {
          if (mergedKeys.has(optionKey({ providerId: engine.providerId, agentDeviceId: device.deviceId }))) continue;
          out.push({
            providerId: engine.providerId,
            agentDeviceId: device.deviceId,
            name: engine.name,
            location: device.name,
            ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
            pluginEngine: engine,
          });
        }
        continue;
      }
      const share = receivedShares.find((item) => providerShareAgentDeviceId(item.shareId) === device.deviceId);
      if (!share || !pluginEngineKeyFromProviderId(share.providerId)) continue;
      if (mergedKeys.has(optionKey({ providerId: share.providerId, agentDeviceId: device.deviceId }))) continue;
      out.push({
        providerId: share.providerId,
        agentDeviceId: device.deviceId,
        name: share.providerLabel || share.providerId,
        location: device.name,
      });
    }
    return out;
  }, [sharedPluginEngineDevices, catalogues, receivedShares, config.sourceRoutes]);
}

function SharedPluginEngineRow({ item }: { item: StandaloneSharedPluginEngine }) {
  const open = useProviderOpen({ providerId: item.providerId, agentDeviceId: item.agentDeviceId });
  return (
    <SettingsRow
      media
      data-auto-route={`shared-engine:${item.agentDeviceId}`}
      data-route-provider={item.providerId}
      data-settings-search-action="Opens a received shared plugin engine in Model providers"
      lead={
        <SettingsRowIcon>
          <PluginEngineIcon size={16} iconDataUrl={item.iconDataUrl} />
        </SettingsRowIcon>
      }
      title={item.name}
      hint={item.location}
      {...(open ? { chevron: true, onClick: open } : {})}
    />
  );
}

/** 还没并进任何路由的供应商里，自己有几个账号或几台电脑可分的，以及未整家并入路由的共享插件引擎：各占路由列表里的一行，点了去它的供应商页。 */
export function ProviderAllocationRows({ config }: { config: ModelGroupsConfig }) {
  const { providers } = useProviders();
  const engines = usePluginEngines();
  const groups = useLocalProviderGroups();
  const standaloneSharedEngines = useStandaloneSharedPluginEngines(config);
  // 已隐藏的供应商路由或被取消参与(source.off)的成员恢复独立显示，其账号/电脑分配行一并恢复。
  // 只并同名模型的来源(别家的插件引擎)一直独立显示：它别的模型不在那条路由里。
  const members = new Set((config.sourceRoutes ?? [])
    .filter((route) => !route.hidden)
    .flatMap((route) => route.sources.filter((source) => isMergedRouteSource(source) && !source.agentDeviceId).map((source) => source.providerId)));
  return (
    <>
      {providers.filter(usableProvider).flatMap((provider) => {
        if (members.has(provider.id)) return [];
        const group = groups[provider.id];
        if (!group && !mayHaveAccounts(provider)) return [];
        return [<ProviderAllocationRow key={provider.id} providerId={provider.id} name={provider.name} lead={<ProviderLead provider={provider} />}
          group={group} pooled={mayHaveAccounts(provider)} />];
      })}
      {/* 插件引擎(如 Antigravity)里的几个账号：与内置供应商同一个账号池接口、同一种行。 */}
      {engines.filter((engine) => engine.accounts && !engine.suspended && !members.has(engine.providerId)).map((engine) => (
        <ProviderAllocationRow key={engine.providerId} providerId={engine.providerId} name={engine.name} group={undefined} pooled
          lead={<ProviderLead pluginEngine={engine} />} />
      ))}
      {/* 别人分享来的插件引擎(本机未装同名插件或尚未整家并入合并路由)：独立展示并可点进分享详情。 */}
      {standaloneSharedEngines.map((item) => (
        <SharedPluginEngineRow key={`${item.agentDeviceId}\u0000${item.providerId}`} item={item} />
      ))}
    </>
  );
}

/**
 * 合并路由下的一个模型，成员们有没有在各自的模型选择器里显示它：与选择器同一条规则(sourceRouteMembersShow)，
 * 本机成员看这台电脑的显示开关，别的电脑上的看它随目录带来的那一份。一个成员也查不到时按显示。
 * 选择器里这个模型只占一行、算在一个引擎下(sourceRouteRowMember)，只问用这个引擎的成员；这里按同一行问，
 * 成员用的引擎不一样时两边才不会一个显示一个不显示。
 * 「显示的模型」里每个开关的默认状态跟着它(2026-11-29 用户裁决)。
 */
function useMembersShow(options: readonly SourceOption[]): (child: ModelGroupRoute) => boolean {
  // 显示开关存在界面这一侧，拨动后靠这个版本号重算。
  const version = useModelVisibilityVersion();
  return useCallback((child: ModelGroupRoute) => {
    void version;
    const optionAt = (providerId: string, agentDeviceId: string | null) =>
      options.find((item) => item.providerId === providerId && (item.agentDeviceId ?? null) === agentDeviceId && item.provider);
    const row = sourceRouteRowMember(child, (candidate) => {
      const provider = optionAt(candidate.providerId, candidate.agentDeviceId ?? null)?.provider;
      return provider ? { provider } : undefined;
    });
    return sourceRouteMembersShow(
      child,
      (candidate, agent) => optionAt(candidate.providerId, candidate.agentDeviceId ?? null)?.provider?.models?.[agent]?.find((item) => item.id === candidate.model),
      (member) => (member.agentDeviceId
        ? isDeviceModelVisible(optionAt(member.providerId, member.agentDeviceId)?.visibility, member.agent, member.providerId, member.model)
        : isModelEnabled(member.agent, member.providerId, member.model)),
      row?.agent,
    ) ?? true;
  }, [options, version]);
}

/** 路由列表里的一行：合并了整个供应商的路由。 */
export function SourceRouteRow({ route, config, options, onOpen }: {
  route: ModelGroupSourceRoute; config: ModelGroupsConfig; options: readonly SourceOption[]; onOpen(): void;
}) {
  const { t } = useTranslation();
  const activeSources = route.sources.filter((source) => !source.off);
  // 图标用这一家自己的成员的：只并同名模型的来源(别家的插件引擎)被拖到最前面时，这一行仍是这一家的样子。
  const first = [...route.sources.filter(isMergedRouteSource), ...activeSources, ...route.sources]
    .map((source) => options.find((option) => option.key === optionKey(source)))
    .find(Boolean);
  const membersShow = useMembersShow(options);
  const models = config.routes.filter((item) => item.parent?.id === route.id && sourceRouteModelShown(route, item, membersShow(item))).length;
  return (
    <SettingsRow
      media
      data-source-route={route.id}
      lead={first ? <ProviderLead provider={first.provider} pluginEngine={first.pluginEngine} /> : <SettingsRowIcon><Sparkles size={16} aria-hidden /></SettingsRowIcon>}
      title={route.name}
      tag={route.hidden ? t('modelGroups.auto.hiddenTag') : route.auto ? t('modelGroups.sources.autoTag') : undefined}
      hint={[
        // 数的是来源：本机有几个账号的供应商在路由里每个账号各算一个，写「供应商」会和图上的一格对不上。
        t('modelGroups.sourceCount', { count: activeSources.length }),
        t('modelGroups.sources.models', { count: models }),
        t(`modelGroups.strategy.${route.strategy}.title`),
      ].join(' · ')}
      className={route.hidden ? '[&>span:nth-child(-n+2)]:opacity-60' : undefined}
      chevron
      onClick={onOpen}
    />
  );
}

const ADD_NONE = '__none__';

/** 「添加供应商路由」：本机的、其他电脑上的、分享来的都在这一个下拉里。 */
export function WholeProviderAddRow({ options, taken, onAdd }: {
  options: readonly SourceOption[]; taken: readonly ModelGroupSource[]; onAdd(source: ModelGroupSource): void;
}) {
  const { t } = useTranslation();
  const addable = options.filter((option) => option.usable && !option.fallbackOnly && !taken.some((source) => optionKey(source) === option.key));
  if (addable.length === 0) return null;
  return (
    <SettingsRow
      title={t('modelGroups.sources.addWhole')}
      wrap
      trailing={
        <Select data-settings-search-action="Adds a whole provider as a source of this route" label={t('modelGroups.sources.addWhole')} value={ADD_NONE} width="sm"
          options={[{ value: ADD_NONE, label: t('modelGroups.sources.chooseProvider') }, ...addable.map((option) => ({ value: option.key, label: option.label }))]}
          onValueChange={(key) => {
            const option = addable.find((item) => item.key === key);
            if (option) {
              onAdd({
                providerId: option.providerId,
                ...(option.agentDeviceId ? { agentDeviceId: option.agentDeviceId } : {}),
                ...(option.accountId ? { accountId: option.accountId } : {}),
              });
            }
          }} />
      }
    />
  );
}

/** 一条合并了整个供应商的路由的编辑页。自动合成的成员不能改，其余与用户自己建的一样。 */
export function SourceRouteDetail({ route, config, options, localProvidersLoaded = false, save, onBack, onSwitchToModel, switchingKind = false, focusType = false }: {
  route: ModelGroupSourceRoute;
  config: ModelGroupsConfig;
  options: readonly SourceOption[];
  localProvidersLoaded?: boolean;
  save(change: (latest: ModelGroupsConfig) => ModelGroupsConfig): Promise<boolean>;
  onBack(): void;
  onSwitchToModel?: (fromKeyboard: boolean) => void;
  switchingKind?: boolean;
  focusType?: boolean;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const localGroups = useLocalProviderGroups();
  const patchOwn = (patch: (current: ModelGroupSourceRoute) => ModelGroupSourceRoute) => save((latest) => ({
    ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? patch(item) : item)),
  }));
  const setStrategy = (strategy: RouteStrategy) => (route.auto
    ? void save((latest) => ({ ...latest, autoStrategy: { ...(latest.autoStrategy ?? {}), [route.id]: strategy } }))
    : patchOwn((current) => ({ ...current, strategy })));
  const setAutoSwitch = (on: boolean) => (route.auto
    ? void save((latest) => {
      const rest = (latest.autoSwitchOff ?? []).filter((id) => id !== route.id);
      return { ...latest, autoSwitchOff: on ? rest : [...rest, route.id] };
    })
    : patchOwn((current) => {
      const { autoSwitch: _was, ...rest } = current;
      void _was;
      return on ? rest : { ...rest, autoSwitch: false as const };
    }));
  const setHidden = (hidden: boolean) => void save((latest) => {
    const rest = (latest.hiddenAuto ?? []).filter((id) => id !== route.id);
    return { ...latest, hiddenAuto: hidden ? [...rest, route.id] : rest };
  });
  const remove = async () => {
    if (!await confirm({
      title: t('modelGroups.settings.deleteRouteConfirmTitle', { name: route.name }),
      description: t('modelGroups.settings.deleteMergedRouteConfirmDescription'),
      confirmText: t('modelGroups.settings.delete'),
      cancelText: t('modelGroups.settings.cancel'),
      confirmVariant: 'destructive',
    })) return;
    if (await save((latest) => ({ ...latest, sourceRoutes: (latest.sourceRoutes ?? []).filter((item) => item.id !== route.id) }))) onBack();
  };
  // 这条路由展开出的每个模型；这条路由下不显示的也在其中(读取时标为隐藏)，下面「显示的模型」里要能再打开。
  const everyModel = useMemo(() => config.routes.filter((item) => item.parent?.id === route.id), [config, route.id]);
  const membersShow = useMembersShow(options);
  const expanded = useMemo(() => everyModel.filter((item) => sourceRouteModelShown(route, item, membersShow(item))), [everyModel, route, membersShow]);
  const expandedCandidates = useMemo(() => expanded.flatMap((item) => item.candidates), [expanded]);
  const models = expanded.length;
  // 这里的开关只管模型选择器里列不列(与成员供应商页的显示开关同一件事，不是停用)，默认跟着成员(2026-11-29 用户裁决)：
  // 只记用户定得和成员默认不一样的；改回与默认一致就去掉记录，之后继续跟着成员。成员暂时不提供的模型记录留着。
  // 自动合成的路由单独存(autoModelShown)，自己建的存在路由上；空的一份保存时去掉。
  const setModelShown = (model: string, shown: boolean, memberShown: boolean) => save((latest) => {
    const current = route.auto
      ? latest.autoModelShown?.[route.id] ?? {}
      : (latest.sourceRoutes ?? []).find((item) => item.id === route.id)?.modelShown ?? {};
    const next = {
      ...Object.fromEntries(Object.entries(current).filter(([key]) => key !== model)),
      ...(shown === memberShown ? {} : { [model]: shown }),
    };
    return route.auto
      ? { ...latest, autoModelShown: { ...(latest.autoModelShown ?? {}), [route.id]: next } }
      : { ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? { ...item, modelShown: next } : item)) };
  });
  const setExceptions = (next: ModelGroupException[]) => save((latest) => (route.auto
    ? { ...latest, autoExceptions: { ...(latest.autoExceptions ?? {}), [route.id]: next } }
    : { ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? { ...item, exceptions: next } : item)) }));
  // 成员的先后、权重、是否启用。自己建的路由直接改它的成员；自动合好的路由成员是谁仍跟着连接走，
  // 用户调的这三样单独存(autoSources)，下次合成时按它排。
  const setSources = (change: (sources: ModelGroupSource[]) => ModelGroupSource[]) => save((latest) => {
    const current = (latest.sourceRoutes ?? []).find((item) => item.id === route.id)?.sources ?? route.sources;
    if (!route.auto) {
      return { ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? { ...item, sources: change(item.sources) } : item)) };
    }
    // 自动合成的路由：此刻没连上的成员(电脑离线、分享暂停)不在列表里，但用户给它排的位置、权重、暂停要留着，
    // 重新连上时回到原来的设置(model-groups.md §3.5)。
    const next = change(current);
    const shown = new Set(next.map(optionKey));
    const away = (latest.autoSources?.[route.id] ?? []).filter((item) => !shown.has(optionKey(item)));
    return { ...latest, autoSources: { ...(latest.autoSources ?? {}), [route.id]: [...next, ...away] } };
  });
  const patchSource = (key: string, patch: (source: ModelGroupSource) => ModelGroupSource) =>
    setSources((sources) => sources.map((item) => (optionKey(item) === key ? patch(item) : item)));
  // 拆成单个账号的成员一时读不到账号(账号池还没读回来、账号已移除)时，退回它所属的整个供应商那一项。
  const optionOf = (source: ModelGroupSource) => options.find((item) => item.key === optionKey(source))
    ?? (source.accountId ? options.find((item) => item.key === optionKey({ providerId: source.providerId })) : undefined);
  const sourceLabel = (source: ModelGroupSource) => optionOf(source)?.label ?? source.providerId;
  const moveSource = (key: string, delta: number) => setSources((sources) => {
    const index = sources.findIndex((item) => optionKey(item) === key);
    const to = index + delta;
    if (index < 0 || to < 0 || to >= sources.length) return sources;
    const next = [...sources];
    const [item] = next.splice(index, 1);
    next.splice(to, 0, item!);
    return next;
  });
  const hasSources = route.sources.length > 0;
  return (
    <SettingsPageScope>
      <div data-testid="model-groups-source-route" data-source-route={route.id} className="flex min-w-0 flex-col">
        <SettingsPageHeader
          title={route.auto ? route.name : (
            <EditableRouteTitle
              key={route.id}
              value={route.name}
              label={t('modelGroups.settings.name')}
              hint={t('modelGroups.settings.nameHint')}
              onCommit={(name) => patchOwn((current) => ({ ...current, name }))}
            />
          )}
          description={route.auto && !route.hidden ? t('modelGroups.sources.note') : undefined}
          action={!route.auto && onSwitchToModel && hasSources ? (
            <RouteTypeSelect
              value="provider"
              disabled={switchingKind}
              onSelect={(next, fromKeyboard) => { if (next === 'model') onSwitchToModel(fromKeyboard); }}
            />
          ) : undefined}
          onBack={onBack}
          backLabel={t('modelGroups.settings.back')}
        />
        {route.auto && (
          <SettingsSection className="mt-6">
            <SettingsCard>
              <SettingsRow
                title={t('modelGroups.auto.show')}
                hint={route.hidden ? t('modelGroups.auto.hiddenHint') : undefined}
                wrap
                trailing={<Switch data-settings-search-action="Shows or hides an automatic route in the model picker" checked={!route.hidden} aria-label={t('modelGroups.auto.show')} onCheckedChange={(shown) => setHidden(!shown)} />}
              />
            </SettingsCard>
          </SettingsSection>
        )}
        {(!route.auto || !route.hidden) && <div className="mt-6 flex min-w-0 flex-col gap-9">
          {!route.auto && onSwitchToModel && !hasSources && (
            <RouteTypeSection
              value="provider"
              disabled={switchingKind}
              focusSelected={focusType}
              onSelect={(next, fromKeyboard) => { if (next === 'model') onSwitchToModel(fromKeyboard); }}
            />
          )}
          <SettingsSection>
            <SettingsCard>
              <SettingsRow
                title={t('modelGroups.settings.pick')}
                hint={t(`modelGroups.strategy.${route.strategy}.hint`)}
                wrap
                trailing={<StrategySelect label={t('modelGroups.settings.pick')} value={route.strategy}
                  strategies={MODEL_GROUP_STRATEGIES} onChange={setStrategy} />}
              />
              {/* 与其他路由同一个开关(model-groups.md §4.5)：正在用的成员出问题时自动换到下一个能用的成员。 */}
              <SettingsRow
                title={t('modelGroups.settings.autoSwitch.title')}
                hint={t('modelGroups.settings.autoSwitch.hint')}
                wrap
                trailing={<Switch data-settings-search-action="Turns automatic switching to the next source on or off for this route" checked={modelGroupAutoSwitchOn(route)} aria-label={t('modelGroups.settings.autoSwitch.title')} onCheckedChange={setAutoSwitch} />}
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection
            title={t('modelGroups.settings.sources')}
            description={route.strategy === 'weighted'
              ? `${t('modelGroups.sources.models', { count: models })} · ${t('modelGroups.settings.weightHint')}`
              : route.strategy === 'expiring'
                ? `${t('modelGroups.sources.models', { count: models })} · ${t('modelGroups.settings.tierHint')}`
                : t('modelGroups.sources.models', { count: models })}
          >
            <SettingsCard>
              <SortableSettingsRows<ModelGroupSource>
                items={route.sources}
                getId={optionKey}
                nameOf={sourceLabel}
                onReorder={(keys) => setSources((sources) => orderByKeys(sources, optionKey, keys))}
                onMove={moveSource}
                renderRow={(source, index, handle) => {
                const key = optionKey(source);
                const option = optionOf(source);
                const label = sourceLabel(source);
                const rowTitle = option?.displayTitle ?? label;
                const showContainer = Boolean(
                  option?.displayContainer
                  && option.displayContainer !== rowTitle
                  && !sameSubscriptionBrand(option.displayContainer, route.name),
                );
                const rowDetailHint = [
                  showContainer ? option?.displayContainer : null,
                  option?.displayDetail,
                ].filter(Boolean).join(' · ') || null;
                const reason = !source.off && wholeSourceStatus(options, source, t, localProvidersLoaded);
                // 与按模型排的路由里来源那一行同一套：拖动手柄与序号、(按权重时)权重、(自己建的)移出、启用开关。
                // 所有真实来源（本机单账号、本机多账号拆平后的每个账号、其他电脑、分享来源）一律平铺在这一张卡片里，
                // 逐个可控开关与先后，绝不嵌套第二层自动选路。
                const local = option && !source.agentDeviceId ? option : undefined;
                const localGroup = local?.provider ? localGroups[local.provider.id] : undefined;
                const tierSource = {
                  agentKind: option?.pluginEngine ? 'acp' as const : undefined,
                  providerId: source.providerId,
                  agentDeviceId: source.agentDeviceId,
                  provider: option?.provider,
                  accountPayAsYouGo: option?.accountPayAsYouGo,
                };
                const engineTiers = option?.provider?.agents.map((agent) => defaultModelGroupSourceTier({
                  ...tierSource,
                  agentKind: agent === 'claude-code' ? 'cc' : agent,
                })) ?? [];
                const firstTier = engineTiers[0];
                const defaultTier = engineTiers.every((tier) => tier === firstTier)
                  ? firstTier ?? defaultModelGroupSourceTier(tierSource)
                  : undefined;
                // 只并同名模型的来源(别家的插件引擎，如 Antigravity)：写明这条路由只用它的哪几个模型，多了只写个数。
                const sameModels = source.sameModelsOnly
                  ? everyModel.filter((child) => child.candidates.some((candidate) => optionKey(candidate) === key)).map((child) => child.name)
                  : null;
                const sameHint = !sameModels ? null
                  : sameModels.length > 0 && sameModels.length <= 3
                    ? t('modelGroups.sources.sameModelsNamed', { models: sameModels.join(t('commonUi.listSeparator')) })
                    : t('modelGroups.sources.sameModelsCount', { count: sameModels.length });
                // 本机成员是几台电脑合成的组、或自己还有几个账号没拆开(插件引擎)时，名字下面写一句现状；怎么分去它的供应商页里
                // 设置(点名字过去)。已经拆成单个账号的成员(source.accountId)自己就是一个账号，不再写账号那一句。
                return (
                  <AllocationSummary providerId={source.providerId} group={source.accountId ? undefined : localGroup}
                    pooled={!source.accountId && (local?.provider ? mayHaveAccounts(local.provider) : !!local?.pluginEngine?.accounts)}>
                  {(summary) => (
                  <SettingsRow
                    media
                    data-source-route-member={index}
                    data-source-route-provider={!source.agentDeviceId ? source.providerId : undefined}
                    {...(source.agentDeviceId ? {} : { 'data-route-provider': source.providerId })}
                    lead={
                      <span className="flex items-center gap-3">
                        <OrderLead handle={handle} index={index} />
                        {option ? <ProviderLead provider={option.provider} pluginEngine={option.pluginEngine} /> : <SettingsRowIcon><Sparkles size={16} aria-hidden /></SettingsRowIcon>}
                      </span>
                    }
                    title={<ProviderLink source={source} name={rowTitle} ariaName={label} />}
                    // 点名了账号的来源只认这个账号自己：账号暂停或移除后退回整个供应商那一项只是为了有名字可写，不算它能用。
                    hint={sourceRowHint([rowDetailHint, sameHint, summary].filter(Boolean).join(' · '), reason)}
                    {...(source.sameModelsOnly ? { 'data-source-route-same-models': sameModels?.length ?? 0 } : {})}
                    className={sourceRowClassName(source.off, !!reason)}
                    trailing={
                      <span className="flex shrink-0 items-center gap-1">
                        {route.strategy === 'expiring' && (
                          <span className="mr-2 flex items-center" data-model-group-source-tier={source.tier ?? defaultTier ?? 'follow'}>
                            <TierSelect
                              value={source.tier}
                              defaultTier={defaultTier}
                              label={t('modelGroups.settings.tierAria', { name: label })}
                              onChange={(tier) => void patchSource(key, (item) => {
                                const { tier: _tier, ...rest } = item;
                                void _tier;
                                return tier ? { ...rest, tier } : rest;
                              })}
                            />
                          </span>
                        )}
                        {route.strategy === 'weighted' && (
                          <span className="mr-2 flex items-center">
                            <WeightInput
                              key={`${key}:${modelGroupWeight(source.weight)}`}
                              value={modelGroupWeight(source.weight)}
                              label={t('modelGroups.settings.weightAria', { name: label })}
                              onCommit={(weight) => patchSource(key, (item) => {
                                const { weight: _weight, ...rest } = item;
                                void _weight;
                                return weight === 1 ? rest : { ...rest, weight };
                              })}
                            />
                          </span>
                        )}
                        {!route.auto && (
                          <RowIconButton label={t('modelGroups.sources.removeAria', { name: label })}
                            onClick={() => void setSources((sources) => sources.filter((item) => optionKey(item) !== key))}><X size={15} /></RowIconButton>
                        )}
                        <Switch
                          data-settings-search-action="Turns one source of this route on or off"
                          className="ml-2"
                          checked={!source.off}
                          aria-label={t('modelGroups.settings.useSource', { name: label })}
                          onCheckedChange={(on) => void patchSource(key, (item) => {
                            const { off: _off, ...rest } = item;
                            void _off;
                            return on ? rest : { ...rest, off: true };
                          })}
                        />
                      </span>
                    }
                  />
                  )}
                  </AllocationSummary>
                );
                }}
              />
              {route.sources.length === 0 && (
                <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.settings.sourcesEmptyMerged')}</SettingsBlock>
              )}
              {!route.auto && route.sources.length < MODEL_GROUP_LIMITS.candidates && (
                <WholeProviderAddRow options={options} taken={route.sources}
                  onAdd={(source) => patchOwn((current) => ({ ...current, sources: [...current.sources, source] }))} />
              )}
            </SettingsCard>
          </SettingsSection>
          {/* 这条路由下显示哪些模型：每个模型一个开关，默认跟着成员的显示开关(成员都没显示的默认关着，写明原因)；
              不显示的不再出现在选择器里。成员里停用的是另一回事：这条路由用不了，单独列在下面，不给开关。 */}
          {everyModel.some((item) => item.parent?.model) && (
            <SettingsSection title={t('modelGroups.sources.shownModels')} description={t('modelGroups.sources.shownModelsNote')}>
              <SettingsCard>
                {everyModel.flatMap((item) => {
                  const model = item.parent?.model;
                  if (!model) return [];
                  const memberShown = membersShow(item);
                  const shown = sourceRouteModelShown(route, item, memberShown);
                  return [
                    <SettingsRow
                      key={item.id}
                      data-source-route-model={model}
                      title={item.name}
                      data-member-hidden={memberShown ? undefined : ''}
                      hint={[
                        t('modelGroups.sourceCount', { count: item.candidates.filter((candidate) => !candidate.off).length }),
                        ...(memberShown ? [] : [t('modelGroups.sources.memberHidden')]),
                      ].join(' · ')}
                      className={cn(!shown && '[&>span:first-child]:opacity-60')}
                      trailing={
                        <Switch
                          data-settings-search-action="Shows or hides one model under this provider route in the model picker"
                          checked={shown}
                          aria-label={t('modelGroups.sources.showModel', { name: item.name })}
                          onCheckedChange={(on) => void setModelShown(model, on, memberShown)}
                        />
                      }
                    />,
                  ];
                })}
              </SettingsCard>
            </SettingsSection>
          )}
          {!!route.stoppedModels?.length && (
            <SettingsSection title={t('modelGroups.sources.stoppedModels')} description={t('modelGroups.sources.stoppedModelsNote')}>
              <SettingsCard>
                {route.stoppedModels.map((item) => (
                  <SettingsRow
                    key={item.model}
                    data-source-route-stopped-model={item.model}
                    title={item.name}
                    tag={t('modelGroups.sources.stoppedTag')}
                    className="[&>span:first-child]:opacity-60"
                  />
                ))}
              </SettingsCard>
            </SettingsSection>
          )}
          {/* 例外与「试一下」：与按模型排的路由同一块(2026-11-26 补上)。例外对展开出来的每个模型都生效；
              时段例外只能改走自己排的路由。 */}
          <ModelGroupRouteExceptions
            key={`exceptions:${route.id}`}
            route={{ id: route.id, name: route.name, strategy: route.strategy, candidates: [], ...(route.exceptions ? { exceptions: route.exceptions } : {}) }}
            routes={config.routes.filter((item) => !item.parent)}
            onChange={(next) => setExceptions(next)}
          />
          <ModelGroupRoutePreview key={`try:${route.id}`} resetKey={JSON.stringify(route)} routes={expanded} nameCandidates={expandedCandidates} />
          {!route.auto && (
            <SettingsSection>
              <SettingsCard>
                <SettingsRow danger title={t('modelGroups.settings.deleteRoute')} onClick={() => void remove()} />
              </SettingsCard>
            </SettingsSection>
          )}
        </div>}
      </div>
    </SettingsPageScope>
  );
}

/**
 * 其他地方用的模型：Subagent、辅助模型与每位伙伴的模型都直接在这一页改(OtherModelSettings)，不再是跳去别处的入口。
 * 伙伴的模型编辑器带路由，需要在路由里渲染。
 */
export function ModelSettingsElsewhere({ onOpenBuddyDevice }: { onOpenBuddyDevice?(deviceId: string): void }) {
  const routed = useInRouterContext();
  return routed ? (
    <Suspense fallback={null}>
      <OtherModelSettings {...(onOpenBuddyDevice ? { onOpenBuddyDevice } : {})} />
    </Suspense>
  ) : null;
}
