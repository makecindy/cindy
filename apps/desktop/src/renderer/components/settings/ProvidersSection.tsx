import type { ProviderErrorCode } from '../../../shared/providerErrors';
import { Select } from '@/components/ui/select';
import { duplicateSubscriptionProviders, listedSourceFolds } from '@cindy/model-providers';
import { isProviderConnectionIcon, isProviderLogoKind } from '@cindy/model-providers/branding';
import { useSettingsSubpageBack } from './useSettingsEscape';
import { useRoutingReturn } from './useRoutingReturn';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { hasSmartRoutes } from '@/features/model-groups/modelGroupsClient';
import { providersSettings } from './ProvidersSection.settings-search';
import {
  BorrowedProviderModels,
  borrowedProviderModelCount,
  ProviderOwnComputersStatus,
  ProviderRunLocationSubtitle,
} from './ProviderRunLocationRow';
import { providerSpeechSetup, providerRealtimeSetup } from '../../../shared/speechProviderSetup';
import { SubscriptionFastSetting } from '@/features/provider-share/SubscriptionFastSetting';
import { CodexResetCredits } from '../status/CodexResetCredits';
import { providerUsageReaderSource } from '../new-chat/useProviderWeeklyQuota';
/**
 * ProvidersSection —— 设置 → 模型供应商页(2026-07 重构:双栏管理)。
 *
 * 布局:一张卡片内左右双栏 ——
 *   - 左栏:可拖动排序的扁平供应商列表;除 Cindy AI 外,供应商只在
 *     「已连接 / 已添加」后出现;底部「＋ 添加供应商」打开三步向导。未连接的内置
 *     渠道不再常驻占行 —— 入口在向导目录里,另有「检测建议」组:本机装了
 *     Claude Code / Codex CLI 时置一条建议行,点击直达该渠道的授权步。
 *   - 右栏:选中供应商的详情 = 鉴权头部(复用既有各 Row 的连接/断开/授权逻辑,
 *     **不发明新的连接 IPC**)+ 统一模型可见性列表(UnifiedModelList:并集 +
 *     单开关选推荐引擎，高级设置逐引擎调整,见该组件头注释)。
 *
 * 鉴权通道(与重构前一致):
 *   - Anthropic: maker.claudeOAuth*;OpenAI: useCodexAuth();xAI: maker.xaiOAuth*。
 *   - XD 网关: 凭据由 model-access 自动下发(useModelAccessStatus;无手填入口)。
 *   - 自定义供应商: CRUD IPC + safeStorage 密钥;「刷新模型」= 读回密钥后走
 *     fetchProviderModels,additions-only 合并进配置(与 OAuth 动态发现同语义)。
 */

import { Activity, createContext, useContext, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useProvidersPageSource, type ProvidersPageSourceApi } from './providersPageSource';
import {
  ArrowLeft,
  Copy,
  Gift,
  GripVertical,
  KeyRound,
  LogOut,
  ChevronRight,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { withSubscriptionDisplayModels } from '@/lib/localCatalogSnapshot';
import { LocalModelCatalogNotice } from '@/components/new-chat/LocalModelCatalogNotice';
import { isChatGptConnectionConnected } from '@/hooks/useCodexAuth';
import { codexRecoveryActionKey, codexRecoveryDescriptionKey } from '@/hooks/codexAuthRecovery';
import { extractIpcError } from '@/utils/ipcError';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useSignInToCindy } from '@/hooks/useSignInToCindy';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import {
  appendDiscoveredCustomProviderModels,
  customProviderPartialSaveMessage,
  findWithdrawnCustomProviderModels,
  providerViewToCustomProviderConfig,
} from '@/lib/customProviders';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { WithdrawnModelsDialog, type WithdrawnModelsReview } from './WithdrawnModelsDialog';
import { createLogger } from '@/lib/logger';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { providerMonogram } from '@/lib/providerModels';
import { clearGlmFlashDiscovery, hasGlmFlashDiscovery, GLM_REALTIME_FLASH, isGlmApiBase, isGlmPresetRoute } from '../../../shared/glmRealtimeDiscovery';
import { isBuiltinApiKeyProviderId } from '../../../shared/providerSecrets';
import type {
  CustomProviderUpdateOptions,
  CustomProviderUpdateResult,
} from '../../../shared/customProviderUpdate';

import {
  customProviderSubtitleForDisplay,
  providerSubtitleForDisplay,
} from '@/lib/providerSubtitle';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { BILLING_CURRENCY, formatBillingAmount } from '@/features/billing/money';
import { canAccessBillingSettings } from './billingVisibility';
import { resolveXdAssetModuleState } from './providerAssetModule';
import { OpenSmartRoutingContext } from './RouteStrategyControl';
import { SubscriptionAccountsSection, SubscriptionPoolViewCache } from './SubscriptionAccountsSection';
import { OpenAiAccountGroupSection } from './OpenAiAccountGroupSection';
import { MergeProviderButton } from './SubscriptionPlacement';
import { openAiAccountGroupKind } from '../../../shared/openAiAccountGroup';
import { subscriptionAccountErrorKey } from './subscriptionAccountErrors';
import { placementErrorKey } from './SubscriptionPlacement';
import { isSubscriptionProvider, type SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import type { SubscriptionProvider } from '../../../shared/subscriptionAccounts';
import { ProviderAccountUsageModule } from './ProviderAccountUsageModule';
import { QuotaHoverCard } from '../status/QuotaHoverCard';
import type { WizardEntry } from './AddProviderWizard';
import type { DetectedProviderDraft } from '../../../shared/providerDetection';
import { OllamaProviderDetail } from './OllamaProviderDetail';
import {
  OwnRemoteProviderDetail,
  OwnRemoteProviderRows,
  type OwnRemoteProvider,
} from './OwnRemoteProviders';
import {
  OwnRemotePluginEngineDetail,
  OwnRemotePluginEngineRows,
  type OwnRemotePluginEngine,
} from './OwnRemotePluginEngines';
import { LlamaCppProviderDetail } from './LlamaCppProviderDetail';
import {
  PluginEngineProviderDetail,
  PluginEngineProviderRows,
  pluginEngineRailGroup,
} from './PluginEngineProviders';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../shared/llamaCpp';
import {
  isLocalRuntimeBetaProviderId,
  MANAGED_LMSTUDIO_PROVIDER_ID,
  MANAGED_OLLAMA_PROVIDER_ID,
} from '../../../shared/localModelRuntime';
import { ProviderListEntry } from './ProviderListEntry';
import { useProviderTaskHeader, type ProviderTaskUsage } from './ProviderTasksInUse';
import { providerTaskKey, type ProviderTaskRouteIndex } from './providerTaskRows';
import { ProviderAccountHeader, ConnectedPill, PROVIDER_PANE_HEADER_HEIGHT } from './ProviderAccountHeader';
import { OAuthBrowserLink, OAuthDeviceCodeCard } from './OAuthDeviceCodeCard';
import { ProviderImportDialog, ProviderImportBatchDialog, ProviderImportFileButton } from './ProviderImportDialog';
import { ProviderAppearanceDialog } from './ProviderAppearanceDialog';
import { SettingsTextInput } from './SettingsTextInput';
import { buildUnionRows, UnifiedModelList } from './UnifiedModelList';
import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { CindyMark } from '@/components/icons/CindyMark';
import { CustomProviderIcon } from '@/components/icons/CustomProviderIcon';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import {
  PLUGIN_ENGINE_SETTINGS_PARAM,
  isPureHostRoutedPluginEngine,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../../shared/pluginEngines';
import { providerShareIdOfAgentDeviceId, PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../../shared/providerShare';
import { getCachedDeviceProviders } from '@/hooks/useDeviceProviders';
import { SortableList } from '@/components/sidebar/SortableList';
import { ProviderShareEntryButton } from '@/features/provider-share/ProviderShareEntryButton';
import { ProviderSharePasteButton } from '@/features/provider-share/ProviderSharePasteDialog';
import {
  ProviderShareReceivedCatalogRetry,
  ProviderShareReceivedDetail,
  ProviderShareReceivedRailGroup,
} from '@/features/provider-share/ProviderShareReceivedRail';
import {
  pendingRequestCountByProvider,
  providerShareGate,
} from '@/features/provider-share/providerShareFormat';
import {
  PROVIDER_SHARE_MANAGE_PARAM,
  PROVIDER_SHARE_RECEIVED_PARAM,
} from '@/features/provider-share/providerShareNavigation';

import { localCliDisplayName, type LocalCliDetection } from '../../../shared/localCliDetect';
import { isBuiltinRefreshableProviderId } from '../../../shared/providerModelRefresh';
import { SettingsPageHeader } from '@/components/ui/settings-rows';
import { LocalProviderImportButton } from './LocalProviderImportButton';
import { providerGroupDeviceCount } from '../../../shared/providerGroup';
import { applyProviderOrder } from '../../../shared/providerOrder';
import type { AgentKind, CustomProviderConfig, ProviderView } from '@cindy/model-providers';
import { isCustomRoutedProvider, isOrganizationManagedProvider, storedCustomProviderId } from '@cindy/model-providers';

// 「智能路由」那一页点开才加载(与它还是单独一个设置页时一样)：它带着关系图、路由编辑和选模型面板一大串代码，
// 跟着模型供应商页一起加载的话，打开模型供应商页要先等这些代码，「加载中」会多停一两秒。
const loadModelGroupsSection = () => import('./ModelGroupsSection');
const ModelGroupsSection = lazy(() => loadModelGroupsSection().then(module => ({ default: module.ModelGroupsSection })));
// 智能路由页下方的 Subagent、辅助模型、伙伴几块(ModelGroupsAutoRoutes 里按需加载的同一个模块)。
const loadOtherModelSettings = () => import('./OtherModelSettings');

// 点了按钮才出现的几块(添加供应商向导、连接弹窗、语音模型弹窗、分享管理页)用到时再加载：它们和各自依赖的代码加起来
// 比页面本身还大，跟着页面一起加载时，第一次打开要先等它们(2026-11-25 实测占第一次打开耗时的大头)。
// 页面画出来之后趁空闲把它们预先取回(preloadProviderDialogs)，所以点按钮时通常已经在了。
const loadAddProviderWizard = () => import('./AddProviderWizard');
const loadProviderConnectionDialog = () => import('./ProviderConnectionDialog');
const loadAddSpeechModelsDialog = () => import('./AddSpeechModelsDialog');
const loadProviderShareManagePage = () => import('@/features/provider-share/ProviderShareManagePage');
const AddProviderWizard = lazy(() => loadAddProviderWizard().then(module => ({ default: module.AddProviderWizard })));
const ProviderConnectionDialog = lazy(() => loadProviderConnectionDialog().then(module => ({ default: module.ProviderConnectionDialog })));
const AddSpeechModelsDialog = lazy(() => loadAddSpeechModelsDialog().then(module => ({ default: module.AddSpeechModelsDialog })));
const ProviderShareManagePage = lazy(() => loadProviderShareManagePage().then(module => ({ default: module.ProviderShareManagePage })));
function preloadProviderDialogs(): void {
  // 智能路由页也一起预取：第一次点开时右栏不再先闪一下「加载中」、下面几块不再一块块冒出来(2026-11-26 排查)。
  for (const load of [loadModelGroupsSection, loadOtherModelSettings, loadAddProviderWizard, loadProviderConnectionDialog, loadAddSpeechModelsDialog, loadProviderShareManagePage]) {
    // 取不回来不要紧：真要用时 lazy 会再取一次并走它自己的错误处理。
    void load().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function providerHasModels(provider: ProviderView): boolean {
  // 专属媒体清单(imageModels/videoModels/embeddingModels)也算「有模型」:XD 动态
  // 对话目录不可用时内置的图像/视频/向量模型仍可用且可被停用管理,
  // UnifiedModelList 的 buildUnionRows 会为它们合成能力行 —— 只看 models[agent]
  // 会让整个列表不渲染(PR #744 review 第十五轮;向量补入见 PR #1707 review)。
  return (
    provider.agents.some((a) => (provider.models[a]?.length ?? 0) > 0) ||
    (provider.imageModels?.length ?? 0) > 0 ||
    (provider.videoModels?.length ?? 0) > 0 ||
    (provider.audioModels?.length ?? 0) > 0 ||
    (provider.evaluationModels?.length ?? 0) > 0 ||
    (provider.embeddingModels?.length ?? 0) > 0
  );
}

/**
 * 写供应商级停用 override(model-disable-store)。成功后由 main 广播
 * PROVIDER_CHANGED 驱动快照刷新,这里不 refetch;失败走统一错误提示。
 */
function writeProviderDisabled(pageApi: ProvidersPageSourceApi, providerId: string, disabled: boolean, errorText: string): void {
  void pageApi.maker
    .setModelDisable({ kind: 'provider', providerId, disabled })
    .catch(() => toast.error(errorText));
}

/**
 * 写供应商级「在模型选择器中隐藏」(model-disable-store 的 hiddenProviders)。只改陈列:
 * 已在用它的任务、辅助模型链和后台功能照常调用;刷新同样由 PROVIDER_CHANGED 驱动。
 */
function writeProviderHidden(pageApi: ProvidersPageSourceApi, providerId: string, hidden: boolean, errorText: string): void {
  void pageApi.maker
    .setModelDisable({ kind: 'provider-hidden', providerId, hidden })
    .catch(() => toast.error(errorText));
}

/**
 * 「允许被远程调用」(供应商级远程 Agent 授权)与「远程与分享」入口合成的一行。默认关闭。能力逐级开启(产品规则
 * docs/product-rules/provider-sharing.md §3)：允许远程控制 → 允许被远程调用 → 分享。
 * 前两级任一未开启时整行仍显示，但开关不可用，并说明先开启哪一级。
 * 成功后 main 广播 PROVIDER_CHANGED 刷新快照。
 *
 * 供应商组不另占一行(2026-10-11 用户反馈详情太长)：组的状态写在开关左侧的入口按钮上，组设置在入口进去的
 * 「远程与分享」页。组状态取本机组设置快照，第一次读完之前整行不出现，免得先显示「没有组」再跳成组。
 */
function RemoteProviderAccessRow({
  provider,
  remoteControlEnabled,
  pendingShareRequests,
  onManageShare,
  poolName,
}: {
  provider: ProviderView;
  remoteControlEnabled: boolean;
  pendingShareRequests: number;
  onManageShare: () => void;
  /** Set for a connection merged into an account pool: its switch follows that pool and is changed there. */
  poolName?: string;
}) {
  const { api: pageApi, hooks: pageHooks } = useProvidersPageSource();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const localGroups = pageHooks.useLocalProviderGroupsState();
  const [enabled, setEnabled] = useState(provider.remoteInvocationEnabled === true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setEnabled(provider.remoteInvocationEnabled === true);
  }, [provider.remoteInvocationEnabled]);
  if (!localGroups.ready) return null;
  const group = localGroups.groups[provider.id] ?? null;
  const gate = providerShareGate({ remoteControlEnabled, invocationEnabled: enabled });
  return (
    <div
      id={providersSettings.sharing.targetId}
      data-testid="provider-remote-access"
      data-share-gate={gate}
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-5 py-3"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <div className="flex min-w-[min(100%,240px)] flex-1 flex-col gap-1">
        <span className="text-13 font-medium text-[var(--text-primary)]">
          {t('settings.providers.detail.remoteAccess.label')}
        </span>
        <span className="text-12 leading-[1.4] text-[var(--text-tertiary)]">
          {poolName !== undefined && gate !== 'remote-off' ? (
            t('settings.providers.detail.remoteAccess.followsPool', { pool: poolName })
          ) : gate === 'remote-off' ? (
            <>
              {t('providerShare.entry.remoteControlOff')}{' '}
              <button data-setting-id={providersSettings.sharing.id}
                type="button"
                onClick={() => navigate('/settings?tab=remote-control')}
                className="text-[var(--text-secondary)] underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                {t('providerShare.entry.openRemoteControl')}
              </button>
            </>
          ) : gate === 'invocation-off' ? (
            t('providerShare.entry.descriptionOff')
          ) : group ? (
            // 有组时 Agent 由组选一台运行，不再是「在这台电脑上运行」。
            t('settings.providers.detail.remoteAccess.descriptionGroup')
          ) : (
            t('settings.providers.detail.remoteAccess.description')
          )}
        </span>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        <ProviderShareEntryButton
          groupSize={group ? providerGroupDeviceCount(group.members) : null}
          pendingCount={pendingShareRequests}
          onOpen={onManageShare}
        />
        <Switch data-setting-id={providersSettings.sharing.id}
          checked={enabled}
          disabled={busy || !remoteControlEnabled || poolName !== undefined}
          aria-label={t('settings.providers.detail.remoteAccess.ariaLabel')}
          onCheckedChange={(next) => {
            const previous = enabled;
            setEnabled(next);
            setBusy(true);
            void pageApi.maker
              .setProviderRemoteAccess({ providerId: provider.id, enabled: next })
              .catch(() => {
                setEnabled(previous);
                toast.error(t('settings.providers.detail.remoteAccess.writeFailed'));
              })
              .finally(() => setBusy(false));
          }}
        />
      </div>
    </div>
  );
}

/** 供应商行图标(内置品牌 mark / 首字母 monogram)。 */
function providerIcon(p: ProviderView, size: number): ReactNode {
  return (
    <CustomProviderIcon svg={p.customIcon} size={size}>
      {isProviderLogoKind(p.logoKind) || hasProviderLogo(p.id, p.routing) ? (
        <ProviderLogoMark providerId={p.id} routing={p.routing} logoKind={p.logoKind} size={size} />
      ) : (
        <span className="text-15 font-medium leading-none">{providerMonogram(p.name)}</span>
      )}
    </CustomProviderIcon>
  );
}

// ---------------------------------------------------------------------------
// 通用小件(与重构前一致)
// ---------------------------------------------------------------------------

/** OpenAI OAuth 仍可恢复但需要用户重新连接；使用中性 chip，避免表现成全局故障。 */
function ReconnectRequiredPill() {
  const { t } = useTranslation();
  return (
    <span
      className="flex h-[22px] shrink-0 select-none items-center gap-1 rounded-full px-2.5 text-11 font-medium"
      style={{
        backgroundColor: 'var(--settings-btn-secondary-bg)',
        color: 'var(--settings-section-desc)',
      }}
    >
      <RefreshCw size={11} />
      {t('settings.providers.openai.reconnectRequired')}
    </span>
  );
}

function PillButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button data-settings-search-action="Open the labeled provider setup or account action" variant="secondary" size="md" onClick={onClick} disabled={disabled}>
      {label}
    </Button>
  );
}

/**
 * 黑 CTA pill（DESIGN §4 button/cta）—— 一屏最多一颗，用于「在 Cindy 内花钱」这类
 * 主动作。`lg` 是 brand-scale 表面（登录引导空态）用的尺码，`md` 与 PillButton 同高，
 * 用于卡片内与次级动作并排的场合。
 */
function CtaPillButton({
  label,
  onClick,
  size = 'md',
  className,
}: {
  label: string;
  onClick: () => void;
  size?: 'md' | 'lg';
  className?: string;
}) {
  return (
    <Button data-settings-search-action="Open the labeled provider setup or account action" variant="cta" size={size} onClick={onClick} className={className}>
      {label}
    </Button>
  );
}

function CustomTag({ label }: { label: string }) {
  return <Badge tone="outline">{label}</Badge>;
}

function BetaTag({ label }: { label: string }) {
  return <Badge tone="outline" size="xs" className="bg-[var(--settings-badge-bg)]">{label}</Badge>;
}

// ---------------------------------------------------------------------------
// 详情头部 —— avatar + 标题(+计数/订阅/自定义 tag)/副标题 + 右侧鉴权操作区。
// (重构前的 ProviderCell 去掉展开逻辑;模型列表由详情容器统一渲染。)
// ---------------------------------------------------------------------------

const withdrawnLog = createLogger('ProvidersWithdrawnModels');
/** A withdrawn-model review belongs to the account snapshot that produced it. */
type WithdrawnModelsOwnedReview = WithdrawnModelsReview & {
  dataOwnerId: string | null;
  ownerGeneration: number | null;
};

type ProviderOwnerScope = { dataOwnerId: string | null; ownerGeneration: number };
function supportsBuiltinConnectionManagement(provider: ProviderView): boolean {
  return (
    provider.source === 'builtin' &&
    provider.id !== 'xd' &&
    // A provider created for subscription accounts is managed through its accounts (2026-11-13).
    !provider.subscriptionPool &&
    (['openai', 'anthropic', 'xai'].includes(provider.id) ||
      (provider.auth.method === 'oauth' && !!provider.auth.oauth) ||
      (provider.auth.method === 'apiKey' && isBuiltinApiKeyProviderId(provider.id)))
  );
}
/** Reuse the image Host restart confirmation for settings mutations that remove its source. */
function useProviderChangeConfirmation() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  return useCallback(
    async (
      change: (options: CustomProviderUpdateOptions) => Promise<CustomProviderUpdateResult | void>,
    ) => {
      const result = await change({ source: 'manual-settings' });
      if (!result || result.ok) return true;
      if (
        !(await confirm({
          title: t('settings.providers.custom.imageGenerationReload.title'),
          description: t('settings.providers.custom.imageGenerationReload.description'),
          confirmText: t('settings.providers.custom.imageGenerationReload.interrupt'),
          cancelText: t('settings.providers.custom.imageGenerationReload.cancel'),
        }))
      )
        return false;
      const retry = await change({
        source: 'manual-settings',
        codexImageGenerationRestartPolicy: 'interrupt',
      });
      return !retry || retry.ok;
    },
    [confirm, t],
  );
}
async function disconnectProvider(
  pageApi: ProvidersPageSourceApi,
  provider: ProviderView,
  scope: ProviderOwnerScope,
  options?: CustomProviderUpdateOptions,
): Promise<CustomProviderUpdateResult | void> {
  if (provider.source === 'builtin') {
    if (!supportsBuiltinConnectionManagement(provider))
      throw new Error('Provider connection management is unavailable');
    // Keep the entry available for reconnect, even when the original source was auto-detected.
    await pageApi.maker.setProviderPresentation({
      providerId: provider.id,
      action: 'restore',
      ...scope,
    });
    if (provider.id === 'openai') await pageApi.maker.auth.logout('codex', scope);
    else if (provider.id === 'anthropic') await pageApi.maker.claudeOAuthLogout(scope);
    else if (provider.id === 'xai') await pageApi.maker.xaiOAuthLogout(scope);
    else if (provider.auth.method === 'oauth')
      return pageApi.maker.providerOAuthLogout(provider.id, scope, options);
    else await pageApi.builtinApiKeyRemove(provider.id, scope);
  } else if (provider.auth.method === 'oauth') {
    return pageApi.maker.providerOAuthLogout(provider.id, scope, options);
  } else {
    return pageApi.maker.disconnectCustomProvider(provider.id, scope, options);
  }
}

function useProviderManagement(provider?: ProviderView) {
  const { api: pageApi, hooks: pageHooks, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const confirmProviderChange = useProviderChangeConfirmation();
  const { refetch, ownerGeneration } = pageHooks.useProviders();
  const { dataOwnerId } = getDataOwnerGeneration();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<(ProviderOwnerScope & { providerId: string }) | null>(null);
  const editor = editing && provider && editing.providerId === provider.id && editing.dataOwnerId === dataOwnerId && editing.ownerGeneration === ownerGeneration
    ? <ProviderAppearanceDialog key={provider.id} provider={provider} scope={editing} iconEditable={can('providerIcon')} onClose={() => setEditing(null)} />
    : null;
  const rename = async () => {
    if (!provider || busy) return;
    if (provider.source === 'user') {
      if (ownerGeneration !== null) setEditing({ dataOwnerId, ownerGeneration, providerId: provider.id });
      return;
    }
    try {
      const scope = await pageApi.maker.listProviders();
      let name = provider.name;
      if (
        !(await confirm({
          title: t('settings.providers.pill.rename'),
          content: (
            <LocalProviderNameInput
              initialName={name}
              onChange={(next) => {
                name = next;
              }}
            />
          ),
          confirmText: t('settings.providers.custom.save'),
          cancelText: t('settings.providers.custom.cancel'),
        }))
      )
        return;
      setBusy(true);
      await pageApi.maker.setProviderPresentation({
        providerId: provider.id,
        action: 'rename',
        name,
        dataOwnerId: scope.dataOwnerId,
        ownerGeneration: scope.ownerGeneration,
      });
      refetch();
    } catch {
      toast.error(t('settings.providers.custom.toast.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const resetName = async () => {
    if (!provider || busy || provider.source !== 'builtin' || !provider.customName) return;
    try {
      const scope = await pageApi.maker.listProviders();
      setBusy(true);
      await pageApi.maker.setProviderPresentation({
        providerId: provider.id,
        action: 'resetName',
        dataOwnerId: scope.dataOwnerId,
        ownerGeneration: scope.ownerGeneration,
      });
      refetch();
    } catch {
      toast.error(t('settings.providers.custom.toast.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const removeBuiltin = async () => {
    if (!provider || busy) return;
    try {
      const scope = await pageApi.maker.listProviders();
      if (
        !(await confirm({
          title: t('settings.providers.custom.deleteConfirm.title'),
          description: t('settings.providers.custom.deleteConfirm.description', {
            name: provider.name,
          }),
          confirmText: t('settings.providers.custom.deleteConfirm.confirm'),
          cancelText: t('settings.providers.custom.cancel'),
        }))
      )
        return;
      setBusy(true);
      if (!(await confirmProviderChange((options) => disconnectProvider(pageApi, provider, scope, options))))
        return;
      // Deleting the whole provider also revokes its legacy image API connection.
      // Keep this separate from disconnecting only the ChatGPT subscription.
      if (provider.id === 'openai') {
        await pageApi.builtinApiKeyRemove('openai-images', scope);
      }
      await pageApi.maker.setProviderPresentation({
        providerId: provider.id,
        action: 'remove',
        dataOwnerId: scope.dataOwnerId,
        ownerGeneration: scope.ownerGeneration,
      });
      toast.success(t('settings.providers.custom.toast.deleted'));
    } catch {
      toast.error(t('settings.providers.custom.toast.deleteFailed'));
    } finally {
      setBusy(false);
      refetch();
    }
  };
  return { busy, rename, resetName, removeBuiltin, editor };
}

function ManagedProviderHeader({
  provider,
  children,
}: {
  provider: ProviderView;
  children?: ReactNode;
}) {
  const { api: pageApi, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const alive = useRef(true);
  const byok = can('byok');
  const [state, setState] = useState<'ready' | 'pending' | 'unavailable'>(
    provider.agents.length ? 'ready' : 'pending',
  );
  useEffect(() => {
    if (!byok) return;
    let disposed = false;
    alive.current = true;
    const refresh = () =>
      void pageApi.modelAccess
        .getByokStatus()
        .then((status) => {
          if (!disposed) {
            setState(
              status.providers.find((item) => item.providerId === provider.id)?.state ??
                'unavailable',
            );
          }
        })
        .catch(() => undefined);
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => {
      disposed = true;
      alive.current = false;
      clearInterval(timer);
    };
  }, [provider.id, byok]);
  const refresh = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const status = await pageApi.modelAccess.retryByok();
      if (!alive.current) return;
      setState(
        status.providers.find((item) => item.providerId === provider.id)?.state ?? 'unavailable',
      );
      if (status.state === 'failed') toast.error(t('settings.providers.byok.refreshFailed'));
    } catch {
      if (alive.current) toast.error(t('settings.providers.byok.refreshFailed'));
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };
  return (
    <DetailHeader
      icon={providerIcon(provider, 18)}
      title={provider.name}
      subtitle={t('settings.providers.byok.managed')}
      provider={provider}
      status={
        state === 'ready'
          ? { kind: 'connected' }
          : { kind: 'neutral', label: t(`settings.providers.byok.${state}`) }
      }
      primaryAction={byok && can('byokRefresh') ? {
        label: t('settings.providers.byok.refresh'),
        onClick: () => void refresh(),
        disabled: busy,
      } : undefined}
    >
      {children}
    </DetailHeader>
  );
}

const ProviderTaskCatalogContext = createContext<{ usage: ProviderTaskUsage; catalog: readonly ProviderView[] } | null>(null);

function DetailHeader({
  children,
  icon,
  title,
  identityBadge,
  subtitle,
  status,
  primaryAction,
  editAction,
  deleteAction,
  provider,
  detail,
  badge,
  menuItems,
  menuFooter,
  assetModule,
}: {
  children?: ReactNode;
  icon: ReactNode;
  title: string;
  /** 供应商身份附加标签（如免费套餐）。 */
  identityBadge?: ReactNode;
  subtitle: string;
  status?: { kind: 'connected' | 'reconnect-required' | 'neutral'; label?: string };
  primaryAction?: { label: string; onClick: () => void; disabled?: boolean };
  editAction?: { label: string; onClick: () => void; disabled?: boolean };
  deleteAction?: { label: string; onClick: () => void };
  provider?: ProviderView;
  detail?: ReactNode;
  badge?: ReactNode;
  /** 供应商专属的低频动作，置于共用「···」菜单顶部（不另开第二个溢出菜单）。 */
  menuItems?: ReactNode;
  /** 菜单末尾的只读信息行（如脱敏 key），自带一条分隔线。 */
  menuFooter?: ReactNode;
  /**
   * 账户资产模块 —— 标题行下方的滚动内容槽位，用一条 1px 发丝线分隔（不做框中框，
   * 见 DESIGN §2 layer rule）。判定见 providerAssetModule.ts。
   */
  assetModule?: ReactNode;
}) {
  const { api: pageApi, hooks: pageHooks, can, target } = useProvidersPageSource();
  const { t } = useTranslation();
  // A sign-in the page's device runs for this provider takes the place of the header's own detail.
  const loginPrompt = pageHooks.useProviderLoginPrompt(provider?.id);
  const shownDetail = loginPrompt ?? detail;
  const taskContext = useContext(ProviderTaskCatalogContext);
  const taskHeader = useProviderTaskHeader(provider ? taskContext?.usage : undefined, { provider, providerCatalog: taskContext?.catalog });
  const management = useProviderManagement(provider);
  // Model execution can be remote while account management still belongs to this computer.
  const borrowing = pageHooks.useProviderBorrow(provider).borrowed !== null;
  const canRename = can('rename') && !!provider && provider.id !== 'xd' && !isOrganizationManagedProvider(provider);
  const resolvedDelete = !can('remove')
    ? undefined
    : deleteAction ??
      (provider && supportsBuiltinConnectionManagement(provider)
        ? {
            label: t('settings.providers.custom.deleteAria'),
            onClick: () => void management.removeBuiltin(),
          }
        : undefined);
  const showEdit = Boolean(editAction) && can('setup') && !provider?.auth.native;
  const showDisable = can('disable') && provider?.geminiImageSettingsConnectionId === undefined;
  // A source can withhold every menu action; an empty menu would still open as a blank popup.
  const hasMenuActions = canRename || showEdit || can('pickerHide') || showDisable
    || Boolean(menuItems) || Boolean(menuFooter) || Boolean(resolvedDelete);
  const subscription = pageHooks.useProviderSubscriptionCard(provider);
  // A created subscription provider reads usage per account in its account list instead.
  const resetEnabled = can('codexLimits') && Boolean(provider && providerUsageReaderSource({ ...provider, suspended: false }) === 'codex');
  const { snapshot: resetSnapshot, refresh: refreshResets } = pageHooks.useCodexRateLimits(resetEnabled, provider?.id ?? 'openai');
  const manualReset = pageHooks.useCodexRateLimitReset(resetSnapshot, refreshResets, provider?.id ?? 'openai');
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const hasDetail = Boolean(shownDetail);
  const detailWasOpen = useRef(false);
  useLayoutEffect(() => {
    // Returning from sharing reconnects layout effects without opening new authentication content.
    if (hasDetail && !detailWasOpen.current && detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
    detailWasOpen.current = hasDetail;
  }, [hasDetail]);
  const subscriptionProduct =
    provider?.access?.kind === 'subscription' ? provider.access.product : null;
  // 单 agent 供应商在头部统一说明(行级不再逐条标注,见 UnifiedModelList 头注释)。
  const singleAgentNote =
    provider && provider.agents.length === 1
      ? t('settings.providers.detail.singleAgentNote', {
          agent:
            provider.agents[0] === 'claude-code'
              ? 'Claude Code'
              : provider.agents[0] === 'pi'
                ? 'Pi'
                : 'Codex',
        })
      : null;

  // Account pool kind behind this provider: the built-in one, or (2026-11-13) a provider whose
  // accounts the host manages in that pool (created, or a legacy Codex connection with accounts).
  const subscriptionKind = !provider ? null
    : isSubscriptionProvider(provider.id) ? provider.id
      : provider.subscriptionAccountPool ?? provider.subscriptionPool ?? null;
  const subscriptionPool = subscriptionKind && provider ? provider.id : null;
  // A source without the account list (another device's page) keeps the provider's own usage card.
  const accountList = Boolean(subscriptionPool && subscriptionKind && can('subscriptionAccounts'));
  const openAiGroupKind = can('accountGroups') && provider && !provider.subscriptionPoolAlias ? openAiAccountGroupKind(provider) : undefined;
  const openAiGroup = pageHooks.useOpenAiAccountGroup(openAiGroupKind ? provider?.id : undefined);
  const dashboard =
    subscriptionKind === 'anthropic' || provider?.auth.native === 'claude'
      ? {
          label: t('settings.providers.usage.openClaudeUsage'),
          onOpen: () => void pageApi.openExternal('https://claude.ai/settings/usage'),
        }
      : provider?.id === 'xai' || provider?.auth.native === 'xai'
        ? {
            label: t('settings.providers.xai.asset.openUsage'),
            onOpen: () => void pageApi.openExternal('https://grok.com'),
          }
        : null;
  // The usage page is the provider's, not the default account's: pooled accounts show it once in their header.
  const cardDashboard = accountList ? null : dashboard;
  const usageCard = subscription ? (
    <QuotaHoverCard
      key={JSON.stringify([
        provider?.id,
        provider?.connected,
        provider?.subscriptionAccount?.source,
        provider?.subscriptionAccount?.identity,
        provider?.openAiAccount?.source,
        provider?.openAiAccount?.identity,
      ])}
      variant="embedded"
      hideIdentity={Boolean(subscriptionProduct)}
      account={subscription}
      dashboardLabel={cardDashboard?.label}
      onOpenDashboard={cardDashboard?.onOpen}
    >
      {resetEnabled ? (
        // The auto-use rule is saved on this computer; another device's page shows its credits only.
        <CodexResetCredits providerId={provider?.id} onChanged={target.kind === 'local' ? refreshResets : undefined} key={provider?.id} variant="embedded" snapshot={resetSnapshot} busy={manualReset.busy} canReset={manualReset.canReset} canRetry={manualReset.canRetry} onReset={(credit) => void manualReset.reset(credit)} />
      ) : null}
    </QuotaHoverCard>
  ) : null;

  return (
    <div ref={taskHeader.rootRef} className="flex min-h-0 flex-1 flex-col">
      <ProviderAccountHeader
        icon={provider && (isProviderConnectionIcon(provider.logoKind) || provider.customIcon) ? providerIcon(provider, 18) : icon}
        title={provider ? providerDisplayName(provider, t) : title}
        subtitle={provider && can('runLocation') ? (
          <ProviderRunLocationSubtitle
            provider={provider}
            subtitle={`${subtitle}${singleAgentNote ? ` · ${singleAgentNote}` : ''}`}
          />
        ) : `${subtitle}${singleAgentNote ? ` · ${singleAgentNote}` : ''}`}
        status={provider && can('otherDevices') ? <ProviderOwnComputersStatus provider={provider} /> : undefined}
        badges={<>
                {identityBadge}
                {subscriptionProduct && (
                  <CustomTag
                    label={
                      subscription?.planLabel
                        ? subscription.planLabel
                            .toLowerCase()
                            .startsWith(subscriptionProduct.toLowerCase())
                          ? subscription.planLabel
                          : `${subscriptionProduct} ${subscription.planLabel}`
                        : t('settings.providers.models.subscriptionProduct', {
                            product: subscriptionProduct,
                          })
                    }
                  />
                )}
                {provider?.suspended ? (
                  <CustomTag label={t('settings.providers.pill.suspended')} />
                ) : provider?.hidden ? (
                  <CustomTag label={t('settings.providers.pill.hidden')} />
                ) : null}
                {badge}
        </>}
        actions={<>
              {borrowing && (status || primaryAction) && (
                <span className="text-12 text-[var(--text-secondary)]">
                  {t('settings.providers.detail.runLocation.optionLocal')}
                </span>
              )}
              {status?.kind === 'connected' ? (
                <ConnectedPill />
              ) : status?.kind === 'reconnect-required' ? (
                <ReconnectRequiredPill />
              ) : status?.label ? (
                <span role="status" className="text-12 text-[var(--text-tertiary)]">
                  {status.label}
                </span>
              ) : null}
              {primaryAction && <PillButton {...primaryAction} />}
        </>}
        usageStatus={taskHeader.usageStatus}
        overflowMenu={(collapsed) => <>
            {/* 供应商级低频动作(停用/启用):所有供应商详情头统一入口。停用 = 保留凭证、
              整体不可路由(model-disable-store);恢复入口在菜单与下方的已停用条带都有。 */}
            {provider && (hasMenuActions || taskHeader.menuItem(collapsed)) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Tip text={t('settings.providers.detail.moreActionsAria')}>
                    <button data-provider-tasks-overflow-trigger data-settings-search-action="Open the provider action menu"
                      type="button"
                      aria-label={t('settings.providers.detail.moreActionsAria')}
                      className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)]"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      <MoreHorizontal size={18} />
                      {taskHeader.runningDot(collapsed)}
                    </button>
                  </Tip>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" onCloseAutoFocus={taskHeader.onCloseAutoFocus}>
                  {taskHeader.menuItem(collapsed)}
                  {canRename && (
                    <DropdownMenuItem
                      onClick={() => void management.rename()}
                      disabled={management.busy}
                    >
                      <Pencil size={18} className="mr-2.5" />
                      {t(provider.source === 'user' ? 'settings.providers.menu.appearance' : 'settings.providers.pill.rename')}
                    </DropdownMenuItem>
                  )}
                  {canRename && can('resetName') && provider.source === 'builtin' && provider.customName && (
                    <DropdownMenuItem
                      onClick={() => void management.resetName()}
                      disabled={management.busy}
                    >
                      <RotateCcw size={18} className="mr-2.5" />
                      {t('settings.providers.menu.resetName')}
                    </DropdownMenuItem>
                  )}
                  {showEdit && editAction && (
                    <DropdownMenuItem onClick={editAction.onClick} disabled={editAction.disabled}>
                      <Pencil size={18} className="mr-2.5" />
                      {editAction.label}
                    </DropdownMenuItem>
                  )}
                  {menuItems}
                  {/* 隐藏与停用是两件事,并排放才分得清:隐藏只让它不出现在模型选择器里,
                    停用是不再让任何新任务和后台功能用它。 */}
                  {can('pickerHide') && <DropdownMenuItem
                    onClick={() =>
                      writeProviderHidden(
                        pageApi,
                        provider.id,
                        !provider.hidden,
                        t('settings.providers.models.visibilityWriteFailed'),
                      )
                    }
                  >
                    {t(
                      provider.hidden
                        ? 'settings.providers.menu.showProvider'
                        : 'settings.providers.menu.hideProvider',
                    )}
                  </DropdownMenuItem>}
                  {showDisable && <DropdownMenuItem
                    onClick={() =>
                      writeProviderDisabled(
                        pageApi,
                        provider.id,
                        !provider.suspended,
                        t('settings.providers.models.accessWriteFailed'),
                      )
                    }
                  >
                    {t(
                      provider.suspended
                        ? 'settings.providers.menu.enableProvider'
                        : 'settings.providers.menu.disableProvider',
                    )}
                  </DropdownMenuItem>}
                  {menuFooter}
                  {resolvedDelete && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="danger" onClick={resolvedDelete.onClick} disabled={management.busy}>
                        <Trash2 size={18} className="mr-2.5" />
                        {resolvedDelete.label}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
        </>}
      />
      {management.editor}
      <div
        data-testid="provider-detail-scroll"
        ref={detailScrollRef}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain [&>*]:shrink-0"
      >
        {shownDetail && <div className="px-5 pb-4">{shownDetail}</div>}
        {provider?.subscriptionFastPolicy && can('modelSettings') && <div className="px-5 pb-4"><SubscriptionFastSetting key={provider.id} provider={provider} deviceId={target.kind === 'remote' ? target.deviceId : undefined} /></div>}
        {/* Pooled subscription accounts show the provider card in the default account's row. */}
        {accountList && subscriptionPool && subscriptionKind && (
          <SubscriptionAccountsSection
            key={subscriptionPool}
            providerId={subscriptionPool}
            kind={subscriptionKind}
            providerName={provider?.name}
            locationLabel={borrowing ? t('settings.providers.detail.runLocation.optionLocal') : undefined}
            defaultUsage={usageCard}
            dashboard={dashboard ?? undefined}
            expectAccounts={provider?.connected === true}
            openAiAccounts={openAiGroup.accounts}
          />
        )}
        {provider && openAiGroupKind && (openAiGroup.allocation || (!subscriptionPool && openAiGroupKind === 'apiKey')) && (
          <OpenAiAccountGroupSection key={`openai-account-group:${provider.id}`} providerId={provider.id} group={openAiGroup}
            settingsAnchor={!subscriptionPool} mergeAction={openAiGroupKind === 'apiKey' ? <MergeProviderButton kind={null} providerId={provider.id}
              providerName={provider.name} openAiAccounts={openAiGroup.accounts} onDone={openAiGroup.refresh} /> : undefined} />
        )}
        {assetModule ??
          (accountList ? null : usageCard ? (
            <div
              data-testid="provider-usage-module"
              className="border-t px-1 py-2"
              style={{ borderColor: 'var(--settings-theme-card-border)' }}
            >
              {usageCard}
            </div>
          ) : can('accountUsage') ? (
            <ProviderAccountUsageModule provider={provider} reader={pageApi.accountUsage} />
          ) : null)}
        {children}
      </div>
      {taskHeader.dialog}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Anthropic —— OAuth(Claude.ai 订阅),复用 maker.claudeOAuth*。
// ---------------------------------------------------------------------------

function NativeSubscriptionHeader({ provider, onChanged, children, providerId, onPoolConnectionChange }: {
  provider?: ProviderView; onChanged: () => void; children?: ReactNode; providerId: SubscriptionProvider;
  onPoolConnectionChange?: (connected: boolean | null) => void;
}) {
  const { api: pageApi, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [pool, setPool] = useState<SubscriptionPoolView>();
  const [readConnected, setConnected] = useState(provider?.connected === true);
  const [readUnknown, setReadUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const login = useRef<string | null>(null);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  // Without the account list (another device's page) the catalog's connection stands as read.
  const readsAccounts = can('subscriptionAccounts');
  useEffect(() => {
    if (!readsAccounts) return;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const view = await pageApi.subscriptionAccounts.command({ action: 'read', providerId });
        if (request !== revision) return;
        const connected = view.accounts.some(account => account.status === 'ready' || account.status === 'limited');
        // Accounts that could not be read are unknown, not signed out (2026-11-18): offering
        // sign-in here made a network problem look like a lost login.
        const unknown = !connected && view.accounts.some(account => account.status === 'unavailable');
        setPool(view);
        setConnected(connected);
        setReadUnknown(unknown);
        onPoolConnectionChange?.(view.configured && !unknown ? connected : null);
      } catch {
        if (request === revision) setReadUnknown(true);
      }
    };
    refreshRef.current = refresh;
    void refresh();
    const off = pageApi.subscriptionAccounts.onChanged(event => { if (event.providerId === providerId) void refresh(); });
    return () => {
      ++revision;
      off();
      onPoolConnectionChange?.(null);
      if (login.current) void pageApi.subscriptionAccounts.command({ action: 'cancel', providerId, loginKey: login.current }).catch(() => {});
    };
  }, [providerId, onPoolConnectionChange, readsAccounts]);
  const connected = readsAccounts ? readConnected : provider?.connected === true;
  // The catalog already identifies saved pools. Match that layout while refreshing its accounts.
  const pooled = pool?.configured ?? (provider?.subscriptionAccountPool === providerId);
  if (!pooled) return providerId === 'anthropic'
    ? <AnthropicHeader provider={provider} onChanged={onChanged}>{children}</AnthropicHeader>
    : <OpenAiHeader provider={provider} onChanged={onChanged}>{children}</OpenAiHeader>;
  const poolUnknown = !connected && readUnknown;
  const accounts = pool?.accounts;
  // Without a default or a single account to reconnect, the user chooses the account in its row.
  const account = accounts?.length === 1 ? accounts[0] : accounts?.find(account => account.id === 'default');
  const signIn = account ? { action: 'login' as const, accountId: account.id }
    : accounts?.length === 0 ? { action: 'add' as const } : undefined;
  const actionLabel = login.current ? 'settings.providers.button.cancel'
    : connected ? (can('disconnect') ? 'settings.providers.button.disconnect' : undefined)
    : poolUnknown ? 'subscriptionAccounts.signIn.retry'
    : signIn && can('setup') ? 'subscriptionAccounts.login' : undefined;
  const act = async () => {
    if (poolUnknown && !login.current) {
      // Re-read only; a recovered account announces itself to the account list as well.
      setBusy(true);
      try { await refreshRef.current(); } finally { setBusy(false); }
      return;
    }
    if (login.current) {
      await pageApi.subscriptionAccounts.command({ action: 'cancel', providerId, loginKey: login.current }).catch(() => {});
      return;
    }
    const prefix = providerId === 'anthropic' ? 'claude' : 'codex';
    if (connected && !(await confirm({ title: t(`settings.connections.${prefix}.logoutConfirm.title`), description: t(`settings.connections.${prefix}.logoutConfirm.description`), confirmText: t(`settings.connections.${prefix}.logoutConfirm.confirm`) }))) return;
    setBusy(true);
    try {
      if (connected && provider) await disconnectProvider(pageApi, provider, await pageApi.maker.listProviders());
      else if (signIn) {
        login.current = crypto.randomUUID();
        await pageApi.subscriptionAccounts.command({ ...signIn, providerId, loginKey: login.current });
      }
      onChanged();
    } catch (error) {
      const key = subscriptionAccountErrorKey(error);
      if (key) toast.error(t(key));
    } finally { login.current = null; setBusy(false); }
  };
  return <DetailHeader provider={provider ? { ...provider, connected } : provider} children={children}
    icon={providerId === 'anthropic' ? <AnthropicMark size={18} /> : <OpenAIMark size={18} />}
    title={provider?.name ?? (providerId === 'anthropic' ? 'Anthropic' : 'OpenAI')}
    subtitle={t('subscriptionAccounts.title')}
    status={{ kind: connected ? 'connected' : 'neutral', label: t(busy ? 'settings.providers.pill.connecting'
      : poolUnknown ? 'subscriptionAccounts.unavailable' : pool || !readsAccounts ? 'settings.providers.pill.disconnected' : 'subscriptionAccounts.signIn.checking') }}
    primaryAction={actionLabel ? { label: t(actionLabel), onClick: () => void act(), disabled: busy && !login.current } : undefined} />;
}

/**
 * A provider Cindy created for subscription accounts (2026-11-13). It mirrors its built-in
 * subscription's routes but is never that connection: signing in and out happens per account in
 * the account list, and deleting it only stops using its accounts (their CLI logins stay).
 */
function CreatedSubscriptionHeader({ provider, kind, onChanged, children }: {
  provider: ProviderView; kind: SubscriptionProvider; onChanged: () => void; children?: ReactNode;
}) {
  const { api: pageApi, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [readConnected, setConnected] = useState(provider.connected);
  const [unknown, setUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const readsAccounts = can('subscriptionAccounts');
  const connected = readsAccounts ? readConnected : provider.connected;
  useEffect(() => {
    if (!readsAccounts) return;
    let current = true;
    const refresh = () => void pageApi.subscriptionAccounts.command({ action: 'read', providerId: provider.id })
      .then((view) => {
        if (!current) return;
        const ready = view.accounts.some((account) => account.status === 'ready' || account.status === 'limited');
        setConnected(ready);
        setUnknown(!ready && view.accounts.some((account) => account.status === 'unavailable'));
      }).catch(() => {});
    refresh();
    const off = pageApi.subscriptionAccounts.onChanged((event) => { if (event.providerId === kind) refresh(); });
    return () => { current = false; off(); };
  }, [provider.id, kind, readsAccounts]);
  const remove = async () => {
    if (!(await confirm({
      title: t('subscriptionAccounts.placement.deleteTitle', { name: provider.name }),
      description: t('subscriptionAccounts.placement.deleteDescription'),
      confirmText: t('subscriptionAccounts.placement.deleteConfirm'),
      confirmVariant: 'destructive',
    }))) return;
    setBusy(true);
    try {
      await pageApi.subscriptionAccounts.command({ action: 'remove-provider', providerId: provider.id });
      onChanged();
    } catch (error) {
      toast.error(t(error instanceof Error && error.message.includes('Account is in use')
        ? 'subscriptionAccounts.placement.deleteInUse'
        : placementErrorKey(error)));
    } finally { setBusy(false); }
  };
  return <DetailHeader provider={{ ...provider, connected }} children={children}
    icon={kind === 'anthropic' ? <AnthropicMark size={18} /> : <OpenAIMark size={18} />}
    title={provider.name}
    subtitle={t('subscriptionAccounts.title')}
    status={{ kind: connected ? 'connected' : 'neutral', label: t(unknown ? 'subscriptionAccounts.unavailable' : 'settings.providers.pill.disconnected') }}
    deleteAction={busy ? undefined : { label: t('settings.providers.custom.deleteAria'), onClick: () => void remove() }} />;
}

function AnthropicHeader({
  children,
  provider,
  onChanged,
}: {
  children?: ReactNode;
  provider?: ProviderView;
  onChanged: () => void;
}) {
  const { api: pageApi, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const connected = provider?.connected ?? false;
  const loginRef = useRef<string | null>(null);
  const cancelLogin = useCallback(() => {
    if (!loginRef.current) return;
    const loginKey = loginRef.current;
    loginRef.current = null;
    void pageApi.maker.claudeOAuthCancel(loginKey).catch(() => undefined);
  }, []);
  useEffect(() => cancelLogin, [cancelLogin]);

  const handleLogin = useCallback(async () => {
    const login = crypto.randomUUID();
    loginRef.current = login;
    setLoggingIn(true);
    try {
      const r = await pageApi.maker.claudeOAuthLogin(login);
      if (loginRef.current !== login) return;
      if (r.ok) {
        toast.success(t('settings.connections.claude.toast.loggedIn'));
        onChanged();
      } else if (r.reason === 'login_cancelled') {
        /* 用户取消,不弹错 */
      } else if (r.reason === 'local_unavailable') {
        toast.error(t('settings.providers.localAccount.unavailable'));
      } else if (r.reason === 'not_a_subscription') {
        toast.error(t('settings.connections.claude.toast.notSubscription'));
      } else {
        toast.error(t('settings.connections.claude.toast.loginFailed'));
      }
    } catch {
      if (loginRef.current === login)
        toast.error(t('settings.connections.claude.toast.loginFailed'));
    } finally {
      if (loginRef.current === login) {
        loginRef.current = null;
        setLoggingIn(false);
      }
    }
  }, [onChanged, t]);

  const handleLogout = useCallback(async () => {
    try {
      const scope = await pageApi.maker.listProviders();
      const confirmed = await confirm({
        title: t('settings.connections.claude.logoutConfirm.title'),
        description: t('settings.connections.claude.logoutConfirm.description'),
        confirmText: t('settings.connections.claude.logoutConfirm.confirm'),
        cancelText: t('settings.connections.claude.logoutConfirm.cancel'),
      });
      if (!confirmed) return;
      setBusy(true);
      if (provider) await disconnectProvider(pageApi, provider, scope);
      toast.success(t('settings.connections.claude.toast.loggedOut'));
      onChanged();
    } catch {
      toast.error(t('settings.connections.claude.toast.logoutFailed'));
    } finally {
      setBusy(false);
    }
  }, [confirm, provider, onChanged, t]);

  const status = {
    kind: connected ? 'connected' : 'neutral',
    label: t(
      loggingIn ? 'settings.providers.pill.connecting' : 'settings.providers.pill.disconnected',
    ),
  } as const;
  const primaryAction = connected
    ? {
        label: t('settings.providers.button.disconnect'),
        onClick: () => void handleLogout(),
        disabled: busy,
      }
    : {
        label: t(
          loggingIn
            ? 'settings.providers.button.cancel'
            : 'settings.providers.localAccount.useClaude',
        ),
        onClick: () => {
          if (loggingIn) {
            cancelLogin();
            setLoggingIn(false);
          } else {
            void handleLogin();
          }
        },
      };

  return (
    <DetailHeader
      children={children}
      icon={<AnthropicMark size={18} />}
      title={provider?.name ?? t('settings.providers.anthropic.title')}
      subtitle={providerSubtitleForDisplay(provider, t('settings.providers.anthropic.modelLabel'), {
        fallback: t('settings.providers.anthropic.subtitle'),
      })}
      status={status}
      primaryAction={(connected ? can('disconnect') : can('setup')) ? primaryAction : undefined}
      provider={provider}
    />
  );
}

// ---------------------------------------------------------------------------
// OpenAI —— OAuth(ChatGPT 订阅 / Codex),复用 useCodexAuth()。
// ---------------------------------------------------------------------------

function LocalProviderNameInput({
  initialName,
  onChange,
}: {
  initialName: string;
  onChange: (name: string) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  return (
    <SettingsTextInput data-setting-id={providersSettings.providers.id}
      aria-label={t('settings.providers.pill.rename')}
      value={name}
      maxLength={128}
      autoFocus
      onChange={(value) => {
        setName(value);
        onChange(value);
      }}
    />
  );
}

function OpenAiHeader({
  children,
  provider,
  onChanged,
}: {
  children?: ReactNode;
  provider?: ProviderView;
  onChanged: () => void;
}) {
  const { api: pageApi, hooks: pageHooks, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const {
    state,
    reconnectCredentialScope,
    recoveryCheck,
    refresh,
    triggerLogin,
    cancelLogin,
  } = pageHooks.useCodexAuth();
  const reconnectRequired = state.kind === 'reconnect-required';
  const loggingIn = state.kind === 'login-pending';
  const connected = isChatGptConnectionConnected(state, provider?.connected ?? false);
  const credentialScope = reconnectRequired
    ? (state.credentialScope ?? 'unknown')
    : (reconnectCredentialScope ?? 'unknown');
  const oauthWritesBlocked = state.oauthWritesBlocked === true;
  const handleLogout = useCallback(async () => {
    try {
      const scope = await pageApi.maker.listProviders();
      const confirmed = await confirm({
        title: t('settings.connections.codex.logoutConfirm.title'),
        description: t('settings.connections.codex.logoutConfirm.description'),
        confirmText: t('settings.connections.codex.logoutConfirm.confirm'),
        cancelText: t('settings.connections.codex.logoutConfirm.cancel'),
      });
      if (!confirmed) return;
      if (provider) await disconnectProvider(pageApi, provider, scope);
      toast.success(t('settings.connections.codex.toast.loggedOut'));
    } catch {
      toast.error(t('settings.connections.codex.toast.logoutFailed'));
    } finally {
      onChanged();
    }
  }, [confirm, provider, onChanged, t]);

  const handleLogin = useCallback(async () => {
    const outcome = await triggerLogin(
      reconnectRequired && credentialScope !== 'system-shared' ? 'browser' : 'local',
    );
    if (outcome === 'authenticated') {
      onChanged();
    } else if (outcome === 'unverified') {
      toast.error(t('chatgptAuthRecovery.verificationFailed'));
    } else if (outcome === 'blocked') {
      toast.error(t('chatgptAuthRecovery.devWriteBlocked'));
    } else if (outcome === 'failed') {
      toast.error(t('settings.connections.codex.toast.loginFailed'));
    }
  }, [triggerLogin, reconnectRequired, credentialScope, onChanged, t]);

  const handleRecovery = useCallback(async () => {
    if (recoveryCheck === 'checking' || loggingIn) return;
    if (recoveryCheck === 'failed') {
      await refresh();
      return;
    }
    if (reconnectRequired && credentialScope === 'system-shared') {
      try {
        const opened = await pageApi.openChatGPTApp();
        if (!opened.success) toast.error(t('chatgptAuthRecovery.openAppFailed'));
      } catch {
        toast.error(t('chatgptAuthRecovery.openAppFailed'));
      }
      return;
    }
    if (reconnectRequired) await handleLogin();
  }, [credentialScope, handleLogin, loggingIn, reconnectRequired, recoveryCheck, refresh, t]);

  const recoveryDetail = reconnectRequired ? (
    <p className="text-12 leading-relaxed text-[var(--settings-integration-subtitle)]">
      {t(codexRecoveryDescriptionKey(credentialScope))}
    </p>
  ) : null;

  const status = {
    kind: connected ? 'connected' : reconnectRequired ? 'reconnect-required' : 'neutral',
    label: t(
      loggingIn ? 'settings.providers.pill.connecting' : 'settings.providers.pill.disconnected',
    ),
  } as const;
  const primaryAction = connected
    ? {
        label: t('settings.providers.button.disconnect'),
        onClick: () => void handleLogout(),
      }
    : reconnectRequired
      ? {
          label: t(codexRecoveryActionKey(credentialScope, loggingIn ? 'checking' : recoveryCheck)),
          onClick: () => void handleRecovery(),
          disabled:
            recoveryCheck === 'checking' ||
            loggingIn ||
            (oauthWritesBlocked && credentialScope !== 'system-shared'),
        }
      : {
          label: loggingIn
            ? t('settings.providers.openai.cancelConnect')
            : t('settings.providers.openai.connect'),
          onClick: () => {
            if (loggingIn) void cancelLogin();
            else void handleLogin();
          },
        };

  return (
    <DetailHeader
      children={children}
      icon={<OpenAIMark size={18} />}
      title={provider?.name ?? t('settings.providers.openai.title')}
      subtitle={
        provider?.openAiAccount
          ? [
              t(`settings.providers.openai.accountSource.${provider.openAiAccount.source}`),
              provider.openAiAccount.identity,
            ]
              .filter(Boolean)
              .join(' · ')
          : t('settings.providers.openai.subtitle')
      }
      status={status}
      primaryAction={(connected ? can('disconnect') : can('setup')) ? primaryAction : undefined}
      provider={provider}
      detail={recoveryDetail}
    />
  );
}

function XaiHeader({
  children,
  provider,
  onChanged,
}: {
  children?: ReactNode;
  provider?: ProviderView;
  onChanged: () => void;
}) {
  const { api: pageApi, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const [deviceLogin, setDeviceLogin] = useState(false);
  const [deviceCode, setDeviceCode] = useState<{
    verificationUrl: string;
    userCode: string;
    expiresAt: number;
  } | null>(null);
  const loginAttempt = useRef(0);
  useEffect(
    () => () => {
      loginAttempt.current += 1;
    },
    [],
  );
  const connected = provider?.connected ?? false;

  const handleLogin = useCallback(
    async (method: 'browser' | 'device') => {
      const attempt = ++loginAttempt.current;
      setLoggingIn(true);
      setDeviceLogin(method === 'device');
      setDeviceCode(null);
      const unsubscribe =
        method === 'device'
          ? pageApi.maker.onProviderOAuthProgress((progress) => {
              if (
                attempt === loginAttempt.current &&
                progress.phase === 'device-code' &&
                progress.providerId === 'xai'
              )
                setDeviceCode({
                  verificationUrl: progress.verificationUrl,
                  userCode: progress.userCode,
                  expiresAt: progress.expiresAt,
                });
            })
          : undefined;
      try {
        const r = await pageApi.maker.xaiOAuthLogin(method);
        if (attempt !== loginAttempt.current) return;
        if (r.ok) {
          toast.success(t('settings.connections.xai.toast.loggedIn'));
          onChanged();
        } else if (r.reason === 'login_cancelled') {
          /* 用户取消,不弹错 */
        } else {
          toast.error(t('settings.connections.xai.toast.loginFailed'));
        }
      } catch {
        if (attempt === loginAttempt.current)
          toast.error(t('settings.connections.xai.toast.loginFailed'));
      } finally {
        unsubscribe?.();
        if (attempt === loginAttempt.current) {
          setLoggingIn(false);
          setDeviceLogin(false);
          setDeviceCode(null);
        }
      }
    },
    [onChanged, t],
  );

  const handleLogout = useCallback(async () => {
    try {
      const scope = await pageApi.maker.listProviders();
      const confirmed = await confirm({
        title: t('settings.connections.xai.logoutConfirm.title'),
        description: t('settings.connections.xai.logoutConfirm.description'),
        confirmText: t('settings.connections.xai.logoutConfirm.confirm'),
        cancelText: t('settings.connections.xai.logoutConfirm.cancel'),
      });
      if (!confirmed) return;
      setBusy(true);
      if (provider) await disconnectProvider(pageApi, provider, scope);
      toast.success(t('settings.connections.xai.toast.loggedOut'));
      onChanged();
    } catch {
      toast.error(t('settings.connections.xai.toast.logoutFailed'));
    } finally {
      setBusy(false);
    }
  }, [confirm, provider, onChanged, t]);

  const status = {
    kind: connected ? 'connected' : 'neutral',
    label: t(
      loggingIn ? 'settings.providers.pill.connecting' : 'settings.providers.pill.disconnected',
    ),
  } as const;
  const primaryAction = connected
    ? {
        label: t('settings.providers.button.disconnect'),
        onClick: () => void handleLogout(),
        disabled: busy,
      }
    : {
        label: t(
          loggingIn ? 'settings.providers.button.cancel' : 'settings.providers.button.authorize',
        ),
        onClick: () => {
          if (loggingIn) {
            loginAttempt.current += 1;
            void pageApi.maker.xaiOAuthCancel();
            setLoggingIn(false);
            setDeviceLogin(false);
            setDeviceCode(null);
          } else {
            void handleLogin('browser');
          }
        },
      };

  return (
    <DetailHeader
      children={children}
      detail={
        !connected && (!loggingIn || deviceLogin) ? (
          deviceLogin ? (
            <OAuthDeviceCodeCard deviceCode={deviceCode} />
          ) : (
            <Button data-settings-search-action="Start device-code sign-in for this provider" variant="secondary" size="md" onClick={() => void handleLogin('device')}>
              {t('settings.connections.xai.deviceLogin')}
            </Button>
          )
        ) : undefined
      }
      icon={<ProviderLogoMark providerId="xai" size={18} />}
      title={provider?.name ?? t('settings.providers.xai.title')}
      subtitle={providerSubtitleForDisplay(provider, t('settings.providers.xai.modelLabel'), {
        fallback: t('settings.providers.xai.subtitle'),
      })}
      status={status}
      primaryAction={(connected ? can('disconnect') : can('setup')) ? primaryAction : undefined}
      provider={provider}
    />
  );
}

// ---------------------------------------------------------------------------
// 通用 OAuth —— 目录 auth.oauth 描述符驱动的供应商(非 bespoke 四家)。
// ---------------------------------------------------------------------------

function GenericOAuthHeader({
  children,
  provider,
  onChanged,
  onEdit,
  onDelete,
}: {
  children?: ReactNode;
  provider: ProviderView;
  onChanged: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const { api: pageApi, hooks: pageHooks, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const confirmProviderChange = useProviderChangeConfirmation();
  const [busy, setBusy] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const [xaiDeviceLogin, setXaiDeviceLogin] = useState(false);
  const connected = provider.connected;
  const loginAttempt = useRef(0);
  useEffect(
    () => () => {
      loginAttempt.current += 1;
    },
    [],
  );
  const deviceFlow = provider.auth.oauth?.flow === 'device-code';
  const xaiDeviceFlow = provider.auth.native === 'xai';
  const { deviceCode, browserUrl, clearDeviceCode, beginOwnedLogin, cancelOwnedLogin } =
    pageHooks.useProviderOAuthDeviceCode(provider.id, {
      observeProgress: deviceFlow || xaiDeviceFlow || provider.auth.native === 'codex',
    });

  const handleLogin = useCallback(async (method: 'browser' | 'device' = 'browser') => {
    const attempt = ++loginAttempt.current;
    clearDeviceCode();
    setLoggingIn(true);
    setXaiDeviceLogin(method === 'device');
    const ownedLogin = beginOwnedLogin();
    try {
      const r = await pageApi.maker.providerOAuthLogin(provider.id, {
        ownerId: ownedLogin.ownerId,
        ...(xaiDeviceFlow ? { method } : {}),
      });
      if (attempt !== loginAttempt.current) return;
      if (r.ok) {
        toast.success(t('settings.providers.genericOAuth.toast.loggedIn', { name: provider.name }));
        onChanged();
      } else if (r.reason === 'login_cancelled') {
        /* 用户取消,不弹错 */
      } else if (r.reason === 'claude_account_retired') {
        toast.info(t('settings.providers.claudeAccountRetired'), { duration: 8000 });
      } else if (r.reason === 'copilot_not_entitled') {
        toast.error(t('settings.providers.wizard.copilot.notEntitled'));
      } else {
        toast.error(
          t('settings.providers.genericOAuth.toast.loginFailed', { name: provider.name }),
        );
      }
    } catch {
      if (attempt === loginAttempt.current)
        toast.error(
          t('settings.providers.genericOAuth.toast.loginFailed', { name: provider.name }),
        );
    } finally {
      ownedLogin.finish();
      if (attempt === loginAttempt.current) {
        setLoggingIn(false);
        setXaiDeviceLogin(false);
      }
    }
  }, [beginOwnedLogin, clearDeviceCode, onChanged, provider.id, provider.name, t, xaiDeviceFlow]);

  const handleLogout = useCallback(async () => {
    try {
      const scope = await pageApi.maker.listProviders();
      const confirmed = await confirm({
        title: t('settings.providers.genericOAuth.logoutConfirm.title', { name: provider.name }),
        description: t('settings.providers.genericOAuth.logoutConfirm.description', {
          name: provider.name,
        }),
        confirmText: t('settings.providers.genericOAuth.logoutConfirm.confirm'),
        cancelText: t('settings.providers.genericOAuth.logoutConfirm.cancel'),
      });
      if (!confirmed) return;
      setBusy(true);
      if (!(await confirmProviderChange((options) => disconnectProvider(pageApi, provider, scope, options))))
        return;
      toast.success(t('settings.providers.genericOAuth.toast.loggedOut', { name: provider.name }));
      onChanged();
    } catch {
      toast.error(t('settings.providers.genericOAuth.toast.logoutFailed', { name: provider.name }));
    } finally {
      setBusy(false);
    }
  }, [confirm, confirmProviderChange, onChanged, provider, t]);

  const reconnectRequired = provider.openAiAccount?.reconnectRequired === true;
  const status = {
    kind: reconnectRequired ? 'reconnect-required' : connected ? 'connected' : 'neutral',
    label: t(
      loggingIn ? 'settings.providers.pill.connecting' : 'settings.providers.pill.disconnected',
    ),
  } as const;
  const primaryAction =
    connected && !reconnectRequired
      ? {
          label: t('settings.providers.button.disconnect'),
          onClick: () => void handleLogout(),
          disabled: busy,
        }
      : {
          label: t(
            loggingIn
              ? 'settings.providers.button.cancel'
              : reconnectRequired
                ? 'settings.providers.openai.reconnect'
                : deviceFlow
                  ? 'settings.providers.wizard.authorizeWithDeviceCode'
                  : 'settings.providers.button.authorize',
          ),
          onClick: () => {
            if (loggingIn) {
              loginAttempt.current += 1;
              cancelOwnedLogin();
              clearDeviceCode();
              setLoggingIn(false);
              setXaiDeviceLogin(false);
            } else {
              void handleLogin();
            }
          },
          disabled: busy,
        };
  const detail =
    loggingIn && (deviceFlow || xaiDeviceLogin) ? (
      <OAuthDeviceCodeCard deviceCode={deviceCode} />
    ) : loggingIn && browserUrl ? (
      <OAuthBrowserLink url={browserUrl} />
    ) : !connected && !loggingIn && xaiDeviceFlow ? (
      <Button data-settings-search-action="Start device-code sign-in for this provider" variant="secondary" size="md" onClick={() => void handleLogin('device')}>
        {t('settings.connections.xai.deviceLogin')}
      </Button>
    ) : undefined;

  return (
    <DetailHeader
      children={children}
      icon={providerIcon(provider, 18)}
      title={provider.name}
      subtitle={
        provider.openAiAccount
          ? [
              t(`settings.providers.openai.accountSource.${provider.openAiAccount.source}`),
              provider.openAiAccount.identity,
            ]
              .filter(Boolean)
              .join(' · ')
          : provider.subscriptionAccount
            ? [
                t('settings.providers.openai.accountSource.oauth'),
                provider.subscriptionAccount.identity,
              ]
                .filter(Boolean)
                .join(' · ')
            : t('settings.providers.genericOAuth.subtitle')
      }
      status={status}
      primaryAction={(connected && !reconnectRequired ? can('disconnect') : can('setup')) ? primaryAction : undefined}
      editAction={
        onEdit
          ? {
              label: t(
                provider.auth.native
                  ? 'settings.providers.pill.rename'
                  : 'settings.providers.custom.editAria',
              ),
              onClick: onEdit,
              disabled: busy || loggingIn,
            }
          : undefined
      }
      deleteAction={
        onDelete
          ? { label: t('settings.providers.custom.deleteAria'), onClick: onDelete }
          : undefined
      }
      provider={provider}
      detail={detail}
    />
  );
}

/**
 * 内置 API-key 供应商详情头(如 Gemini 图像来源,2026-07 图像多来源)。
 * 连接态 = key 已存(provider-service builtinApiKeyConnected);「更换」重写 key,
 * 「断开」删除 key(safeStorage),断开后左栏行按既有契约消失、重连入口回向导。
 * **已存 key 永不回显**:它是 MAIN_ONLY 键,renderer 只能查存在性/写/删，
 * 架构上拿不到明文。输入框的明文切换只显形用户本次输入的
 * 草稿(草稿本就在 renderer state 里),不构成凭证下放。
 */
function BuiltinApiKeyHeader({
  children,
  provider,
  onChanged,
}: {
  children?: ReactNode;
  provider: ProviderView;
  onChanged: () => void;
}) {
  const { api: pageApi, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftKey, setDraftKey] = useState('');

  const handleSave = useCallback(async () => {
    const key = draftKey.trim();
    if (!key) return;
    setBusy(true);
    try {
      // 失败经统一 IPC 错误协议抛出(throwIpcError),这里 catch 即失败。
      await pageApi.builtinApiKeyStore(provider.id, key);
      toast.success(t('settings.providers.builtinApiKey.toast.saved', { name: provider.name }));
      setEditing(false);
      setDraftKey('');
      onChanged();
    } catch {
      toast.error(t('settings.providers.builtinApiKey.toast.saveFailed', { name: provider.name }));
    } finally {
      setBusy(false);
    }
  }, [draftKey, onChanged, provider.id, provider.name, t]);

  const handleDisconnect = useCallback(async () => {
    try {
      const scope = await pageApi.maker.listProviders();
      const confirmed = await confirm({
        title: t('settings.providers.builtinApiKey.disconnectConfirm.title', {
          name: provider.name,
        }),
        description: t('settings.providers.builtinApiKey.disconnectConfirm.description', {
          name: provider.name,
        }),
        confirmText: t('settings.providers.builtinApiKey.disconnectConfirm.confirm'),
        cancelText: t('settings.providers.builtinApiKey.disconnectConfirm.cancel'),
      });
      if (!confirmed) return;
      setBusy(true);
      if (provider) await disconnectProvider(pageApi, provider, scope);
      toast.success(
        t('settings.providers.builtinApiKey.toast.disconnected', { name: provider.name }),
      );
      onChanged();
    } catch {
      toast.error(
        t('settings.providers.builtinApiKey.toast.disconnectFailed', { name: provider.name }),
      );
    } finally {
      setBusy(false);
    }
  }, [confirm, onChanged, provider.id, provider.name, t]);

  const editAction = {
    label: t('settings.providers.builtinApiKey.replaceKey'),
    onClick: () => {
      setDraftKey('');
      setEditing(true);
    },
    disabled: busy,
  };
  const primaryAction = editing
    ? {
        label: t('settings.providers.button.cancel'),
        onClick: () => {
          setDraftKey('');
          setEditing(false);
        },
        disabled: busy,
      }
    : provider.connected
      ? {
          label: t('settings.providers.button.disconnect'),
          onClick: () => void handleDisconnect(),
          disabled: busy,
        }
      : can('setup') ? editAction : undefined;
  const detail = editing ? (
    <div className="flex items-center gap-2 pt-2">
      <SettingsTextInput data-setting-id={providersSettings.providers.id}
        value={draftKey}
        onChange={setDraftKey}
        placeholder={t('settings.providers.builtinApiKey.keyPlaceholder')}
        size="sm"
        mono
        secret
        className="min-w-0 flex-1"
      />
      <PillButton
        label={t('settings.providers.builtinApiKey.saveKey')}
        onClick={() => void handleSave()}
        disabled={busy || draftKey.trim().length === 0}
      />
    </div>
  ) : undefined;

  return (
    <DetailHeader
      children={children}
      icon={providerIcon(provider, 18)}
      title={provider.name}
      subtitle={t('settings.providers.builtinApiKey.subtitle')}
      status={{
        kind: 'neutral',
        label: t(
          provider.connected
            ? 'settings.providers.pill.configured'
            : 'settings.providers.pill.unconfigured',
        ),
      }}
      primaryAction={!editing && provider.connected && !can('disconnect') ? undefined : primaryAction}
      editAction={provider.connected ? editAction : undefined}
      provider={provider}
      detail={detail}
    />
  );
}

// ---------------------------------------------------------------------------
// XD 网关(Cindy AI)—— managed gateway key(useApiKey)。
//
// 版面口径(2026-08 计费引导 P0-1):xd 的 key 是登录后由服务端自动下发的**托管
// 凭证**,个人用户从不手动管理它(2026-07-17「无手填入口」定案)。所以主位不给
// 脱敏 key / 轮换 / 重新获取这三件用户几乎不碰的事,而给「我还剩多少钱、去哪充」:
//   - 标题行右端只留一个「···」溢出菜单(与所有供应商共用 DetailHeader 那一个),
//     凭证管理三项 + 只读脱敏 key 收在里面,各自保留原有的二次确认;
//   - 标题行下方是账户资产模块(1px 发丝线分隔):可用余额 + 查看用量始终在;
//     右侧一颗 Black Pill 按套餐状态切换购买 / 升级 / 充值（升满后才充值）;
//   - 故障恢复(重试)只在凭据同步失败时浮现,正常态版面上没有重试按钮。
// ---------------------------------------------------------------------------

function maskKey(key: string): string {
  if (key && key.length >= 4) return `sk-••••••${key.slice(-4)}`;
  return 'sk-••••••••';
}

function XdGatewayHeader({
  children,
  provider,
  onChanged,
}: {
  children?: ReactNode;
  provider?: ProviderView;
  onChanged: () => void;
}) {
  const { api: pageApi, hooks: pageHooks, can, DeviceCredit } = useProvidersPageSource();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const { mode, user } = useAuth();
  const { key, hasSavedKey, clearKey } = pageHooks.useApiKey();
  const syncStatus = pageHooks.useModelAccessStatus();
  const connected = provider?.connected ?? false;
  const [rotating, setRotating] = useState(false);

  // 余额 / 充值 / 用量入口一律走同一判据:cloud + personal。org 账号是**不渲染**
  // (不是灰置),与设置页「用量和计费」分区的可见性判定同源。
  const cindyCredit = can('cindyCredit');
  const billingAccessible = canAccessBillingSettings({
    mode,
    membershipKind: user?.membershipKind ?? null,
  });
  // 余额取三池账本的 available —— 与计费页余额卡、状态栏用量 chip 同一口径同一币种
  // (见 TodaySpendChip 的「同一笔钱、必须同口径」注释)。该 hook 的防闪烁缓存按
  // accountId 绑定,切号当帧失效,不会把上一个账号的余额显示给新账号。
  const credit = pageHooks.useModelAccessCreditUsageResult(cindyCredit && billingAccessible);
  const quotaAccessible =
    (connected || hasSavedKey) &&
    (mode === 'local' || (mode === 'cloud' && user?.membershipKind === 'org'));
  const quota = pageHooks.useClaudeAccountUsageResult(cindyCredit && quotaAccessible);
  const assetState = resolveXdAssetModuleState({
    billingAccessible,
    syncState: syncStatus.state,
    available: credit.usage?.available ?? null,
    quotaAccessible,
    quota: quota.usage,
    quotaUnlimited: quota.unlimited,
    loading: billingAccessible ? credit.loading : quota.loading,
  });
  const primaryAction = pageHooks.useXdAssetPrimaryAction(cindyCredit && assetState.kind === 'balance');
  const refreshAccount = billingAccessible ? credit.refresh : quota.refresh;

  // 凭据一律由服务端自动下发(个人 / 已接入企业),**无手填入口**(2026-07-17 定案)。
  const serverManaged = can('cindyAccess') && syncStatus.state === 'ok' && syncStatus.source === 'server';

  const prevSyncStateRef = useRef(syncStatus.state);
  useEffect(() => {
    if (prevSyncStateRef.current === syncStatus.state) return;
    prevSyncStateRef.current = syncStatus.state;
    if (syncStatus.state === 'ok') onChanged();
  }, [syncStatus.state, onChanged]);

  const handleDisconnect = useCallback(async () => {
    const confirmed = await confirm({
      title: t('settings.providers.xd.disconnectConfirm.title'),
      description: t('settings.providers.xd.disconnectConfirm.description'),
      confirmText: t('settings.providers.button.disconnect'),
      cancelText: t('settings.connections.codex.logoutConfirm.cancel'),
    });
    if (!confirmed) return;
    const ok = await clearKey();
    if (ok) onChanged();
  }, [clearKey, confirm, onChanged, t]);

  const handleRetry = useCallback(() => {
    void pageApi.modelAccess
      .retry()
      .then(() => onChanged())
      .catch(() => undefined);
  }, [onChanged]);

  const handleRotate = useCallback(async () => {
    const confirmed = await confirm({
      title: t('settings.providers.xd.rotateConfirm.title'),
      description: t('settings.providers.xd.rotateConfirm.description'),
      confirmText: t('settings.providers.xd.rotateConfirm.confirm'),
      cancelText: t('settings.connections.codex.logoutConfirm.cancel'),
    });
    if (!confirmed) return;
    setRotating(true);
    try {
      await pageApi.modelAccess.rotate();
      toast.success(t('settings.providers.xd.rotateSuccess'));
      onChanged();
    } catch {
      toast.error(t('settings.providers.xd.rotateFailed'));
    } finally {
      setRotating(false);
    }
  }, [confirm, provider, onChanged, t]);

  const maskedKey = useMemo(() => maskKey(hasSavedKey ? key : ''), [hasSavedKey, key]);

  /**
   * 只读脱敏 key 的「点击复制」复制的是**明文 key**：脱敏串本身复制出去没有用途。
   * 这不构成新的凭证下放 —— gateway key 本来就在 renderer 侧可读（useApiKey，与
   * 掩码展示同一份数据），这里只是把用户已经能看到的东西按他的明确点击交给剪贴板。
   */
  const handleCopyKey = useCallback(() => {
    if (!hasSavedKey || !key) return;
    void navigator.clipboard
      .writeText(key)
      .then(() => toast.success(t('settings.providers.xd.copyKeySuccess')))
      .catch(() => toast.error(t('settings.providers.xd.copyKeyFailed')));
  }, [hasSavedKey, key, t]);

  const goToBilling = useCallback(
    (intent?: 'topup' | 'subscribe' | 'plan-change') => {
      navigate(intent ? `/settings?tab=billing&intent=${intent}` : '/settings?tab=billing');
    },
    [navigate],
  );

  // 标题行右端只剩状态位:「已连接」pill,或未连接/同步中的一句状态说明。凭证动作
  // 全部退进「···」菜单;故障态刻意**不显示**「已连接」—— 凭据没同步上,说已连接是假的。
  const status =
    syncStatus.state === 'unsupported'
      ? ({ kind: 'neutral', label: t('settings.providers.xd.sync.unsupported') } as const)
      : syncStatus.state === 'syncing'
        ? ({ kind: 'neutral', label: t('settings.providers.xd.sync.syncing') } as const)
        : syncStatus.state === 'failed'
          ? undefined
          : connected
            ? ({ kind: 'connected' } as const)
            : ({
                kind: 'neutral',
                label: t(
                  syncStatus.state === 'disabled'
                    ? 'settings.providers.xd.sync.disabled'
                    : 'settings.providers.xd.sync.autoProvision',
                ),
              } as const);

  // 凭证管理三项:各自保留原有的二次确认弹窗(重新获取凭据本身无确认,与改造前一致)。
  const disconnectable = connected && can('disconnect');
  const menuItems = serverManaged || disconnectable ? (
    <>
      {serverManaged && (
        <DropdownMenuItem onClick={handleRetry}>
          <RefreshCw size={14} className="mr-2.5 text-[var(--text-tertiary)]" />
          {t('settings.providers.xd.sync.refresh')}
        </DropdownMenuItem>
      )}
      {serverManaged && (
        <DropdownMenuItem disabled={rotating} onClick={() => void handleRotate()}>
          <KeyRound size={14} className="mr-2.5 text-[var(--text-tertiary)]" />
          {rotating
            ? t('settings.providers.xd.sync.rotating')
            : t('settings.providers.xd.sync.rotate')}
        </DropdownMenuItem>
      )}
      {disconnectable && (
        <DropdownMenuItem variant="danger" onClick={() => void handleDisconnect()}>
          <LogOut size={14} className="mr-2.5" />
          {t('settings.providers.button.disconnect')}
        </DropdownMenuItem>
      )}
    </>
  ) : undefined;

  // 菜单末行:只读脱敏 key(点击复制)。它从主位退到这里 —— 对个人用户是纯噪音,
  // 但排障时仍需要能拿到。
  const menuFooter = hasSavedKey && can('cindyAccess') ? (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={handleCopyKey}
        className="font-mono text-[var(--text-secondary)]"
        aria-label={t('settings.providers.xd.copyKeyAria')}
      >
        <Copy size={14} className="mr-2.5 shrink-0 text-[var(--text-tertiary)]" />
        {maskedKey}
      </DropdownMenuItem>
    </>
  ) : null;

  // Another device's page shows that device's Cindy AI quota; a credential that did not sync says so
  // with the same recovery as here.
  const deviceAssetModule = !cindyCredit && DeviceCredit && can('deviceCredit')
    ? syncStatus.state === 'failed' ? (
      <div
        data-testid="cindy-ai-asset-module"
        className="flex min-h-[112px] flex-wrap items-center justify-between gap-x-6 gap-y-4 border-t px-5 py-4"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <p className="max-w-[400px] text-13 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {t('settings.providers.xd.asset.syncFailed')}
        </p>
        {can('cindyAccess') && <PillButton label={t('settings.providers.xd.sync.retry')} onClick={handleRetry} />}
      </div>
    ) : <DeviceCredit />
    : undefined;
  const assetModule =
    !cindyCredit ? deviceAssetModule : assetState.kind === 'hidden' ? undefined : (
      <div
        data-testid="cindy-ai-asset-module"
        className={cn(
          'flex flex-wrap items-center justify-between gap-x-6 gap-y-4 border-t px-5 py-4',
          billingAccessible ? 'min-h-[88px]' : 'min-h-[112px]',
        )}
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        {assetState.kind === 'fault' ? (
          <>
            {/* 「本该有、这次拿不到」——讲清发生了什么 + 下一步,并就地给恢复入口。 */}
            <p
              className="max-w-[400px] text-13 leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('settings.providers.xd.asset.syncFailed')}
            </p>
            <PillButton label={t('settings.providers.xd.sync.retry')} onClick={handleRetry} />
          </>
        ) : assetState.kind === 'loading' || assetState.kind === 'unavailable' || assetState.kind === 'unlimited' ? (
          <>
            <div>
              <p className="text-12 text-[var(--text-secondary)]">
                {t(
                  assetState.scope === 'quota'
                    ? 'settings.providers.xd.asset.quotaTitle'
                    : 'billing.balance.title',
                )}
              </p>
              <p className="mt-1 text-13 text-[var(--text-tertiary)]" role="status">
                {t(
                  assetState.kind === 'loading'
                    ? 'settings.providers.xd.asset.loading'
                    : assetState.kind === 'unlimited'
                      ? 'settings.providers.xd.asset.noPersonalLimit'
                      : 'settings.providers.xd.asset.unavailable',
                )}
              </p>
            </div>
            <Button data-settings-search-action="Refresh this provider account balance"
              variant="secondary"
              size="sm"
              tone="quiet"
              compact
              loading={assetState.kind === 'loading'}
              type="button"
              disabled={assetState.kind === 'loading'}
              onClick={refreshAccount}
            >
              {t('settings.providers.xd.asset.refresh')}
            </Button>
          </>
        ) : assetState.kind === 'quota' ? (
          <>
            <div>
              <p className="text-12 text-[var(--text-secondary)]">
                {t('settings.providers.xd.asset.quotaTitle')}
              </p>
              <p className="mt-1.5 text-20 font-medium tabular-nums text-[var(--text-primary)]">
                {formatBillingAmount(
                  String(Math.max(0, assetState.quota.maxBudget - assetState.quota.spend)),
                  assetState.quota.currency,
                  i18n.resolvedLanguage ?? i18n.language,
                )}
              </p>
              <p className="mt-1 text-11 text-[var(--text-tertiary)]">
                {t('settings.providers.xd.asset.quotaUsed', {
                  used: formatBillingAmount(
                    String(assetState.quota.spend),
                    assetState.quota.currency,
                    i18n.resolvedLanguage ?? i18n.language,
                  ),
                  total: formatBillingAmount(
                    String(assetState.quota.maxBudget),
                    assetState.quota.currency,
                    i18n.resolvedLanguage ?? i18n.language,
                  ),
                })}
              </p>
            </div>
            <PillButton label={t('settings.providers.xd.asset.refresh')} onClick={refreshAccount} />
          </>
        ) : (
          <>
            <div className="min-w-[120px]">
              <p className="text-12 leading-tight" style={{ color: 'var(--text-secondary)' }}>
                {t('billing.balance.title')}
              </p>
              {/* 与计费页余额卡完全同口径:20px / 500 / tabular-nums / tracking-tight。 */}
              <p
                className="mt-1.5 text-20 font-medium leading-[1.3] tracking-[-0.02em] tabular-nums"
                style={{ color: 'var(--text-primary)' }}
              >
                {formatBillingAmount(
                  assetState.available,
                  BILLING_CURRENCY,
                  i18n.resolvedLanguage ?? i18n.language,
                )}
              </p>
            </div>
            {/* 一屏一颗 Black Pill。查看用量始终是次动作；右侧按套餐状态切换。 */}
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
              <PillButton
                label={t('settings.providers.xd.asset.refresh')}
                onClick={refreshAccount}
              />
              <PillButton
                label={t('settings.providers.xd.asset.viewUsage')}
                onClick={() => goToBilling()}
              />
              {primaryAction === 'buy-plan' ? (
                <CtaPillButton
                  label={t('settings.providers.xd.asset.buyPlan')}
                  onClick={() => goToBilling('subscribe')}
                />
              ) : primaryAction === 'upgrade-plan' ? (
                <CtaPillButton
                  label={t('settings.providers.xd.asset.upgradePlan')}
                  onClick={() => goToBilling('plan-change')}
                />
              ) : primaryAction === 'topup' ? (
                <CtaPillButton
                  label={t('billing.settings.topupCard.action')}
                  onClick={() => goToBilling('topup')}
                />
              ) : null}
            </div>
          </>
        )}
      </div>
    );

  return (
    <DetailHeader
      children={children}
      icon={<ProviderLogoMark providerId="xd" logoKind={provider?.logoKind} size={18} />}
      title={provider ? providerDisplayName(provider, t) : t('settings.providers.xd.title')}
      identityBadge={
        syncStatus.accountTier === 'free' ? (
          <Badge data-testid="cindy-ai-free-tier-badge">
            {t('settings.providers.xd.accountTier.free')}
          </Badge>
        ) : undefined
      }
      subtitle={t('settings.providers.xd.simpleSubtitle')}
      status={status}
      provider={provider}
      menuItems={menuItems}
      menuFooter={menuFooter}
      assetModule={assetModule}
    />
  );
}

function isManagedLocalProvider(id: string): boolean {
  return id === MANAGED_OLLAMA_PROVIDER_ID || id === MANAGED_LLAMACPP_PROVIDER_ID;
}

function useManagedLocalRuntimeLive(providerId: string): boolean | null {
  const { api: pageApi, can } = useProvidersPageSource();
  const localRuntimes = can('localRuntimes');
  const [localLive, setLocalLive] = useState<boolean | null>(null);
  useEffect(() => {
    if (!localRuntimes || !isManagedLocalProvider(providerId)) return;
    let cancelled = false;
    if (providerId === MANAGED_LLAMACPP_PROVIDER_ID) {
      let timer: ReturnType<typeof setTimeout>;
      const read = async () => {
        try {
          const next = await pageApi.maker.llamaCppStatus();
          if (!cancelled) setLocalLive(next.running);
        } catch { if (!cancelled) setLocalLive(false); }
        if (!cancelled) timer = setTimeout(() => void read(), 2000);
      };
      void read();
      return () => { cancelled = true; clearTimeout(timer); };
    }
    void pageApi.maker.localModelStatus().then((next) => {
      if (!cancelled) setLocalLive(next.kind === 'ready' || next.kind === 'pulling');
    });
    const off = pageApi.maker.onLocalModelStatus((next) => {
      setLocalLive(next.kind === 'ready' || next.kind === 'pulling');
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [providerId, localRuntimes]);
  return localLive;
}

function LocalRuntimeHeader({
  children,
  provider,
  onDelete,
}: {
  children?: ReactNode;
  provider: ProviderView;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const localLive = useManagedLocalRuntimeLive(provider.id);
  return (
    <DetailHeader
      children={children}
      icon={providerIcon(provider, 18)}
      title={provider.name || t('settings.providers.local.title')}
      subtitle={t('settings.providers.local.subtitle')}
      status={{
        kind: localLive ? 'connected' : 'neutral',
        label: t(provider.id === MANAGED_LLAMACPP_PROVIDER_ID ? 'settings.providers.llamacpp.startOnUse' : 'settings.providers.pill.disconnected'),
      }}
      provider={provider}
      badge={<BetaTag label={t('settings.providers.local.beta')} />}
      deleteAction={{ label: t('settings.providers.local.deleteFromCindy'), onClick: onDelete }}
    />
  );
}

// ---------------------------------------------------------------------------
// 自定义供应商详情头 —— 编辑 / 删除;OAuth 形态另有授权/登出。
// ---------------------------------------------------------------------------

function CustomProviderHeader({
  children,
  provider,
  onEdit,
  onDelete,
  onChanged,
}: {
  children?: ReactNode;
  provider: ProviderView;
  onEdit: () => void;
  onDelete: () => void;
  onChanged: () => void;
}) {
  const { api: pageApi, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const confirmProviderChange = useProviderChangeConfirmation();
  const [disconnecting, setDisconnecting] = useState(false);
  const disconnect = async () => {
    try {
      const scope = await pageApi.maker.listProviders();
      if (
        !(await confirm({
          title: t('settings.providers.genericOAuth.logoutConfirm.title', { name: provider.name }),
          description: t('settings.providers.genericOAuth.logoutConfirm.description', {
            name: provider.name,
          }),
          confirmText: t('settings.providers.button.disconnect'),
          cancelText: t('settings.providers.custom.cancel'),
        }))
      )
        return;
      setDisconnecting(true);
      if (!(await confirmProviderChange((options) => disconnectProvider(pageApi, provider, scope, options))))
        return;
    } catch (error) {
      toast.error(
        customProviderPartialSaveMessage(error, t) ??
          t('settings.providers.genericOAuth.toast.logoutFailed', { name: provider.name }),
      );
    } finally {
      setDisconnecting(false);
      onChanged();
    }
  };
  const isOAuth =
    provider.auth.method === 'oauth' && (!!provider.auth.oauth || !!provider.auth.native);
  if (isOAuth)
    return (
      <GenericOAuthHeader
        children={children}
        key={provider.id}
        provider={provider}
        onChanged={onChanged}
        onEdit={onEdit}
        onDelete={onDelete}
      />
    );
  return (
    <DetailHeader
      children={children}
      icon={providerIcon(provider, 18)}
      title={provider.name}
      subtitle={customProviderSubtitleForDisplay(provider)}
      provider={provider}
      status={{
        kind: 'neutral',
        label: t(
          provider.connected
            ? 'settings.providers.pill.configured'
            : 'settings.providers.pill.unconfigured',
        ),
      }}
      primaryAction={
        !provider.connected
          ? can('setup') ? { label: t('settings.providers.custom.editAria'), onClick: onEdit } : undefined
          : provider.auth.method === 'apiKey' && can('disconnect')
            ? {
                label: t('settings.providers.button.disconnect'),
                onClick: () => void disconnect(),
                disabled: disconnecting,
              }
            : undefined
      }
      editAction={{ label: t('settings.providers.custom.editAria'), onClick: onEdit }}
      deleteAction={{ label: t('settings.providers.custom.deleteAria'), onClick: onDelete }}
      badge={
        isLocalRuntimeBetaProviderId(provider.id) ? (
          <BetaTag label={t('settings.providers.local.beta')} />
        ) : undefined
      }
    />
  );
}

// ---------------------------------------------------------------------------
// 左栏列表
// ---------------------------------------------------------------------------

/**
 * Cindy AI 登录引导行:无账号会话(local/signed-out)的目录被
 * getDesktopSelectableCatalog 过滤掉 xd 供应商,设置页会完全丢失官方服务的
 * 发现/购买入口(2026-07-24 用户反馈)。此行在 xd 缺席时置顶出现,点击右栏
 * 展示登录引导;不触碰 main 的目录过滤(无账号确实不可路由 xd)。
 */
const CINDY_SIGNIN_ID = 'xd-signin';

function CindySigninRow({ selected, onSelect }: { selected: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  return (
    <button data-settings-search-action="Select the provider whose details are displayed"
      type="button"
      onClick={onSelect}
      aria-current={selected}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
        selected
          ? 'bg-[var(--settings-menu-bg-selected)]'
          : 'hover:bg-[var(--settings-menu-bg-hover)]',
      )}
    >
      <div
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
        style={{
          backgroundColor: 'var(--settings-integration-avatar-bg)',
          border: '1px solid var(--settings-integration-avatar-border)',
          color: 'var(--settings-integration-avatar-icon)',
        }}
      >
        <CindyMark size={14} />
      </div>
      <span
        className="min-w-0 flex-1 truncate text-13 font-medium"
        style={{ color: 'var(--settings-section-title)' }}
      >
        {t('settings.providers.xd.title')}
      </span>
      {/* 徽标不大写不加字距:224px 窄栏里 en「RECOMMENDED」会把行名挤成「Cin…」。 */}
      <Badge size="xs" tone="outline">
        {t('settings.providers.xdSignin.badge')}
      </Badge>
    </button>
  );
}

function ListRow({
  provider,
  selected,
  reconnectRequired = false,
  onSelect,
  position,
  total,
  onMove,
  sortable,
  stateNote = true,
}: {
  provider: ProviderView;
  selected: boolean;
  reconnectRequired?: boolean;
  onSelect: () => void;
  position: number;
  total: number;
  onMove: (delta: -1 | 1) => void;
  sortable: boolean;
  /** 「已隐藏 / 已停用」注记。行已经收在同名分组里时不再重复，改回显示模型数。 */
  stateNote?: boolean;
}) {
  const { hooks: pageHooks } = useProvidersPageSource();
  const { t } = useTranslation();
  const management = useProviderManagement(provider);
  const { borrowed, borrowedCatalog } = pageHooks.useProviderBorrow(provider);
  const borrowing = borrowed !== null;
  const localLive = useManagedLocalRuntimeLive(provider.id);
  // 借用另一台电脑时数那台开放的模型；本机目录此时可能是空的(本机没登录)。
  const modelCount = useMemo(
    () => borrowedCatalog
      ? borrowedProviderModelCount(borrowedCatalog)
      : providerHasModels(provider) ? buildUnionRows(provider).length : null,
    [provider, borrowedCatalog],
  );
  const title = providerDisplayName(provider, t);
  return (
    <div
      // Listed-source identity shared with the model picker rail (`local:<providerId>`).
      data-listed-source={`local:${provider.id}`}
      className={cn(
        'relative flex w-full items-center rounded-lg text-left transition-colors',
        selected
          ? 'bg-[var(--settings-menu-bg-selected)]'
          : 'hover:bg-[var(--settings-menu-bg-hover)]',
      )}
    >
      {management.editor}
      {sortable && (
        <button data-setting-id={providersSettings.providers.id}
          type="button"
          className="provider-order-handle absolute inset-y-0 left-0 z-[1] my-auto flex h-9 w-3 cursor-grab items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]"
          aria-label={t('settings.providers.order.handle', {
            provider: title,
            position,
            total,
          })}
          aria-keyshortcuts="ArrowUp ArrowDown"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            onMove(event.key === 'ArrowUp' ? -1 : 1);
          }}
          style={{ color: 'var(--text-tertiary)' }}
        >
          <GripVertical size={12} />
        </button>
      )}
      <Tip text={title} side="right" contentClassName="max-w-[360px] break-words">
        <ProviderListEntry data-settings-search-action="Select the provider whose details are displayed"
          title={title} icon={providerIcon(provider, 14)} selected={selected} onSelect={onSelect}
          onDoubleClick={provider.id === 'xd' ? undefined : () => void management.rename()}
          muted={provider.suspended}
          annotation={<>
          {reconnectRequired ? (
            <span
              className="shrink-0 select-none text-11"
              style={{ color: 'var(--settings-integration-warning)' }}
            >
              {t('settings.providers.openai.reconnectRequired')}
            </span>
          ) : stateNote && provider.suspended ? (
            // 已停用比模型数更要紧:窄栏(224px)只放得下一个注记,停用时以状态取代计数。
            <span
              className="shrink-0 select-none text-11"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('settings.providers.pill.suspended')}
            </span>
          ) : stateNote && provider.hidden ? (
            // 同理:已隐藏时窄栏以状态取代计数,回答「它为什么不在选择器里」。
            <span
              className="shrink-0 select-none text-11"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('settings.providers.pill.hidden')}
            </span>
          ) : (
            // Keep the account suffix visible in the narrow rail; the detail lists the count.
            provider.id !== 'xd' && modelCount !== null && (
              <span
                className="shrink-0 text-11 tabular-nums"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {t('settings.providers.models.modelCount', { count: modelCount })}
              </span>
            )
          )}
          </>}
          statusColor={reconnectRequired
                ? 'var(--remote-status-failed)'
                : isManagedLocalProvider(provider.id)
                  ? localLive
                    ? 'var(--remote-status-ready)'
                    : 'var(--border-default)'
                  : (provider.connected || borrowing) && !provider.suspended
                    ? 'var(--remote-status-ready)'
                    : 'var(--border-default)'}
        />
      </Tip>
    </div>
  );
}

/** 检测建议行:本机 CLI 已安装且对应渠道未连接时出现;点击直达向导的授权步。 */
function SuggestionRow({
  detection,
  provider,
  onClick,
}: {
  detection: LocalCliDetection;
  provider: ProviderView;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const cliName = localCliDisplayName(detection.cli);
  const title = providerDisplayName(provider, t);
  return (
    <button data-provider-suggestion data-settings-search-action="Open the labeled provider setup or account action"
      type="button"
      onClick={onClick}
      title={t(
        detection.loggedIn
          ? 'settings.providers.detect.hintLoggedIn'
          : 'settings.providers.detect.hintInstalled',
        { cli: cliName },
      )}
      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--settings-menu-bg-hover)]"
    >
      <div
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg opacity-70"
        style={{
          backgroundColor: 'var(--settings-integration-avatar-bg)',
          border: '1px solid var(--settings-integration-avatar-border)',
          color: 'var(--settings-integration-avatar-icon)',
        }}
      >
        {providerIcon(provider, 14)}
      </div>
      <span className="min-w-0 flex-1 truncate text-13" style={{ color: 'var(--text-secondary)' }}>
        {title}
      </span>
      <span
        className="flex h-[22px] shrink-0 items-center rounded-full border px-2.5 text-11 font-medium"
        style={{
          borderColor: 'var(--settings-btn-secondary-border)',
          color: 'var(--text-secondary)',
        }}
      >
        {t('settings.providers.detect.action')}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Section
// ---------------------------------------------------------------------------

/** 这次打开模型供应商页指名要看什么的地址参数：带着其中任何一个，就不先落在智能路由。 */
const PROVIDER_PAGE_TARGET_PARAMS = [
  'connect', 'wizard', 'import', 'model', 'agent', 'section',
  PROVIDER_SHARE_MANAGE_PARAM, PROVIDER_SHARE_RECEIVED_PARAM, PLUGIN_ENGINE_SETTINGS_PARAM, 'route',
] as const;

export function ProvidersSection({ routing = false, onRoutingChange }: {
  /** 右栏显示「智能路由」（原模型组设置）而不是某个供应商；地址是 `?tab=model-groups`。 */
  routing?: boolean;
  onRoutingChange?: (routing: boolean) => void;
} = {}) {
  const { api: pageApi, hooks: pageHooks, can, target } = useProvidersPageSource();
  const { t } = useTranslation();
  const navigate = useNavigate();
  // 从供应商页的「在智能路由里查看」过来：带着是哪个供应商，智能路由页落到它那一行。
  const [routingFocus, setRoutingFocus] = useState<{ providerId: string; at: number } | null>(null);
  // 从推理强度浮层等处直达某条具体路由详情（?tab=model-groups&route=<id>）。
  const [routingRouteFocus, setRoutingRouteFocus] = useState<{ routeId: string; at: number } | null>(null);
  const openSmartRouting = useCallback((providerId?: string) => {
    if (providerId) setRoutingFocus({ providerId, at: Date.now() });
    onRoutingChange?.(true);
  }, [onRoutingChange]);
  const routingPaneRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(preloadProviderDialogs, { timeout: 4_000 });
      return () => cancelIdleCallback(id);
    }
    const timer = setTimeout(preloadProviderDialogs, 1_500);
    return () => clearTimeout(timer);
  }, []);
  const reducedMotion = useReducedMotion();
  const signInToCindy = useSignInToCindy();
  const { dataOwnerId } = useAuth();
  const { confirm } = useConfirmDialog();
  const confirmProviderChange = useProviderChangeConfirmation();
  const { providers: currentProviders, providerOrder, ownerGeneration, loading, error: catalogError, refetch } = pageHooks.useProviders();
  const providers = useMemo(() => currentProviders.map(withSubscriptionDisplayModels), [currentProviders]);
  // OpenAI 的 reconnect-required 是 useCodexAuth 独有状态(目录 connected 此时为 false):
  // 该状态下 OpenAI 行必须留在左栏,否则「重新连接」入口不可达,用户被迫从向导重发现。
  const codexAuth = pageHooks.useCodexAuth();
  const [openaiPoolState, setOpenaiPoolState] = useState<{ dataOwnerId: string | null; connected: boolean } | null>(null);
  const onOpenaiPoolConnectionChange = useCallback((connected: boolean | null) => {
    setOpenaiPoolState(connected === null ? null : { dataOwnerId, connected });
  }, [dataOwnerId]);
  // Memory only, while this page is open. A new owner starts empty, never seeing these accounts.
  const subscriptionPoolViews = useMemo(() => new Map<string, SubscriptionPoolView>(), [dataOwnerId]);
  const remoteControlEnabled = pageHooks.useRemoteControlEnabled();
  // 供应商分享：入口提示点读待审批申请与待处理的转分享请求；管理页是本页的子页面(返回回到供应商详情)。
  // 带 hostDeviceId 的申请在另一台电脑的分享里(那台的供应商 id 可能与本机重名)，只计入那台的组入口。
  const pendingShareRequests = pageHooks.useProviderSharePendingRequests();
  const pendingReshares = pageHooks.useProviderSharePendingReshares();
  const pendingShareCounts = useMemo(
    () => pendingRequestCountByProvider([
      ...pendingShareRequests.filter((item) => !item.hostDeviceId).map((item) => item.share),
      ...pendingReshares.map((item) => item.share),
    ]),
    [pendingShareRequests, pendingReshares],
  );
  const [shareManageProviderId, setShareManageProviderId] = useState<string | null>(null);
  const [shareManageRemote, setShareManageRemote] = useState<OwnRemoteProvider | null>(null);
  const [shareManageRemoteEngine, setShareManageRemoteEngine] = useState<OwnRemotePluginEngine | null>(null);
  const { entry: searchEntry, activation: searchActivation } = useSettingsSearchNavigation();
  useEffect(() => {
    if (searchEntry?.tab === 'providers') {
      setShareManageProviderId(null);
      setShareManageRemote(null);
      setShareManageRemoteEngine(null);
    }
  }, [searchEntry, searchActivation]);
  const openaiReconnectRequired = codexAuth.state.kind === 'reconnect-required';

  const [selectedId, setSelectedId] = useState<string | null>(null);
  // 左栏里选中的另一台电脑上的供应商：「分享给我的」一条，或自己其他电脑上的一个(两者互斥)；
  // 选中本机供应商或登录引导时清空。
  const [selectedShareId, setSelectedShareId] = useState<string | null>(null);
  const [selectedRemoteKey, setSelectedRemoteKey] = useState<string | null>(null);
  const { received: receivedShares, loaded: receivedSharesLoaded, retryCatalogShareIds } = pageHooks.useProviderShareReceived();
  const retryCatalogShareId = selectedShareId && retryCatalogShareIds?.has(selectedShareId) ? selectedShareId : null;
  const selectedShare = selectedShareId
    ? receivedShares.find((share) => share.shareId === selectedShareId) ?? null
    : null;
  const providerGroups = pageHooks.useLocalProviderGroupsState();
  const {
    entries: offeredRemoteProviders,
    hiddenShareIds: groupedShareIds,
    ownedShares,
    devices: controllableDevices,
    catalogs: remoteTaskCatalogs, groups: taskGroups,
  } = pageHooks.useOwnRemoteProviderList();
  // 自己其他电脑开放的插件引擎：与本机引擎共用选中态，键带前缀不会撞上；那台电脑离线或关掉开放后
  // 从列表里消失，选中的那一行同样落回普通供应商。
  const offeredRemotePluginEngines = pageHooks.useOwnRemotePluginEngines(controllableDevices, can('otherDevices') && shareManageProviderId === null);
  const remoteDisable = pageHooks.useRemoteProviderDisable();
  const ownRemoteProviders = useMemo(() => offeredRemoteProviders.map(entry => remoteDisable.isDisabled(entry.deviceId, entry.provider.id)
    ? { ...entry, provider: { ...entry.provider, suspended: true } } : entry), [offeredRemoteProviders, remoteDisable]);
  const selectedRemote = selectedRemoteKey
    ? ownRemoteProviders.find((entry) => entry.key === selectedRemoteKey) ?? null
    : null;
  // 由插件提供的供应商(插件引擎)：这台电脑上已启用并批准、且提供独立模型或账号的插件引擎，各占左栏一行。
  // 纯宿主路由 Harness（如 Grok Harness，仅搭配 Cindy 既有模型供应商运行）不进入模型供应商列表，
  // 只在「设置 → 插件」里管理。插件停用或卸载后引擎从列表里消失，选中的那一行随之落回普通供应商，不留空详情。
  const allPluginEngines = pageHooks.usePluginEngines(can('pluginEngines'));
  const pluginEngines = useMemo(
    () => allPluginEngines.filter((engine) => !isPureHostRoutedPluginEngine(engine)),
    [allPluginEngines],
  );
  const [selectedEngineKey, setSelectedEngineKey] = useState<string | null>(null);
  const selectedEngine = selectedEngineKey
    ? pluginEngines.find((engine) => engine.key === selectedEngineKey) ?? null
    : null;
  const remotePluginEngines = useMemo(
    () => offeredRemotePluginEngines
      .filter((entry) => !isPureHostRoutedPluginEngine(entry.engine))
      .map((entry): OwnRemotePluginEngine =>
        remoteDisable.isDisabled(entry.deviceId, entry.engine.providerId)
          ? { ...entry, engine: { ...entry.engine, suspended: true } }
          : entry),
    [offeredRemotePluginEngines, remoteDisable],
  );
  const selectedRemoteEngine = selectedEngineKey
    ? remotePluginEngines.find((entry) => entry.key === selectedEngineKey) ?? null
    : null;
  // 右栏正在显示的不是本机普通供应商：分享给我的、另一台电脑上的，或由插件提供的(互斥)。
  const otherDeviceSelected = selectedShare !== null || retryCatalogShareId !== null || selectedRemote !== null || selectedEngine !== null
    || selectedRemoteEngine !== null;
  // 用户或深链、向导完成、导入完成等「打开某个供应商」时，右栏回到那个供应商(即使它就是当前选中项)。
  const selectProvider = useCallback((providerId: string) => {
    setSelectedShareId(null);
    setSelectedRemoteKey(null);
    setSelectedEngineKey(null);
    setSelectedId(providerId);
  }, []);
  const selectShare = useCallback((shareId: string) => {
    setSelectedRemoteKey(null);
    setSelectedEngineKey(null);
    setSelectedShareId(shareId);
  }, []);
  const selectRemote = useCallback((key: string) => {
    setSelectedShareId(null);
    setSelectedEngineKey(null);
    setSelectedRemoteKey(key);
  }, []);
  const selectEngine = useCallback((key: string) => {
    setSelectedShareId(null);
    setSelectedRemoteKey(null);
    setSelectedEngineKey(key);
  }, []);
  const [pendingProviderOrder, setPendingProviderOrder] = useState<{
    dataOwnerId: string | null;
    ids: string[];
    providerOrderAtMutationEnd?: string[];
  } | null>(null);
  const [orderAnnouncement, setOrderAnnouncement] = useState('');
  const providerOrderMutationRef = useRef(0);
  const latestProviderOrderRef = useRef(providerOrder);
  latestProviderOrderRef.current = providerOrder;
  const observedProviderIdsRef = useRef<{
    dataOwnerId: string | null;
    ids: Set<string>;
  }>({ dataOwnerId, ids: new Set<string>() });
  // 向导:null = 关;{ entry } = 打开(entry 指定直达的供应商,来自检测建议)。
  const [speechProvider, setSpeechProvider] = useState<{ provider: ProviderView; owner: string | null; generation: number | null; mode?: 'realtime' } | null>(null);
  const [wizard, setWizard] = useState<null | { entry?: WizardEntry; detected?: DetectedProviderDraft }>(null);
  // 自定义供应商完整表单(编辑,或从向导「自定义端点」进入新建)。
  const [dialog, setDialog] = useState<
    | null
    | { mode: 'create'; draft?: DetectedProviderDraft }
    | {
        mode: 'edit';
        config: CustomProviderConfig;
        focusAgent?: AgentKind;
      }
  >(null);
  const [focusedModel, setFocusedModel] = useState<{
    providerId: string;
    modelId: string;
    agent?: AgentKind;
  } | null>(null);
  const [providerImportId, setProviderImportId] = useState<string | string[] | null>(null);
  const closeProviderImport = useCallback(() => setProviderImportId(null), []);
  const finishProviderImport = useCallback(
    (providerId: string) => {
      setProviderImportId(null);
      selectProvider(providerId);
      refetch();
    },
    [refetch, selectProvider],
  );
  const addProviderButtonRef = useRef<HTMLButtonElement>(null);
  const [detections, setDetections] = useState<LocalCliDetection[]>([]);
  const [rediscovering, setRediscovering] = useState(false);
  const [refreshingProviderId, setRefreshingProviderId] = useState<string | null>(null);
  // React state 负责渲染反馈；ref 才是同一事件循环内立即生效的互斥锁，防止双击在
  // disabled 状态提交到 DOM 前启动两条刷新。
  const refreshingProviderIdRef = useRef<string | null>(null);
  const beginProviderRefresh = useCallback((providerId: string): boolean => {
    if (refreshingProviderIdRef.current !== null) return false;
    refreshingProviderIdRef.current = providerId;
    setRefreshingProviderId(providerId);
    return true;
  }, []);
  const finishProviderRefresh = useCallback((providerId: string): void => {
    if (refreshingProviderIdRef.current !== providerId) return;
    refreshingProviderIdRef.current = null;
    setRefreshingProviderId(null);
  }, []);
  // #11298: models a complete refresh no longer found upstream, awaiting the user's choice.
  const [withdrawnReview, setWithdrawnReview] = useState<WithdrawnModelsOwnedReview | null>(null);
  const [removingWithdrawn, setRemovingWithdrawn] = useState(false);
  // A newer refresh supersedes the previous prompt; its list may already be stale.
  const withdrawnToastIdRef = useRef<string | null>(null);

  // 进入「模型供应商」页时只上报一个静默刷新提示。是否真正访问上游由 Main
  // 根据连接状态、30 分钟冷却和全局 in-flight 决定，失败不打扰用户。
  useEffect(() => {
    if (!can('refreshModels')) return;
    void pageApi.maker
      .requestProviderModelsAutoRefresh('providers-open')
      .catch(() => undefined);
  }, []);

  // 本机 CLI 扫描:挂载时一次(失败静默空数组;检测建议是增强,不是依赖)。
  useEffect(() => {
    if (!can('cliScan')) return;
    let cancelled = false;
    void pageApi.maker
      .scanLocalCli()
      .then((r) => {
        if (!cancelled) setDetections(r.detections);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // SortableJS drop 后先由 React 乐观铺左栏可见顺序，等 PROVIDER_CHANGED 回来的 main
  // 快照与目标一致再清掉覆盖；隐藏项是否有持久化槽位只由 Main 判定，Renderer 不猜。
  const pendingProviderOrderIds =
    pendingProviderOrder && pendingProviderOrder.dataOwnerId === dataOwnerId
      ? pendingProviderOrder.ids
      : null;

  const byId = useMemo(() => {
    const map = new Map<string, ProviderView>();
    providers.forEach((p) => map.set(p.id, p));
    return map;
  }, [providers]);
  const geminiImages = byId.get('gemini');
  const geminiImageConnectionId = geminiImages?.geminiImageSettingsConnectionId;

  // 共享 provider 快照保持目录原序，避免显示偏好影响模型来源推导；只有设置页左栏
  // 应用 Main 并列下发的 owner-scoped 显示顺序。Cindy 登录引导与检测建议是伪行，
  // 不进入持久化顺序。
  // 自己另一台电脑已登录并开放的内置供应商：本机没登录过也列出，按「运行于」那台显示为可用。
  const borrowableIds = useMemo(
    () => new Set(ownRemoteProviders.filter(entry => !entry.group).map(entry => entry.provider.id)),
    [ownRemoteProviders],
  );
  const visibleProviders = useMemo(() => {
    const rows: ProviderView[] = [];
    for (const p of providers) {
      // Existing shares still need their original, selectively revocable management entry.
      if (p.removed || (p.subscriptionPoolAlias && !ownedShares.get(null)?.has(p.id))) continue;
      if (p.source === 'builtin') {
        // reconnect-required 视同占行:凭证失效 ≠ 用户断开,重连入口必须保留。
        // OpenAI 图像 key 与 ChatGPT OAuth 两套凭证解耦:imageModels 已声明时,
        // 即使未做 OAuth 登录也需占行以便配置 / 管理图像 key。
        const openaiHasImageCap = p.id === 'openai' && (p.imageModels?.length ?? 0) > 0;
        if (
          p.id === 'xd' ||
          p.connected ||
          // A provider created for subscription accounts stays listed while signed out, so its
          // accounts can be signed in again or the provider deleted (2026-11-13).
          !!p.subscriptionPool ||
          p.removed === false ||
          (p.id === 'openai' && openaiReconnectRequired) ||
          openaiHasImageCap ||
          (borrowableIds.has(p.id) && p.agents.length > 0 && !p.suspended)
        ) {
          rows.push(p);
        }
        continue;
      }
      if (isOrganizationManagedProvider(p)) {
        rows.push(p);
        continue;
      }
      if (
        p.source === 'user' &&
        (p.id === MANAGED_OLLAMA_PROVIDER_ID ||
          p.id === MANAGED_LLAMACPP_PROVIDER_ID ||
          p.id === MANAGED_LMSTUDIO_PROVIDER_ID ||
          p.id === geminiImageConnectionId ||
          providerHasModels(p) ||
          // Suspension gates actions, not the empty connection's enable entry.
          !!providerSpeechSetup({ ...p, suspended: false }) ||
          (p.auth.method === 'oauth' && (!!p.auth.oauth || !!p.auth.native)))
      ) {
        rows.push(p);
      }
    }
    return rows;
  }, [providers, openaiReconnectRequired, borrowableIds, ownedShares, geminiImageConnectionId]);

  const orderedVisibleProviders = useMemo(
    () => applyProviderOrder(visibleProviders, providerOrder),
    [providerOrder, visibleProviders],
  );

  const listProviders = useMemo(
    () =>
      pendingProviderOrderIds
        ? applyProviderOrder(orderedVisibleProviders, pendingProviderOrderIds)
        : orderedVisibleProviders,
    [orderedVisibleProviders, pendingProviderOrderIds],
  );
  const { sharedLocalProviders, ordinaryLocalProviders, sharedRemoteProviders, ordinaryRemoteProviders, localDuplicates, listedFolds } = useMemo(() => {
    const sharedLocalProviders = listProviders.filter(provider => ownedShares.get(null)?.has(provider.id));
    const localBase = listProviders.filter(provider => !ownedShares.get(null)?.has(provider.id));
    const localExempt = (providerId: string) => !providerGroups.ready || !!providerGroups.groups[providerId];
    // Which equal account connection a folded row opens (its account list lives on the root row).
    const localDuplicates = duplicateSubscriptionProviders(localBase.filter(provider => !localExempt(provider.id)));
    const sharedRemoteProviders = ownRemoteProviders.filter(entry => ownedShares.get(entry.deviceId)?.has(entry.provider.id));
    const unsharedRemoteProviders = ownRemoteProviders.filter(entry => !ownedShares.get(entry.deviceId)?.has(entry.provider.id));
    // Same rule as both model pickers: an equal source is listed once; this computer's entry represents it.
    const listedFolds = listedSourceFolds({
      base: localBase,
      baseExempt: localExempt,
      others: [...new Set(unsharedRemoteProviders.map(entry => entry.deviceId))].map(deviceId => ({
        deviceId, providers: unsharedRemoteProviders.filter(entry => entry.deviceId === deviceId).map(entry => entry.provider),
      })),
    });
    const ordinaryLocalProviders = localBase.filter(provider => !listedFolds.hiddenBase.has(provider.id));
    const ordinaryRemoteProviders = unsharedRemoteProviders.filter(entry => !listedFolds.hiddenOther.get(entry.deviceId)?.has(entry.provider.id));
    return { sharedLocalProviders, ordinaryLocalProviders, sharedRemoteProviders, ordinaryRemoteProviders, localDuplicates, listedFolds };
  }, [listProviders, ownedShares, providerGroups.ready, providerGroups.groups, ownRemoteProviders]);

  useEffect(() => {
    if (pendingProviderOrder && pendingProviderOrder.dataOwnerId !== dataOwnerId) {
      providerOrderMutationRef.current += 1;
      setPendingProviderOrder(null);
      return;
    }
    if (!pendingProviderOrderIds) return;
    const incomingIds = orderedVisibleProviders.map((provider) => provider.id);
    const sameCatalog =
      incomingIds.length === pendingProviderOrderIds.length &&
      incomingIds.every((id) => pendingProviderOrderIds.includes(id));
    // 每次权威快照都会携带新的 providerOrder 数组引用。写结束后首个新快照无论顺序
    // 是否仍等于本窗口目标，都要结束 pending：另一窗口可能已经成为最后写入者。
    const hasSnapshotAfterMutation =
      pendingProviderOrder?.providerOrderAtMutationEnd !== undefined &&
      providerOrder !== pendingProviderOrder.providerOrderAtMutationEnd;
    if (
      !sameCatalog ||
      incomingIds.every((id, index) => id === pendingProviderOrderIds[index]) ||
      hasSnapshotAfterMutation
    ) {
      setPendingProviderOrder(null);
    }
  }, [
    dataOwnerId,
    orderedVisibleProviders,
    pendingProviderOrder,
    pendingProviderOrderIds,
    providerOrder,
  ]);

  // Main 只持久化曾经真正进入过左栏的供应商。自动观察只逐个提交权威快照里缺失的
  // 新项：singleton 写入只会追加，另一窗口刚保存的显式排序不会被旧快照重排。
  // 已记录但暂时隐藏的项由 store 保留，因此断开重连不会丢失用户排位。
  useEffect(() => {
    if (observedProviderIdsRef.current.dataOwnerId !== dataOwnerId) {
      observedProviderIdsRef.current = { dataOwnerId, ids: new Set<string>() };
    }
    const observedProviderIds = observedProviderIdsRef.current.ids;
    const visibleIds = listProviders.map((provider) => provider.id);
    const persistedIds = new Set(providerOrder);
    const unrecordedIds = visibleIds.filter(
      (id) => !observedProviderIds.has(id) && !persistedIds.has(id),
    );
    visibleIds.forEach((id) => observedProviderIds.add(id));
    // Only this computer records on sight: opening another device's page changes nothing there.
    if (unrecordedIds.length === 0 || ownerGeneration === null || !can('order') || target.kind !== 'local') return;
    void Promise.all(
      unrecordedIds.map((id) =>
        pageApi.maker.setProviderOrder(dataOwnerId, ownerGeneration, [id]),
      ),
    ).catch(() => toast.error(t('settings.providers.order.saveFailed')));
  }, [dataOwnerId, listProviders, ownerGeneration, providerOrder, t]);

  const persistVisibleProviderOrder = useCallback(
    (reorderedVisibleIds: string[]): void => {
      const currentIds = listProviders.map((provider) => provider.id);
      if (reorderedVisibleIds.every((id, index) => id === currentIds[index])) return;
      if (ownerGeneration === null) return;
      if (
        selectedId !== CINDY_SIGNIN_ID &&
        !listProviders.some((provider) => provider.id === selectedId) &&
        listProviders[0]
      ) {
        setSelectedId(listProviders[0].id);
      }
      const generation = ++providerOrderMutationRef.current;
      setPendingProviderOrder({ dataOwnerId, ids: reorderedVisibleIds });
      void pageApi.maker
        .setProviderOrder(dataOwnerId, ownerGeneration, reorderedVisibleIds)
        .then(() => {
          if (providerOrderMutationRef.current !== generation) return;
          setPendingProviderOrder((current) =>
            current?.dataOwnerId === dataOwnerId
              ? {
                  ...current,
                  providerOrderAtMutationEnd: latestProviderOrderRef.current,
                }
              : current,
          );
          refetch();
        })
        .catch(() => {
          if (providerOrderMutationRef.current !== generation) return;
          setPendingProviderOrder(null);
          toast.error(t('settings.providers.order.saveFailed'));
        });
    },
    [dataOwnerId, listProviders, ownerGeneration, refetch, selectedId, t],
  );

  const moveProviderWithKeyboard = useCallback(
    (providerId: string, delta: -1 | 1, currentIds: readonly string[]): void => {
      // 在**所在的那一段**里移动(常规 / 我分享的 / 已隐藏 / 已停用):相邻的是屏幕上相邻的那一行。
      const index = currentIds.indexOf(providerId);
      const nextIndex = index + delta;
      if (index < 0 || nextIndex < 0 || nextIndex >= currentIds.length) return;
      const nextIds = [...currentIds];
      const [moved] = nextIds.splice(index, 1);
      nextIds.splice(nextIndex, 0, moved!);
      const sectionIds = new Set(currentIds);
      let sectionIndex = 0;
      persistVisibleProviderOrder(listProviders.map(provider => sectionIds.has(provider.id) ? nextIds[sectionIndex++]! : provider.id));
      const provider = byId.get(providerId);
      setOrderAnnouncement(
        t('settings.providers.order.moved', {
          provider: provider ? providerDisplayName(provider, t) : providerId,
          position: nextIndex + 1,
          total: currentIds.length,
        }),
      );
    },
    [byId, listProviders, persistVisibleProviderOrder, t],
  );

  // 检测建议:CLI 已安装 + 对应渠道存在于目录 + 未连接,且**未以任何形态占行**
  // (OpenAI reconnect-required 已在主列表时,不再重复出建议行)。
  const suggestions = useMemo(() => {
    const listedIds = new Set(listProviders.map((p) => p.id));
    return detections
      .filter((d) => d.installed && !listedIds.has(d.providerId))
      .map((d) => ({ detection: d, provider: byId.get(d.providerId) }))
      .filter(
        (s): s is { detection: LocalCliDetection; provider: ProviderView } =>
          !!s.provider && !s.provider.connected && !s.provider.removed,
      );
  }, [detections, byId, listProviders]);

  /**
   * 深链定位(?connect=<id> / ?wizard=1 / ?import=<opaque-id>):providers
   * 就绪后一次性消费,消费即从 URL 摘除(replace,防返回/刷新重复触发)。
   *   - connect 命中左栏占行的供应商(如 xd)→ 直接选中;
   *   - connect 命中目录内置渠道 → 向导直达该渠道授权步;
   *   - 其余 id 视为 preset id → 向导 preset 直达(presets 异步匹配,未命中回落目录页);
   *   - wizard=1 → 打开向导目录第一步。
   */
  const [searchParams, setSearchParams] = useSearchParams();
  // 分享管理页深链(?shareProvider=<id>，来自审批通知)：一次性消费并从 URL 摘除。
  useEffect(() => {
    const target = searchParams.get(PROVIDER_SHARE_MANAGE_PARAM);
    if (!target) return;
    setShareManageProviderId(target);
    setShareManageRemote(null);
    setShareManageRemoteEngine(null);
    const next = new URLSearchParams(searchParams);
    next.delete(PROVIDER_SHARE_MANAGE_PARAM);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  // 智能路由详情深链(?tab=model-groups&route=<id>)：原子切到智能路由页并一次性摘除 route 参数（避免与 tab 切换竞态或残留空值）。
  useEffect(() => {
    if (!searchParams.has('route')) return;
    const routeId = searchParams.get('route')?.trim() ?? '';
    if (routeId) setRoutingRouteFocus({ routeId, at: Date.now() });
    const next = new URLSearchParams(searchParams);
    next.delete('route');
    if (routeId && !routing) {
      next.delete('section');
      next.set('tab', 'model-groups');
    }
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, routing]);
  // 分享来的供应商深链(?receivedShare=<shareId>，来自模型选择器底部「配置模型」)：等分享列表到了再消费
  // 并从 URL 摘除；这条分享已不在列表里(刚被撤销或退出)时只停在供应商页。设备互联断开或换账号时 main
  // 会先推一份空列表表示「暂时读不到」(providerShareStore 同一口径)，这时保留参数，等列表回来再选中；
  // 等待期间用户自己改选了别的，就放弃这次跳转，不在列表回来时把右栏切走。
  const selectionKey = `${selectedId ?? ''}\n${selectedShareId ?? ''}\n${selectedRemoteKey ?? ''}\n${selectedEngineKey ?? ''}`;
  // 打开模型供应商页时，智能路由里有路由就先落在智能路由(2026-11-29 用户裁决)。只在这次打开没指名要看什么时这样做：
  // 带着连接、导入、分享、插件引擎等深链，或设置搜索指向本页的某一项，照旧去那里。在页面里来回切换不算打开。
  // 路由配置已读到时首帧即按智能路由渲染（并同步 URL），还没读到时右栏先不露出排名第一的供应商，等读到再定；
  // 等待期间用户已经在页面上点过或按过键，就不再替他换。
  const smartRouting = can('smartRouting');
  const [openOnRouting, setOpenOnRouting] = useState(() => smartRouting && !routing && Boolean(onRoutingChange)
    && searchEntry?.tab !== 'providers'
    && !PROVIDER_PAGE_TARGET_PARAMS.some((key) => searchParams.has(key)));
  const {
    config: openRoutingConfig,
    loaded: openRoutingLoaded,
    loadFailed: openRoutingFailed = false,
  } = pageHooks.useModelGroups(openOnRouting);
  const autoOpenRouting = openOnRouting && openRoutingLoaded && hasSmartRoutes(openRoutingConfig);
  const awaitingOpenRouting = openOnRouting && !openRoutingLoaded && !openRoutingFailed;
  const effectiveRouting = smartRouting && (routing || autoOpenRouting);
  const hideProviderSelection = effectiveRouting || awaitingOpenRouting;
  // 进过一次智能路由就一直留着那一格(见右栏)；没进过时不加载它。
  const [routingVisited, setRoutingVisited] = useState(effectiveRouting);
  if (effectiveRouting && !routingVisited) setRoutingVisited(true);
  // 准备默认落到智能路由时，趁读配置的空档先把智能路由模块预取回来，避免路由读完后再串行等分包。
  useEffect(() => {
    if (!smartRouting || (!openOnRouting && !routing)) return;
    void loadModelGroupsSection().catch(() => undefined);
    void loadOtherModelSettings().catch(() => undefined);
  }, [openOnRouting, routing]);
  // 从智能路由点某个供应商进来(2026-11-28 用户裁决)：右栏换成它的详情，上方给一个「返回智能路由」，回到路由页原来的位置
  // (那一格一直留着，打开的路由详情与滚动位置都在)。记下点进来时选中的是谁：之后用户自己在左栏换了别的，
  // 就不再是「从智能路由进来的那一页」，返回入口随之消失。
  const routingReturn = useRoutingReturn(effectiveRouting, selectionKey);
  const openRoutingRequestedRef = useRef(false);
  useEffect(() => {
    if (!openOnRouting) return;
    if (routing || openRoutingFailed) {
      setOpenOnRouting(false);
      return;
    }
    if (!openRoutingLoaded) return;
    if (hasSmartRoutes(openRoutingConfig)) {
      if (!openRoutingRequestedRef.current) {
        openRoutingRequestedRef.current = true;
        onRoutingChange?.(true);
      }
      return;
    }
    setOpenOnRouting(false);
  }, [openOnRouting, openRoutingLoaded, openRoutingFailed, openRoutingConfig, routing, onRoutingChange]);
  const userActedOnOpen = useCallback(() => setOpenOnRouting(false), []);
  const routingReturnShown = routingReturn.shown;
  const endRoutingReturn = routingReturn.end;
  const beginRoutingReturn = routingReturn.begin;
  const backToRouting = useCallback(() => {
    endRoutingReturn();
    onRoutingChange?.(true);
  }, [endRoutingReturn, onRoutingChange]);
  /** 智能路由里的一个来源在这一页有没有详情可看：有就返回打开它的函数。本机的供应商与插件引擎、自己其他电脑上的、别人分享来的各有各的详情。 */
  const providerOpener = useCallback((source: { providerId: string; agentDeviceId?: string }): (() => void) | null => {
    if (!onRoutingChange) return null;
    let open: (() => string) | null = null;
    const shareId = providerShareIdOfAgentDeviceId(source.agentDeviceId);
    if (!source.agentDeviceId) {
      const engineKey = pluginEngineKeyFromProviderId(source.providerId);
      if (engineKey) {
        if (!pluginEngines.some((engine) => engine.key === engineKey)) return null;
        open = () => { selectEngine(engineKey); return `${selectedId ?? ''}\n\n\n${engineKey}`; };
      } else {
        if (!byId.has(source.providerId)) return null;
        open = () => { selectProvider(source.providerId); return `${source.providerId}\n\n\n`; };
      }
    } else if (shareId) {
      if (!receivedShares.some((share) => share.shareId === shareId)) return null;
      open = () => { selectShare(shareId); return `${selectedId ?? ''}\n${shareId}\n\n`; };
    } else if (pluginEngineKeyFromProviderId(source.providerId)) {
      const entry = remotePluginEngines.find((item) => item.deviceId === source.agentDeviceId && item.engine.providerId === source.providerId);
      if (!entry) return null;
      open = () => { selectEngine(entry.key); return `${selectedId ?? ''}\n\n\n${entry.key}`; };
    } else {
      const entry = ownRemoteProviders.find((item) => item.deviceId === source.agentDeviceId && item.provider.id === source.providerId);
      if (!entry) return null;
      open = () => { selectRemote(entry.key); return `${selectedId ?? ''}\n\n${entry.key}\n`; };
    }
    return () => {
      setFocusedModel(null);
      beginRoutingReturn(open());
      onRoutingChange(false);
    };
  }, [beginRoutingReturn, byId, onRoutingChange, ownRemoteProviders, pluginEngines, receivedShares, remotePluginEngines, selectEngine, selectProvider, selectRemote, selectShare, selectedId]);
  const receivedShareWaitRef = useRef<string | null>(null);
  useEffect(() => {
    const target = searchParams.get(PROVIDER_SHARE_RECEIVED_PARAM);
    if (!target) {
      receivedShareWaitRef.current = null;
      return;
    }
    const waiting = !receivedSharesLoaded || receivedShares.length === 0;
    const userMoved = receivedShareWaitRef.current !== null && receivedShareWaitRef.current !== selectionKey;
    if (waiting && !userMoved) {
      receivedShareWaitRef.current ??= selectionKey;
      return;
    }
    receivedShareWaitRef.current = null;
    if (!userMoved && receivedShares.some((share) => share.shareId === target)) {
      setShareManageProviderId(null);
      setShareManageRemote(null);
      setShareManageRemoteEngine(null);
      setFocusedModel(null);
      selectShare(target);
    }
    const next = new URLSearchParams(searchParams);
    next.delete(PROVIDER_SHARE_RECEIVED_PARAM);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, receivedSharesLoaded, receivedShares, selectShare, selectionKey]);
  // 插件引擎深链(?pluginEngine=<引擎 key>，来自插件设置页的「在模型供应商里管理」)：等本次读到的引擎列表到了
  // 再消费并从 URL 摘除；这个引擎不在列表里(插件刚停用)时只停在供应商页。列表仓在没人订阅时保留上次的列表，
  // 所以进页面那一刻看到的可能是旧的(刚启用的引擎不在里面)，也可能本来就是空的——两种都不能凭长度判断，
  // 以 usePluginEnginesSettled 为准。等待期间用户自己改选了别的，就放弃这次跳转。
  // 来源不提供插件引擎时不订阅这台电脑的引擎列表，也没有要等的列表。
  const pluginEnginesSettled = pageHooks.usePluginEnginesSettled(can('pluginEngines')) || !can('pluginEngines');
  const pluginEngineWaitRef = useRef<string | null>(null);
  useEffect(() => {
    const target = searchParams.get(PLUGIN_ENGINE_SETTINGS_PARAM);
    if (!target) {
      pluginEngineWaitRef.current = null;
      return;
    }
    const waiting = !pluginEnginesSettled;
    const userMoved = pluginEngineWaitRef.current !== null && pluginEngineWaitRef.current !== selectionKey;
    if (waiting && !userMoved) {
      pluginEngineWaitRef.current ??= selectionKey;
      return;
    }
    pluginEngineWaitRef.current = null;
    if (!userMoved && pluginEngines.some((engine) => engine.key === target)) {
      setShareManageProviderId(null);
      setFocusedModel(null);
      selectEngine(target);
    }
    const next = new URLSearchParams(searchParams);
    next.delete(PLUGIN_ENGINE_SETTINGS_PARAM);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, pluginEngines, pluginEnginesSettled, selectEngine, selectionKey]);
  useEffect(() => {
    if (loading) return;
    const connect = searchParams.get('connect');
    const wizardFlag = searchParams.get('wizard');
    const model = searchParams.get('model')?.trim() || null;
    const agentParam = searchParams.get('agent');
    const agent =
      agentParam === 'claude-code' || agentParam === 'codex' || agentParam === 'pi'
        ? agentParam
        : undefined;
    const importId = searchParams.get('import');
    if (!connect && !wizardFlag && !importId) return;
    // 这些深链要显示供应商主页或弹窗：先离开分享管理页，不能被它挡住。
    setShareManageProviderId(null);
    setShareManageRemote(null);
    setShareManageRemoteEngine(null);
    // 不用一次性 ref:消费后立即删参(下方 replace)即防重放;组件常驻期间
    // 再次带参导航(如二次深链)仍应生效(review 反馈)。
    if (importId) {
      setProviderImportId(importId);
    } else if (connect) {
      const target = byId.get(connect);
      if (listProviders.some((p) => p.id === connect)) {
        selectProvider(connect);
        setFocusedModel(
          model ? { providerId: connect, modelId: model, ...(agent ? { agent } : {}) } : null,
        );
      } else if (connect === 'xd') {
        // 无账号会话目录不含 xd → 落到登录引导行(不能当 preset 交给向导)。
        selectProvider(CINDY_SIGNIN_ID);
      } else if (connect === MANAGED_OLLAMA_PROVIDER_ID) {
        setWizard({});
      } else if (target && target.source === 'builtin') {
        setWizard({ entry: { kind: 'builtin', providerId: connect } });
      } else {
        setWizard({ entry: { kind: 'preset', presetId: connect } });
      }
    } else {
      setWizard({});
    }
    const next = new URLSearchParams(searchParams);
    next.delete('connect');
    next.delete('wizard');
    next.delete('model');
    next.delete('agent');
    next.delete('import');
    setSearchParams(next, { replace: true });
  }, [loading, searchParams, setSearchParams, byId, listProviders, selectProvider]);

  // Cindy AI 登录引导:无账号会话目录不含 xd(见 CindySigninRow 头注释),置顶
  // 引导行;列表为空时默认选中它(右栏直接展示登录引导,不留「点击添加」空态)。
  const showCindySignin = !byId.has('xd');
  const cindySigninActive =
    showCindySignin &&
    (selectedId === CINDY_SIGNIN_ID || (selectedId == null && listProviders.length === 0));

  // 选中项:默认第一行;所选供应商被删除/消失时回退第一行(不留空详情)。
  const defaultSelectedIdRef = useRef<string | null>(null);
  const effectiveSelected = useMemo(() => {
    // 默认落在还在用的供应商上:已隐藏 / 已停用的收在折叠分组里,默认选中它们会一打开就把分组撑开。
    // 但正在看的那一个被隐藏 / 停用时不能跳走(详情里的说明条和恢复入口就在它身上),
    // 所以默认选中是粘住的:先认上一次显示的那一个。
    const selected = listProviders.find((p) => p.id === selectedId)
      ?? listProviders.find((p) => p.id === defaultSelectedIdRef.current)
      ?? listProviders.find((p) => !p.suspended && !p.hidden)
      ?? listProviders[0] ?? null;
    defaultSelectedIdRef.current = selected?.id ?? null;
    // Pool connection state covers all its accounts; native auth only describes the legacy default login.
    return selected?.id === 'openai'
      ? {
          ...selected,
          connected: openaiPoolState && openaiPoolState.dataOwnerId === dataOwnerId
            ? openaiPoolState.connected
            : selected.subscriptionAccountPool === 'openai'
              ? selected.connected
              : isChatGptConnectionConnected(codexAuth.state, selected.connected),
        }
      : selected;
  }, [selectedId, listProviders, codexAuth.state, openaiPoolState, dataOwnerId]);
  const managesGeminiImages = effectiveSelected?.source === 'user' &&
    effectiveSelected.id === geminiImageConnectionId && (geminiImages?.imageModels?.length ?? 0) > 0;
  const modelsProvider = effectiveSelected?.id === 'gemini' && geminiImageConnectionId !== undefined
    ? { ...effectiveSelected, imageModels: undefined }
    : effectiveSelected;
  const selectedAccountRoot = effectiveSelected ? localDuplicates.get(effectiveSelected.id) ?? effectiveSelected.id : null;
  const selectedAccountConnections = listProviders.filter(provider => provider.id === selectedAccountRoot || localDuplicates.get(provider.id) === selectedAccountRoot);
  const selectedBorrow = pageHooks.useProviderBorrow(effectiveSelected);
  // 借用时模型区整块换成「运行于」那台电脑的清单；本机目录、发现失败与刷新都不适用。
  const selectedBorrowedModels = selectedBorrow.borrowed && selectedBorrow.borrowedCatalog
    ? { device: selectedBorrow.borrowed, catalog: selectedBorrow.borrowedCatalog }
    : null;

  const handleDelete = useCallback(
    async (p: ProviderView) => {
      try {
        const scope = await pageApi.maker.listProviders();
        const ok = await confirm({
          title: t('settings.providers.custom.deleteConfirm.title'),
          description: t('settings.providers.custom.deleteConfirm.description', { name: p.name }),
          confirmText: t('settings.providers.custom.deleteConfirm.confirm'),
          cancelText: t('settings.providers.custom.deleteConfirm.cancel'),
        });
        if (!ok) return;
        if (!(await confirmProviderChange((options) => pageApi.customProviders.delete(p.id, scope, options))))
          return;
        toast.success(t('settings.providers.custom.toast.deleted'));
      } catch (error) {
        toast.error(customProviderPartialSaveMessage(error, t) ?? t('settings.providers.custom.toast.deleteFailed'));
      }
    },
    [confirm, confirmProviderChange, t],
  );

  const handleDeleteOllama = useCallback(async () => {
    try {
      const scope = await pageApi.maker.listProviders();
      const ok = await confirm({
        title: t('settings.providers.local.deleteConfirmTitle'),
        description: t('settings.providers.local.deleteConfirmBody'),
        confirmText: t('settings.providers.custom.deleteConfirm.confirm'),
        cancelText: t('settings.providers.custom.deleteConfirm.cancel'),
      });
      if (!ok) return;
      await pageApi.customProviders.delete(MANAGED_OLLAMA_PROVIDER_ID, scope);
      toast.success(t('settings.providers.custom.toast.deleted'));
    } catch {
      toast.error(t('settings.providers.custom.toast.deleteFailed'));
    }
  }, [confirm, t]);

  /**
   * 自定义供应商「刷新模型」:读回各 runtime 密钥 → fetchProviderModels →
   * additions-only 合并进配置;已确认的 API Key 连接缺少语音型号时补一个参考。
   * 已有型号及其显式可见性不变;后台自动刷新不补参考型号。
   */
  const handleRefreshModels = useCallback(
    async (p: ProviderView) => {
      if (!beginProviderRefresh(p.id)) return;
      if (withdrawnToastIdRef.current) toast.dismiss(withdrawnToastIdRef.current);
      withdrawnToastIdRef.current = null;
      setWithdrawnReview(null);
      try {
        const config = providerViewToCustomProviderConfig(p);
        let added = 0;
        let failureCode: ProviderErrorCode | undefined;
        let flashAccessRevoked = false;
        const refreshedAgents = new Set<AgentKind>();
        // Withdrawal is only judged for API key connections when every configured runtime
        // returned a complete catalog; OAuth discovery stays additions-only.
        let catalogsComplete = p.auth.method === 'apiKey';
        let withdrawnSuspicious = false;
        const withdrawn = new Map<string, { id: string; name: string; agents: AgentKind[] }>();
        const absentByAgent = new Map<AgentKind, Set<string>>();
        // Main accepts new listing markers only with a receipt still matching this connection.
        const listingReceipts: Partial<Record<AgentKind, string>> = {};
        const refreshBatch = crypto.randomUUID();
        const batch = await pageApi.customProviders.fetchModelsForRefresh(p, config);
        for (const agent of p.agents) {
          const rt = config.runtimes[agent];
          if (!rt?.baseUrl) continue;
          const authMethod =
            p.auth.method === 'none' ? 'none' : p.auth.method === 'oauth' ? 'oauth' : 'apiKey';
          const apiKey = !batch && authMethod === 'apiKey' ? await pageApi.customProviders.readKey(p.id, agent) : null;
          // 鉴权请求头是 main-only 密文,renderer 不回读;交由 main 按 savedProviderId
          // 注入已存请求头(否则仅靠请求头鉴权的端点刷新会因缺头 401,codex review)。
          const r = batch?.find(entry => entry.agent === agent)?.result ?? await pageApi.maker.fetchProviderModels({
            agent,
            baseUrl: rt.baseUrl,
            authMethod,
            ...(rt.wireProtocol ? { wireProtocol: rt.wireProtocol } : {}),
            modelsUrl: rt.modelsUrl ?? null,
            apiKey,
            savedProviderId: p.id,
            ...((isGlmApiBase(rt.baseUrl) || isGlmPresetRoute(rt.baseUrl, rt.catalogPresetId)) && { refreshBatch }),
          });
          if (r.glmFlashProbe === 'unavailable' && rt.models.some(hasGlmFlashDiscovery)) {
            rt.models = rt.models.map(clearGlmFlashDiscovery);
            flashAccessRevoked = true;
          }
          if (!r.ok || !r.models) {
            // Prefer actionable authentication recovery when every runtime fails.
            // Partial success still follows the existing merge/save path below.
            if (!failureCode || failureCode === 'UNKNOWN' || r.code === 'AUTH_INVALID') failureCode = r.code;
            catalogsComplete = false;
            continue;
          }
          if (p.auth.native) {
            toast.success(t('settings.providers.models.refreshDone'));
            refetch();
            return;
          }
          refreshedAgents.add(agent);
          if (r.listingReceipt) listingReceipts[agent] = r.listingReceipt;
          const openRouterCatalog = /^https:\/\/openrouter\.ai\/api(?:\/v1)?\/?$/.test(rt.baseUrl)
            ? (rt.modelsUrl ?? 'https://openrouter.ai/api/v1/models')
            : undefined;
          const merged = appendDiscoveredCustomProviderModels(
            rt.models,
            r.models,
            openRouterCatalog,
          );
          rt.models = merged.models;
          added += merged.addedIds.length;
          if (r.complete !== true) {
            catalogsComplete = false;
          } else {
            const result = findWithdrawnCustomProviderModels(
              r.glmFlashProbe === 'unknown' ? merged.models.filter(model => model.id !== GLM_REALTIME_FLASH) : merged.models,
              r.models,
            );
            withdrawnSuspicious ||= result.suspicious;
            absentByAgent.set(agent, new Set(result.withdrawn.map((model) => model.id)));
            for (const model of result.withdrawn) {
              const entry = withdrawn.get(model.id);
              if (entry) entry.agents.push(agent);
              else withdrawn.set(model.id, { id: model.id, name: model.name || model.id, agents: [agent] });
            }
          }
        }
        // Absence receipts (#11298): Main removes only rows still carrying one. Write them
        // only when every runtime returned a complete catalog; any failed or partial
        // runtime voids all existing receipts, since a model may sit on an unread page.
        for (const agent of Object.keys(config.runtimes) as AgentKind[]) {
          const runtime = config.runtimes[agent];
          if (!runtime) continue;
          const absent = catalogsComplete ? absentByAgent.get(agent) : undefined;
          runtime.models = runtime.models.map(({ missingUpstream: _missing, ...model }) =>
            absent?.has(model.id) ? { ...model, missingUpstream: true as const } : model);
        }
        if (!refreshedAgents.size) {
          if (flashAccessRevoked) {
            const saved = await confirmProviderChange(options => pageApi.customProviders.update(config, {}, options));
            if (!saved) return;
            refetch();
          }
          toast.error(t(failureCode === 'AUTH_INVALID' && p.auth.method === 'oauth'
            ? 'settings.providers.models.refreshReconnect'
            : failureCode && failureCode !== 'UNKNOWN'
              ? `providerError.${failureCode}`
              : 'settings.providers.models.refreshFailed'));
          return;
        }
        // Main owns the active Registry and classifies the complete discovery
        // result in the same save, without freezing defaults into user overrides.
        let speechReferenceAdded = false;
        const saved = await confirmProviderChange(async (options) => {
          const result = await pageApi.customProviders.update(config, {}, {
            ...options,
            ...(providerSpeechSetup(p) ? { speechReferenceRefreshAgents: [...refreshedAgents] } : {}),
            ...(Object.keys(listingReceipts).length ? { listingReceipts } : {}),
          });
          speechReferenceAdded = result.ok && result.speechReferenceAdded === true;
          return result;
        });
        if (!saved) return;
        if (catalogsComplete && withdrawn.size > 0) {
          const review: WithdrawnModelsOwnedReview = {
            providerId: p.id,
            providerName: providerDisplayName(p, t),
            models: [...withdrawn.values()],
            suspicious: withdrawnSuspicious,
            dataOwnerId,
            ownerGeneration,
          };
          if (speechReferenceAdded) toast.success(t('settings.providers.models.refreshSpeechAdded'));
          withdrawnToastIdRef.current = toast.info(
            withdrawnSuspicious
              ? added > 0
                ? t('settings.providers.models.withdrawn.refreshAddedSuspicious', { added, count: withdrawn.size })
                : t('settings.providers.models.withdrawn.refreshSuspicious', { count: withdrawn.size })
              : added > 0
                ? t('settings.providers.models.withdrawn.refreshAdded', { added, count: withdrawn.size })
                : t('settings.providers.models.withdrawn.refreshFound', { count: withdrawn.size }),
            {
              duration: 10_000,
              action: {
                label: t('settings.providers.models.withdrawn.review'),
                onClick: () => setWithdrawnReview(review),
              },
            },
          );
        } else if (speechReferenceAdded) {
          toast.success(t('settings.providers.models.refreshSpeechAdded'));
        } else if (added > 0) {
          toast.success(t('settings.providers.models.refreshAdded', { count: added }));
        } else {
          toast.success(t('settings.providers.models.refreshNoNew'));
        }
        refetch();
      } catch {
        toast.error(t('settings.providers.models.refreshFailed'));
      } finally {
        finishProviderRefresh(p.id);
      }
    },
    [beginProviderRefresh, confirmProviderChange, dataOwnerId, finishProviderRefresh, ownerGeneration, refetch, t],
  );

  /**
   * Remove the user-confirmed withdrawn models from every runtime in one save, then
   * clear their per-model visibility and disable choices so a model that returns
   * later follows defaults instead of a stale hidden/disabled state.
   */
  const removeWithdrawnModels = useCallback(
    async (modelIds: string[]) => {
      const review = withdrawnReview;
      // A refresh in flight will save a newer model list; never race it with this snapshot.
      if (!review || removingWithdrawn || refreshingProviderIdRef.current === review.providerId) return;
      const provider = providers.find((candidate) => candidate.id === review.providerId);
      if (!provider || review.dataOwnerId !== dataOwnerId || review.ownerGeneration !== ownerGeneration) {
        setWithdrawnReview(null);
        toast.error(t('settings.providers.models.withdrawn.removeFailed'));
        return;
      }
      setRemovingWithdrawn(true);
      // Preference cleanup must stay with the account that performed the removal.
      const owner = getDataOwnerGeneration();
      try {
        const chosen = new Set(modelIds);
        const targets = review.models.filter((model) => chosen.has(model.id))
          .flatMap((model) => model.agents.map((agent) => ({ agent, modelId: model.id })));
        // Main applies the review to the latest saved connection (PR #11550 review): a
        // page snapshot taken before this refresh's refetch, or edits from another window,
        // must not be overwritten, and rows no longer marked are kept.
        let removed: { agent: AgentKind; modelId: string }[] = [];
        let goneIds: string[] = [];
        const saved = await confirmProviderChange(async (options) => {
          const result = await pageApi.customProviders.update(providerViewToCustomProviderConfig(provider), {},
            { ...options, removeWithdrawnModels: targets });
          if (result.ok) {
            removed = result.withdrawnRemoved ?? [];
            goneIds = result.withdrawnGoneIds ?? [];
          }
          return result;
        });
        if (!saved) return;
        setWithdrawnReview(null);
        if (!isDataOwnerGenerationCurrent(owner)) {
          withdrawnLog.warn('withdrawn model cleanup skipped after account change', { count: removed.length });
          return;
        }
        refetch();
        if (removed.length === 0) {
          toast.info(t('settings.providers.models.withdrawn.stale'));
          return;
        }
        const removedIds = [...new Set(removed.map(({ modelId }) => modelId))];
        // Visibility is per runtime; the disable choice is provider-wide, so only clear
        // it for models no runtime still offers. The disable IPC accepts 512 IDs per call.
        const disableBatches: string[][] = [];
        // IDs longer than the disable IPC accepts (256) can never carry a disable choice.
        const disableIds = goneIds.filter((id) => id.length <= 256);
        for (let index = 0; index < disableIds.length; index += 512) disableBatches.push(disableIds.slice(index, index + 512));
        const cleanup = await Promise.allSettled([
          pageApi.resetModelVisibilities(provider.id, removed),
          ...disableBatches.map((modelIds) => pageApi.maker.setModelDisable({
            kind: 'model', providerId: provider.id, modelIds, disabled: false,
          })),
        ]);
        const cleanupIncomplete = cleanup.some((result) => result.status === 'rejected' || result.value === false);
        if (cleanupIncomplete) {
          withdrawnLog.warn('withdrawn model settings cleanup incomplete', { count: removedIds.length });
          toast.warning(t('settings.providers.models.withdrawn.cleanupIncomplete', { count: removedIds.length }));
        } else {
          toast.success(t('settings.providers.models.withdrawn.removed', { count: removedIds.length }));
        }
      } catch (error) {
        withdrawnLog.warn('withdrawn model removal failed', { error: error instanceof Error ? error.name : 'unknown' });
        toast.error(t('settings.providers.models.withdrawn.removeFailed'));
      } finally {
        setRemovingWithdrawn(false);
      }
    },
    [confirmProviderChange, dataOwnerId, ownerGeneration, providers, refetch, removingWithdrawn, t, withdrawnReview],
  );

  /**
   * Another device finds a custom provider's models itself, as its previous page did: keys and
   * request headers stay there, so the additions-only merge above cannot run here. Its answer
   * does not say whether a custom provider's list was fetched, so only a failure is reported.
   */
  const handleRefreshRemoteModels = useCallback(
    async (p: ProviderView) => {
      if (!beginProviderRefresh(p.id)) return;
      try {
        const result = await pageApi.maker.rediscoverModels(p.id);
        if (result?.ok === false) toast.error(t('settings.providers.models.refreshFailed'));
      } catch {
        toast.error(t('settings.providers.models.refreshFailed'));
      } finally {
        finishProviderRefresh(p.id);
        refetch();
      }
    },
    [beginProviderRefresh, finishProviderRefresh, refetch, t],
  );

  /** 内置四家复用 main 已有的 provider-specific 真源刷新，不在 Renderer 复制网络逻辑。 */
  const handleRefreshBuiltinModels = useCallback(
    async (p: ProviderView) => {
      if (!isBuiltinRefreshableProviderId(p.id) || !beginProviderRefresh(p.id)) return;
      try {
        await pageApi.maker.refreshBuiltinProviderModels(p.id);
        toast.success(t('settings.providers.models.refreshDone'));
        refetch();
      } catch (err) {
        // 目录拉取被禁用(XDT_DISABLE_MODELS_FETCH)时 main 根本没
        // 发起请求——这是预期内的跳过,用 info 如实提示,不和真实网络失败
        // 混为一谈地报「刷新失败,请稍后再试」。
        const ipcError = extractIpcError(err);
        if (ipcError?.code === 'MODEL_CATALOG_FETCH_DISABLED') {
          toast.info(t('settings.providers.models.refreshFetchDisabled'));
        } else {
          toast.error(t('settings.providers.models.refreshFailed'));
        }
      } finally {
        finishProviderRefresh(p.id);
      }
    },
    [beginProviderRefresh, finishProviderRefresh, refetch, t],
  );

  /**
   * 动态清单发现失败后的**用户主动**重试。
   *
   * host 只对暂时性失败(连不上 / 超时 / 上游 5xx)做有限次退避重试,地域拒绝、凭证被拒
   * 这类确定性答复一次都不重试 —— 重试只会把真正的原因藏起来。所以自动退避停手之后,
   * 这个按钮就是恢复入口:用户换好网络 / 代理出口后点一下即可,不必重启,并且会重开一轮
   * 退避。成功与否都由 main 广播 PROVIDER_CHANGED 驱动列表刷新:成功时清单直接出现在
   * 同一块区域,失败时理由就地更新 —— 两种结果都自解释,不再弹 toast 重复一遍(只有 IPC
   * 本身异常才需要额外提示)。
   */
  const handleRediscoverModels = useCallback(
    async (p: ProviderView) => {
      setRediscovering(true);
      try {
        await pageApi.maker.rediscoverModels(p.id);
        // 正常路径不 refetch:main 的发现流程会广播 PROVIDER_CHANGED,App 层监听已经触发
        // refreshLocalCatalogSnapshot。这里再拉一次等于每点一下重试就多做一整轮目录 +
        // capabilities 刷新,也和上面「刷新由广播驱动」的说明自相矛盾(PR #548 review)。
      } catch {
        // IPC 本身失败 = 没有广播可等,自己补一次拉取,免得 UI 停在旧快照。
        toast.error(t('settings.providers.models.refreshFailed'));
        refetch();
      } finally {
        setRediscovering(false);
      }
    },
    [refetch, t],
  );

  // Another device's list shows routes for display; its form needs the provider's full settings.
  const editConnection = async (p: ProviderView) => {
    if (!pageApi.readProvider) {
      setDialog({ mode: 'edit', config: providerViewToCustomProviderConfig(p) });
      return;
    }
    try {
      const view = await pageApi.readProvider(p.id);
      if (!view) throw new Error('NOT_FOUND');
      setDialog({ mode: 'edit', config: providerViewToCustomProviderConfig(view) });
    } catch {
      toast.error(t('cloudSettings.readFailed'));
    }
  };

  // 详情头部按供应商类型分派(鉴权逻辑与重构前一致)。
  const renderDetailHeader = (p: ProviderView, children: ReactNode): ReactNode => {
    if (isOrganizationManagedProvider(p)) return <ManagedProviderHeader key={p.id} provider={p} children={children} />;
    if (p.id === 'xd')
      return <XdGatewayHeader children={children} provider={p} onChanged={refetch} />;
    if (p.id === 'anthropic')
      return <NativeSubscriptionHeader key={p.id} children={children} provider={p} providerId="anthropic" onChanged={refetch} />;
    if (p.id === 'openai')
      return <NativeSubscriptionHeader key={p.id} children={children} provider={p} providerId="openai" onChanged={refetch} onPoolConnectionChange={onOpenaiPoolConnectionChange} />;
    if (p.id === 'xai') return <XaiHeader children={children} provider={p} onChanged={refetch} />;
    // Created subscription providers copy their built-in's fields; never treat them as that connection.
    if (p.subscriptionPool)
      return <CreatedSubscriptionHeader key={p.id} children={children} provider={p} kind={p.subscriptionPool} onChanged={refetch} />;
    if (p.source === 'builtin' && p.auth.method === 'apiKey' && isBuiltinApiKeyProviderId(p.id)) {
      return (
        <BuiltinApiKeyHeader children={children} key={p.id} provider={p} onChanged={refetch} />
      );
    }
    if (p.source === 'builtin') {
      if (supportsBuiltinConnectionManagement(p))
        return (
          <GenericOAuthHeader children={children} key={p.id} provider={p} onChanged={refetch} />
        );
      return (
        <DetailHeader
          children={children}
          icon={providerIcon(p, 18)}
          title={p.name}
          subtitle={providerSubtitleForDisplay(p, '')}
          provider={p}
        />
      );
    }
    if (isManagedLocalProvider(p.id)) {
      return (
        <LocalRuntimeHeader children={children} provider={p} onDelete={() => void (p.id === MANAGED_OLLAMA_PROVIDER_ID ? handleDeleteOllama() : handleDelete(p))} />
      );
    }
    return (
      <CustomProviderHeader
        children={children}
        key={p.id}
        provider={p}
        onChanged={refetch}
        onEdit={() => void editConnection(p)}
        onDelete={() => void handleDelete(p)}
      />
    );
  };

  // 「分享 {供应商}」管理页：设置内的子页面，返回回到该供应商的详情。只替换主体内容，
  // 下方的添加 / 编辑 / 导入弹窗层保持挂载，不会因打开管理页而丢失正在填写的内容。
  const shareManageIsPluginEngine = Boolean(shareManageProviderId && pluginEngineKeyFromProviderId(shareManageProviderId));
  const shareManagePluginEngine = shareManageIsPluginEngine && shareManageProviderId
    ? shareManageRemoteEngine?.engine ?? pluginEngines.find((engine) => engine.providerId === shareManageProviderId) ?? null
    : null;
  const shareManageProvider = shareManageRemote?.provider ?? (shareManageProviderId ? byId.get(shareManageProviderId) ?? null : null);
  // On another device's page its own providers are that device's.
  const pageDevice = target.kind === 'remote' ? target : null;
  const shareManageDeviceId = shareManageRemoteEngine?.deviceId ?? shareManageRemote?.deviceId ?? pageDevice?.deviceId;
  const shareManageDeviceName = shareManageRemoteEngine?.deviceName ?? shareManageRemote?.deviceName ?? pageDevice?.deviceName;
  const backFromSharing = () => {
    if (shareManageRemote) setSelectedRemoteKey(shareManageRemote.key);
    else if (shareManageRemoteEngine) selectEngine(shareManageRemoteEngine.key);
    else if (shareManagePluginEngine) selectEngine(shareManagePluginEngine.key);
    else if (!shareManageIsPluginEngine) setSelectedId(shareManageProviderId);
    setShareManageProviderId(null);
    setShareManageRemote(null);
    setShareManageRemoteEngine(null);
  };
  // 分享管理页盖在详情上面，先退它；没有它时，从智能路由进来的详情页按 Esc 回到智能路由。
  useSettingsSubpageBack(shareManageProviderId ? backFromSharing : routingReturnShown ? backToRouting : null);
  const shareManagePage = shareManageProviderId ? (
    <Suspense fallback={<div role="status" className="px-4 py-6 text-13 leading-[1.5] text-[var(--text-secondary)]">{t('ccAgent.common.loading')}</div>}>
    <ProviderShareManagePage
      key={`${shareManageDeviceId ?? 'local'}:${shareManageProviderId}`}
      providerId={shareManageProviderId}
      providerName={
        shareManageIsPluginEngine
          ? (shareManagePluginEngine?.name ?? shareManageProviderId)
          : (shareManageProvider ? providerDisplayName(shareManageProvider, t) : shareManageProviderId)
      }
      providerIcon={
        shareManageIsPluginEngine
          ? <PluginEngineIcon size={18} iconDataUrl={shareManagePluginEngine?.iconDataUrl} />
          : (shareManageProvider ? providerIcon(shareManageProvider, 18) : null)
      }
      deviceId={shareManageDeviceId}
      deviceName={shareManageDeviceName}
      initialGroup={shareManageRemote?.group}
      remoteProvider={shareManageRemote?.provider ?? (pageDevice ? shareManageProvider ?? undefined : undefined)}
      // 供应商还没加载出来时不判「未开放」；生成链接时 main 会再校验。
      gate={providerShareGate({
        remoteControlEnabled: shareManageDeviceId ? true : remoteControlEnabled,
        invocationEnabled: shareManageIsPluginEngine
          ? (shareManageRemoteEngine
              ? shareManageRemoteEngine.engine.remoteUse?.enabled !== false
              : (!shareManagePluginEngine || shareManagePluginEngine.remoteUse?.enabled === true))
          : (!shareManageProvider || shareManageProvider.remoteInvocationEnabled === true),
      })}
      onBack={backFromSharing}
    />
    </Suspense>
  ) : null;

  // ── 左栏分组:已隐藏 / 已停用各自收进一个默认折叠的分组 ─────────────────────
  // 常规列表只留还在模型选择器里出现的供应商;「我分享的供应商」保持原样(那是管理分享的入口)。
  const remoteHidden = (entry: OwnRemoteProvider) =>
    !entry.provider.suspended && remoteDisable.isHidden(entry.deviceId, entry.provider.id);
  const remoteEngineHidden = (entry: OwnRemotePluginEngine) =>
    !entry.engine.suspended && remoteDisable.isHidden(entry.deviceId, entry.engine.providerId);
  const activeLocalProviders = ordinaryLocalProviders.filter(provider => !provider.suspended && !provider.hidden);
  const hiddenLocalProviders = ordinaryLocalProviders.filter(provider => !provider.suspended && provider.hidden);
  const suspendedLocalProviders = ordinaryLocalProviders.filter(provider => provider.suspended);
  const activeRemoteProviders = ordinaryRemoteProviders.filter(entry => !entry.provider.suspended && !remoteHidden(entry));
  const hiddenRemoteProviders = ordinaryRemoteProviders.filter(remoteHidden);
  const suspendedRemoteProviders = ordinaryRemoteProviders.filter(entry => entry.provider.suspended);
  // 插件供应商的分享与本机／远程普通供应商同一口径：已有人加入的放进「我分享的供应商」，不再留在常规列表或隐藏／停用分组。
  const sharedEngines = pluginEngines.filter(engine => ownedShares.get(null)?.has(engine.providerId));
  const ordinaryEngines = pluginEngines.filter(engine => !ownedShares.get(null)?.has(engine.providerId));
  const activeEngines = ordinaryEngines.filter(engine => pluginEngineRailGroup(engine) === 'active');
  const hiddenEngines = ordinaryEngines.filter(engine => pluginEngineRailGroup(engine) === 'hidden');
  const suspendedEngines = ordinaryEngines.filter(engine => pluginEngineRailGroup(engine) === 'suspended');
  // 自己其他电脑上的插件供应商同一口径：那台电脑已有人加入分享的，也放进「我分享的供应商」。
  const remoteEngineShared = (entry: OwnRemotePluginEngine) =>
    ownedShares.get(entry.deviceId)?.has(entry.engine.providerId) === true;
  const sharedRemoteEngines = remotePluginEngines.filter(remoteEngineShared);
  const ordinaryRemoteEngines = remotePluginEngines.filter(entry => !remoteEngineShared(entry));
  const activeRemoteEngines = ordinaryRemoteEngines.filter(entry => !entry.engine.suspended && !remoteEngineHidden(entry));
  const hiddenRemoteEngines = ordinaryRemoteEngines.filter(remoteEngineHidden);
  const suspendedRemoteEngines = ordinaryRemoteEngines.filter(entry => entry.engine.suspended);
  const [railGroupOpen, setRailGroupOpen] = useState<{ hidden: boolean; suspended: boolean }>(
    { hidden: false, suspended: false },
  );
  // 选中的供应商落进某个分组时(刚把它隐藏 / 停用,或从深链、搜索进来)把那一组打开一次;
  // 之后用户可以再收起,不反复弹开。
  // Use the exact lists and folds that are rendered, including the owned-share
  // group which deliberately does not participate in equal-login folding.
  const railSelectedShareId = hideProviderSelection ? null : selectedShare?.shareId ?? null;
  const taskRouteIndex = useMemo<ProviderTaskRouteIndex>(() => {
    const visible = new Set<string>();
    for (const provider of [...ordinaryLocalProviders, ...sharedLocalProviders]) visible.add(providerTaskKey(null, provider.id));
    for (const entry of [...ordinaryRemoteProviders, ...sharedRemoteProviders]) visible.add(providerTaskKey(entry.deviceId, entry.provider.id));
    const engines = [
      ...pluginEngines.map(engine => ({ deviceId: null, engine })),
      ...remotePluginEngines.map(entry => ({ deviceId: entry.deviceId, engine: entry.engine })),
    ];
    for (const entry of engines) visible.add(providerTaskKey(entry.deviceId, entry.engine.providerId));
    const remote = new Map<string, { providers: readonly ProviderView[] }>(remoteTaskCatalogs);
    for (const share of receivedShares) {
      const deviceId = PROVIDER_SHARE_AGENT_DEVICE_PREFIX + share.shareId;
      // The rail keeps the selected grouped share as its own row; count its tasks there too.
      if (!groupedShareIds.has(share.shareId) || share.shareId === railSelectedShareId) visible.add(providerTaskKey(deviceId, share.providerId));
      // Reuse a received share's existing directory when its task is shown
      // under a provider group, without requesting or subscribing to a catalog.
      const cached = getCachedDeviceProviders(deviceId);
      if (cached) remote.set(deviceId, cached);
    }
    return { selfDeviceId: null, local: currentProviders, remote, shares: receivedShares,
      engines, visible, foldedInto: listedFolds.foldedInto, groupMembers: taskGroups.memberOf };
  }, [ordinaryLocalProviders, sharedLocalProviders, ordinaryRemoteProviders, sharedRemoteProviders, pluginEngines,
    remotePluginEngines, receivedShares, groupedShareIds, railSelectedShareId, currentProviders, remoteTaskCatalogs, listedFolds, taskGroups]);
  const selectedTaskKey = selectedShare ? providerTaskKey(PROVIDER_SHARE_AGENT_DEVICE_PREFIX + selectedShare.shareId, selectedShare.providerId)
    : selectedRemote ? providerTaskKey(selectedRemote.deviceId, selectedRemote.provider.id)
    : selectedEngine ? providerTaskKey(null, selectedEngine.providerId)
    : selectedRemoteEngine ? providerTaskKey(selectedRemoteEngine.deviceId, selectedRemoteEngine.engine.providerId)
    : effectiveSelected ? providerTaskKey(null, localDuplicates.get(effectiveSelected.id) ?? effectiveSelected.id) : '';
  const selectedTaskUsage = pageHooks.useProviderTasksInUse(selectedTaskKey, currentProviders, taskRouteIndex);
  const selectedLocalId = !otherDeviceSelected && !cindySigninActive ? effectiveSelected?.id ?? null : null;
  const selectedEngineRailGroup = selectedEngine && !sharedEngines.some(engine => engine.key === selectedEngine.key)
    ? pluginEngineRailGroup(selectedEngine)
    : null;
  const selectedRailGroup: 'hidden' | 'suspended' | null =
    selectedEngineRailGroup === 'hidden' ||
    hiddenLocalProviders.some(provider => provider.id === selectedLocalId) ||
    hiddenRemoteProviders.some(entry => entry.key === selectedRemote?.key) ||
    hiddenRemoteEngines.some(entry => entry.key === selectedRemoteEngine?.key)
      ? 'hidden'
      : selectedEngineRailGroup === 'suspended' ||
          suspendedLocalProviders.some(provider => provider.id === selectedLocalId) ||
          suspendedRemoteProviders.some(entry => entry.key === selectedRemote?.key) ||
          suspendedRemoteEngines.some(entry => entry.key === selectedRemoteEngine?.key)
        ? 'suspended'
        : null;
  const selectedRailKey = selectedRemote?.key ?? selectedEngine?.key ?? selectedRemoteEngine?.key ?? selectedLocalId;
  // biome-ignore lint/correctness/useExhaustiveDependencies: selectedRailKey 让「换了一个同组的供应商」也触发一次展开。
  useEffect(() => {
    if (!selectedRailGroup) return;
    setRailGroupOpen(open => (open[selectedRailGroup] ? open : { ...open, [selectedRailGroup]: true }));
  }, [selectedRailGroup, selectedRailKey]);

  const renderLocalProviderList = (sectionProviders: ProviderView[], stateNote = true) => (
    <SortableList
      items={sectionProviders}
      getId={provider => provider.id}
      onReorder={ids => {
        const sectionIds = new Set(ids);
        let index = 0;
        persistVisibleProviderOrder(listProviders.map(provider => sectionIds.has(provider.id) ? ids[index++]! : provider.id));
      }}
      renderItem={(provider, index) => (
        <ListRow
          provider={provider}
          selected={!hideProviderSelection && !otherDeviceSelected && !cindySigninActive && (effectiveSelected?.id === provider.id || localDuplicates.get(effectiveSelected?.id ?? '') === provider.id)}
          reconnectRequired={
            (provider.id === 'openai' && openaiReconnectRequired) ||
            provider.openAiAccount?.reconnectRequired === true
          }
          onSelect={() => {
            setFocusedModel(null);
            selectProvider(provider.id);
          }}
          position={index + 1}
          total={sectionProviders.length}
          onMove={delta => moveProviderWithKeyboard(provider.id, delta, sectionProviders.map(item => item.id))}
          sortable={can('order') && sectionProviders.length > 1}
          stateNote={stateNote}
        />
      )}
      disabled={!can('order') || sectionProviders.length < 2}
      reducedMotion={reducedMotion}
      filter="input, textarea, select, a, [data-no-drag]"
      className="flex flex-col gap-0.5"
      rowClassName="provider-settings-sortable-row"
    />
  );

  const renderRemoteProviderRows = (entries: readonly OwnRemoteProvider[]) => (
    <OwnRemoteProviderRows
      entries={entries}
      selectedKey={hideProviderSelection ? null : selectedRemote?.key ?? null}
      onSelect={key => {
        setFocusedModel(null);
        selectRemote(key);
      }}
    />
  );

  const renderEngineRows = (engines: readonly PluginEngineView[]) => (
    <PluginEngineProviderRows
      engines={engines}
      selectedKey={hideProviderSelection ? null : selectedEngine?.key ?? null}
      onSelect={key => {
        setFocusedModel(null);
        selectEngine(key);
      }}
    />
  );

  const renderRemoteEngineRows = (entries: readonly OwnRemotePluginEngine[]) => (
    <OwnRemotePluginEngineRows
      entries={entries}
      selectedKey={hideProviderSelection ? null : selectedRemoteEngine?.key ?? null}
      onSelect={key => {
        setFocusedModel(null);
        selectEngine(key);
      }}
    />
  );

  /** 「已隐藏 / 已停用」折叠分组:标题即开关,带数量;没有成员时整组不出现。 */
  const renderRailStateGroup = (
    group: 'hidden' | 'suspended',
    locals: ProviderView[],
    remotes: readonly OwnRemoteProvider[],
    engines: readonly PluginEngineView[],
    remoteEngines: readonly OwnRemotePluginEngine[],
  ) => {
    const count = locals.length + remotes.length + engines.length + remoteEngines.length;
    if (count === 0) return null;
    const open = railGroupOpen[group];
    const label = t(group === 'hidden' ? 'settings.providers.pill.hidden' : 'settings.providers.pill.suspended');
    return (
      <div data-provider-rail-group={group} role="group" aria-label={label} className="flex flex-col gap-0.5">
        <button
          data-settings-search-action="Expand or collapse the hidden or suspended provider navigation group"
          type="button"
          aria-expanded={open}
          onClick={() => setRailGroupOpen(current => ({ ...current, [group]: !current[group] }))}
          className="mt-2 flex w-full items-center gap-1 rounded-lg px-2.5 py-1 text-left text-11 font-medium text-[var(--text-tertiary)] transition-colors hover:bg-[var(--settings-menu-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]"
        >
          <ChevronRight
            size={12}
            aria-hidden
            className={cn('shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-90')}
          />
          <span className="min-w-0 truncate">{label}</span>
          <span className="tabular-nums opacity-60">{count}</span>
        </button>
        {open && renderLocalProviderList(locals, false)}
        {open && renderEngineRows(engines)}
        {open && renderRemoteProviderRows(remotes)}
        {open && renderRemoteEngineRows(remoteEngines)}
      </div>
    );
  };

  return (
    <SubscriptionPoolViewCache.Provider value={subscriptionPoolViews}>
    <div className="flex h-full min-h-0 flex-col gap-6" onPointerDownCapture={awaitingOpenRouting ? userActedOnOpen : undefined}
      onKeyDownCapture={awaitingOpenRouting ? userActedOnOpen : undefined}>
      {shareManagePage}
      {/* Preserve both scroll panes and their filters while their subscriptions are paused. */}
      <Activity mode={shareManagePage ? 'hidden' : 'visible'}>
      <div className="shrink-0">
        <SettingsPageHeader
          title={t('settings.providers.title')}
          description={t('settings.providers.subtitle')}
          // 收到别人的供应商分享链接时从这里输入(加入网页唤起 Cindy 失败时也指引到这里)。
          action={can('shareJoin') ? <ProviderSharePasteButton /> : undefined}
        />
      </div>

      {/* 先取数据再渲染卡片(规则 7:首帧即终态高度,不出现连接态翻转的跳变帧)。
          高度**吃掉父容器的剩余空间**,不按视口算:写死 560px 会在大窗口下截断列表,
          而 calc(100vh-14rem) 是在猜「标题栏 + 设置页 chrome + section 标题」有多高 ——
          猜多了下方空一条(叠上外层 pb-32 就是那 128px),猜少了则溢出。设置页右栏本身
          已是 h-full min-h-0 的 flex 列(providers 与 import / ghosts 同属内部滚动一档),
          所以这里 flex-1 就是真实可用高度。min-h-0 允许小窗口收缩,左右栏各自内部滚动。 */}
      {catalogError && <LocalModelCatalogNotice failure={catalogError} onRetry={refetch} />}
      {!loading && (
        <div
          className="flex min-h-0 flex-1 overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]"
        >
          {/* 左栏 */}
          <div
            className="flex w-[224px] shrink-0 flex-col border-r"
            style={{ borderColor: 'var(--settings-theme-card-border)' }}
          >
            {/* 智能路由是左栏的固定顶栏：与右栏头部同高（box-content 让下边线落在头部之下而不是之内），
                两栏的分隔线连成一条，列表滚动时也不跟着走。 */}
            {smartRouting && <div
              data-testid="provider-routing-bar"
              className={cn('box-content flex shrink-0 items-center border-b px-2', PROVIDER_PANE_HEADER_HEIGHT)}
              style={{ borderColor: 'var(--settings-theme-card-border)' }}
            >
              <button
                data-provider-routing-entry
                data-settings-search-action="Open smart routing inside the model providers page"
                type="button"
                // 只在选中时标 current：没选中时它不是「供应商列表里的一行」，不带这个属性。
                aria-current={effectiveRouting ? 'true' : undefined}
                onClick={() => {
                  setOpenOnRouting(false);
                  onRoutingChange?.(true);
                }}
                className={cn(
                  'flex w-full shrink-0 items-center gap-2.5 rounded-lg py-2 pl-3 pr-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
                  effectiveRouting ? 'bg-[var(--settings-menu-bg-selected)]' : 'hover:bg-[var(--settings-menu-bg-hover)]',
                )}
              >
                <span
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                  style={{
                    backgroundColor: 'var(--settings-integration-avatar-bg)',
                    border: '1px solid var(--settings-integration-avatar-border)',
                    color: 'var(--settings-integration-avatar-icon)',
                  }}
                >
                  <Sparkles size={14} aria-hidden />
                </span>
                <span className="min-w-0 flex-1 truncate text-13 font-medium" style={{ color: 'var(--settings-section-title)' }}>
                  {t('modelGroups.title')}
                </span>
              </button>
            </div>}
            <div
              data-testid="provider-list-scroll"
              className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2"
              // 点左栏里的一个供应商时，右栏从智能路由回到供应商。展开/收起分组、行上的菜单、检测到的本机 CLI
              // (它打开添加向导)不算选中供应商，留在智能路由。
              onClickCapture={(event) => {
                if ((effectiveRouting || openOnRouting) && !(event.target as HTMLElement).closest(
                  '[aria-expanded],[aria-haspopup],[data-provider-suggestion]',
                )) {
                  setOpenOnRouting(false);
                  onRoutingChange?.(false);
                }
              }}
            >
              {showCindySignin && (
                <CindySigninRow
                  selected={!hideProviderSelection && cindySigninActive && !otherDeviceSelected}
                  onSelect={() => {
                    selectProvider(CINDY_SIGNIN_ID);
                  }}
                />
              )}
              {can('order') && (activeLocalProviders.length > 1 || sharedLocalProviders.length > 1) && (
                <div className="select-none px-1.5 pb-1 pt-1">
                  <span className="text-11" style={{ color: 'var(--text-tertiary)' }}>
                    {t('settings.providers.order.hint')}
                  </span>
                </div>
              )}
              {renderLocalProviderList(activeLocalProviders)}
              <span className="sr-only" aria-live="polite" aria-atomic="true">
                {orderAnnouncement}
              </span>
              {/* 由插件提供的供应商：接在本机供应商后面，名字后带「插件」标识。 */}
              {renderEngineRows(activeEngines)}
              {/* 自己其他电脑上能用的供应商：接在本机供应商后面，图标带远程角标。 */}
              {renderRemoteProviderRows(activeRemoteProviders)}
              {/* 自己其他电脑开放的插件引擎：接在远程供应商后面，图标带远程角标、名字后带「插件」标识。 */}
              {renderRemoteEngineRows(activeRemoteEngines)}
              {(sharedLocalProviders.length > 0 || sharedEngines.length > 0 || sharedRemoteProviders.length > 0
                || sharedRemoteEngines.length > 0) && (
                <div
                  data-testid="provider-share-owned"
                  role="group"
                  aria-label={t('providerShare.owned.title')}
                  className="flex flex-col gap-0.5"
                >
                  <span className="truncate px-2.5 pb-1 pt-3 text-11 font-medium text-[var(--text-tertiary)]">
                    {t('providerShare.owned.title')}
                  </span>
                  {renderLocalProviderList(sharedLocalProviders)}
                  {renderEngineRows(sharedEngines)}
                  {renderRemoteProviderRows(sharedRemoteProviders)}
                  {renderRemoteEngineRows(sharedRemoteEngines)}
                </div>
              )}
              {/* 分享给我的供应商(受邀者)：单独成组，没有分享时不显示。 */}
              {can('shareReceived') && <ProviderShareReceivedRailGroup
                selectedShareId={railSelectedShareId}
                hiddenShareIds={groupedShareIds}
                onSelect={(shareId) => {
                  setFocusedModel(null);
                  selectShare(shareId);
                }}
              />}
              {/* 不在模型选择器里出现的供应商收在列表末尾:先是只隐藏的,再是停用的。 */}
              {renderRailStateGroup('hidden', hiddenLocalProviders, hiddenRemoteProviders, hiddenEngines, hiddenRemoteEngines)}
              {renderRailStateGroup('suspended', suspendedLocalProviders, suspendedRemoteProviders, suspendedEngines, suspendedRemoteEngines)}
              {suggestions.length > 0 && (
                <>
                  <span
                    className="px-2.5 pb-1 pt-3 text-11 font-medium uppercase"
                    style={{ color: 'var(--text-tertiary)', letterSpacing: '0.5px' }}
                  >
                    {t('settings.providers.detect.groupLabel')}
                  </span>
                  {suggestions.map((s) => (
                    <SuggestionRow
                      key={s.detection.cli}
                      detection={s.detection}
                      provider={s.provider}
                      onClick={() =>
                        setWizard({ entry: { kind: 'builtin', providerId: s.provider.id } })
                      }
                    />
                  ))}
                </>
              )}
            </div>
            <div id={providersSettings.addProvider.targetId}
              className="flex flex-col gap-2 border-t p-2"
              style={{ borderColor: 'var(--settings-theme-card-border)' }}
            >
              {can('setup') && <Button data-setting-id={providersSettings.addProvider.id}
                variant="secondary"
                size="lg"
                compact
                ref={addProviderButtonRef}
                type="button"
                onClick={() => setWizard({})}
                title={t(providersSettings.addProvider.titleKey)}
                className="w-full min-w-0"
              >
                <Plus size={15} />
                <span className="min-w-0 truncate">{t(providersSettings.addProvider.titleKey)}</span>
              </Button>}
              {can('fileImport') && <ProviderImportFileButton
                key={`${dataOwnerId}:${ownerGeneration}`}
                onImported={setProviderImportId}
              />}
              {can('localAppImport') && <LocalProviderImportButton key={`local:${dataOwnerId}:${ownerGeneration}`} onImported={setProviderImportId} />}
            </div>
          </div>

          {/* 右栏身份固定；说明、资产和模型共用 DetailHeader 的滚动区。 */}
          <OpenSmartRoutingContext.Provider value={onRoutingChange && smartRouting ? openSmartRouting : null}>
          {/* 智能路由与供应商详情各自一格，进过一次就留着(隐藏时不显示、效果暂停)：来回切换不重建，
              路由页里打开的详情、草稿、试一下的结果、展开的「最近的选择」都还在(2026-11-26 用户反馈)。 */}
          {routingVisited && (
            <Activity mode={effectiveRouting ? 'visible' : 'hidden'}>
              <div ref={routingPaneRef} id="settings-panel-model-groups" data-testid="provider-routing-pane" className="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 py-5">
                <Suspense fallback={<div role="status" className="py-1 text-13 leading-[1.5] text-[var(--text-secondary)]">{t('ccAgent.common.loading')}</div>}>
                  {/* 滚动的是这一格：进出某条路由的详情时，回到列表要落在原来的位置。 */}
                  <ModelGroupsSection scrollRef={routingPaneRef} focusProvider={routingFocus} focusRoute={routingRouteFocus} providerOpener={providerOpener} />
                </Suspense>
              </div>
            </Activity>
          )}
          {awaitingOpenRouting && (
            <div
              role="status"
              data-testid="provider-routing-loading"
              className="min-h-0 min-w-0 flex-1 px-5 py-5 text-13 leading-[1.5] text-[var(--text-secondary)]"
            >
              {t('ccAgent.common.loading')}
            </div>
          )}
          <Activity mode={hideProviderSelection ? 'hidden' : 'visible'}>
          <div
            key={
              selectedShare || retryCatalogShareId
                ? `share:${selectedShare?.shareId ?? retryCatalogShareId}`
                : selectedRemote
                  ? `remote:${selectedRemote.key}`
                  : selectedEngine
                    ? `engine:${selectedEngine.key}`
                    : selectedRemoteEngine
                      ? `engine:${selectedRemoteEngine.key}`
                      : effectiveSelected?.id
            }
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            {routingReturnShown && (
              <div className="shrink-0 px-3 pt-3">
                <Button data-testid="provider-back-to-routing" data-settings-search-action="Returns from a provider opened in Smart routing to the Smart routing page"
                  variant="secondary" tone="quiet" size="sm" onClick={backToRouting}>
                  <ArrowLeft size={14} aria-hidden />
                  {t('modelGroups.settings.back')}
                </Button>
              </div>
            )}
            {selectedShare ? (
              <ProviderShareReceivedDetail share={selectedShare} taskUsage={selectedTaskUsage} />
            ) : retryCatalogShareId ? (
              <ProviderShareReceivedCatalogRetry shareId={retryCatalogShareId} />
            ) : selectedRemote ? (
              <OwnRemoteProviderDetail
                entry={selectedRemote}
                taskUsage={selectedTaskUsage}
                pendingShareRequests={pendingShareRequests.filter((item) =>
                  item.hostDeviceId === selectedRemote.deviceId && item.share.providerId === selectedRemote.provider.id).length}
                onManage={() => {
                  setShareManageRemoteEngine(null);
                  setShareManageRemote(selectedRemote);
                  setShareManageProviderId(selectedRemote.provider.id);
                }}
              />
            ) : selectedEngine ? (
              <PluginEngineProviderDetail
                engine={selectedEngine}
                taskUsage={selectedTaskUsage}
                remoteControlEnabled={remoteControlEnabled}
                pendingShareRequests={pendingShareCounts.get(selectedEngine.providerId) ?? 0}
                onManageShare={() => {
                  setShareManageRemote(null);
                  setShareManageRemoteEngine(null);
                  setShareManageProviderId(selectedEngine.providerId);
                }}
              />
            ) : selectedRemoteEngine ? (
              <OwnRemotePluginEngineDetail
                entry={selectedRemoteEngine}
                taskUsage={selectedTaskUsage}
                pendingShareRequests={pendingShareRequests.filter((item) =>
                  item.hostDeviceId === selectedRemoteEngine.deviceId && item.share.providerId === selectedRemoteEngine.engine.providerId).length}
                onManage={
                  selectedRemoteEngine.engine.remoteUse?.shareSupported === true
                    || ownedShares.get(selectedRemoteEngine.deviceId)?.has(selectedRemoteEngine.engine.providerId)
                    ? () => {
                        setShareManageRemote(null);
                        setShareManageRemoteEngine(selectedRemoteEngine);
                        setShareManageProviderId(selectedRemoteEngine.engine.providerId);
                      }
                    : undefined
                }
              />
            ) : cindySigninActive ? (
              /* 登录引导是 brand-scale surface(DESIGN §3):48px 标识 → 24px 名字 →
                 一行价值主张 → 赠送余额徽标 → 黑 CTA,间距走 8px 系统。底部留白比
                 顶部多,视觉重心才落在上三分之一。 */
              <div className="flex flex-1 flex-col items-center justify-center px-10 pb-14 pt-8 text-center">
                <div
                  className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl"
                  style={{
                    backgroundColor: 'var(--settings-integration-avatar-bg)',
                    border: '1px solid var(--settings-integration-avatar-border)',
                    color: 'var(--settings-integration-avatar-icon)',
                  }}
                >
                  <CindyMark size={24} />
                </div>
                <span
                  className="mt-4 text-24 font-medium leading-[1.2]"
                  style={{ color: 'var(--settings-section-title)' }}
                >
                  {t('settings.providers.xd.title')}
                </span>
                <span
                  className="mt-3 max-w-[380px] text-14 leading-[1.5]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('settings.providers.xdSignin.desc')}
                </span>
                {/* 赠送余额是一个安静的事实标签,不是促销文案:灰阶 chip、不写金额
                    (CN / Global 金额不同且服务端可调,数字只在计费页出现)。 */}
                <span
                  className="mt-4 flex items-center gap-1.5 rounded-full px-3 py-1.5 text-12 font-medium"
                  style={{
                    backgroundColor: 'var(--surface-chip)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Gift size={13} />
                  {t('settings.providers.xdSignin.grantBadge')}
                </span>
                <CtaPillButton
                  size="lg"
                  className="mt-6"
                  label={t('settings.providers.xdSignin.cta')}
                  onClick={() => void signInToCindy()}
                />
              </div>
            ) : effectiveSelected ? (
              <ProviderTaskCatalogContext.Provider value={{ usage: selectedTaskUsage, catalog: currentProviders }}>
              {renderDetailHeader(
                effectiveSelected,
                <>
                  {selectedAccountConnections.length > 1 && (
                    <div className="flex shrink-0 flex-wrap items-center gap-3 border-t px-5 py-3 text-13" style={{ borderColor: 'var(--settings-theme-card-border)' }}>
                      <div className="min-w-0 flex-1">
                        <p>{t('settings.providers.detail.sameAccountConnections')}</p>
                        <p className="text-12 text-[var(--text-secondary)]">{t('settings.providers.detail.sameAccountConnectionsHint')}</p>
                      </div>
                      <Select label={t('settings.providers.detail.sameAccountConnections')} value={effectiveSelected.id}
                        data-settings-search-action="Select which connection for this account is displayed"
                        groups={[{ options: selectedAccountConnections.map(provider => ({ value: provider.id, label: providerDisplayName(provider, t) })) }]}
                        onValueChange={selectProvider} />
                    </div>
                  )}
                  {/* 供应商已停用:条带讲清「发生了什么 + 下一步」并就地给恢复入口。整个
                    模型区随之收起(2026-07-28 用户反馈:停用了就别再列模型)——停用是
                    盖在上面的一层,凭证与逐模型配置不丢,启用即原样回来。 */}
                  {effectiveSelected.suspended && effectiveSelected.geminiImageSettingsConnectionId === undefined && (
                    <div
                      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-13"
                      style={{ borderColor: 'var(--settings-theme-card-border)' }}
                    >
                      <span style={{ color: 'var(--text-tertiary)' }}>
                        {t('settings.providers.detail.suspendedBanner')}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        {/* 很多人停用只是不想在选择器里看到它:就地给「改为隐藏」,一步换成
                          想要的状态(显示关掉 + 恢复调用)。已经隐藏过的不再重复给。 */}
                        {can('pickerHide') && can('disable') && !effectiveSelected.hidden && (
                          <PillButton
                            label={t('settings.providers.button.hideInstead')}
                            onClick={() => {
                              void pageApi.maker
                                .setModelDisable({ kind: 'provider-hidden', providerId: effectiveSelected.id, hidden: true })
                                .then(() => pageApi.maker.setModelDisable({
                                  kind: 'provider', providerId: effectiveSelected.id, disabled: false,
                                }))
                                .catch(() => toast.error(t('settings.providers.models.accessWriteFailed')));
                            }}
                          />
                        )}
                        {can('disable') && <PillButton
                          label={t('settings.providers.button.enableProvider')}
                          onClick={() =>
                            writeProviderDisabled(
                              pageApi,
                              effectiveSelected.id,
                              false,
                              t('settings.providers.models.accessWriteFailed'),
                            )
                          }
                        />}
                      </div>
                    </div>
                  )}
                  {/* 已隐藏(未停用):说清它还在工作、去哪里还能选到,并就地给恢复入口。
                    模型区照常显示 —— 隐藏不影响逐模型设置。 */}
                  {!effectiveSelected.suspended && effectiveSelected.hidden && (
                    <div
                      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-13"
                      style={{ borderColor: 'var(--settings-theme-card-border)' }}
                    >
                      <span className="min-w-0 flex-1" style={{ color: 'var(--text-tertiary)' }}>
                        {t('settings.providers.detail.hiddenBanner')}
                      </span>
                      {can('pickerHide') && <PillButton
                        label={t('settings.providers.button.showProvider')}
                        onClick={() =>
                          writeProviderHidden(
                            pageApi,
                            effectiveSelected.id,
                            false,
                            t('settings.providers.models.visibilityWriteFailed'),
                          )
                        }
                      />}
                    </div>
                  )}
                  {/* 发现失败与「有没有模型」是正交的:失败时刻意保留上次成功的清单(它是陈旧
                    但可溯源的真数据),于是老用户清单照常显示 —— 若把提示只放进空态分支,他
                    就完全看不到「这份清单已经不代表当前状态」,还以为供应商一切正常
                    (DESIGN.md「Errors = what happened + what to do」)。有清单时以条带形式
                    置于列表上方,无清单时走下面的空态居中版。 */}
                  {!effectiveSelected.suspended &&
                    !selectedBorrowedModels &&
                    effectiveSelected.modelDiscoveryFailure &&
                    providerHasModels(effectiveSelected) && (
                      <div
                        className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-13"
                        style={{ borderColor: 'var(--settings-theme-card-border)' }}
                      >
                        <span style={{ color: 'var(--text-tertiary)' }}>
                          {/* 有清单时必须换一套措辞:空态那套说的是「拿不到模型列表」,而列表就
                          显示在这条横幅下面 —— 照搬等于当着用户的面说一句他能一眼看穿的假话。
                          这里讲的是「没能刷新,你看到的是上次的结果」,每个归因各自的处置建议
                          照旧保留(DESIGN.md「Errors = what happened + what to do」)。 */}
                          {t(
                            `settings.providers.detail.discoveryFailedStale.${effectiveSelected.modelDiscoveryFailure.kind}`,
                          )}
                        </span>
                        {can('refreshModels') && <PillButton
                          label={t(
                            rediscovering
                              ? 'settings.providers.button.retrying'
                              : 'settings.providers.button.retry',
                          )}
                          onClick={() => void handleRediscoverModels(effectiveSelected)}
                          disabled={rediscovering}
                        />}
                      </div>
                    )}
                  {/* 允许被远程调用 + 「远程与分享」入口(含供应商组)：供应商已连接且能跑 Agent 时出现。
                      本机未允许远程控制时整行仍显示，但开关不可用(provider-sharing.md §3)；入口始终可用，
                      只给本机用时也可以建组(provider-groups.md §10)。 */}
                  {can('remoteAccess') && remoteControlEnabled !== null &&
                    ((!effectiveSelected.suspended &&
                    effectiveSelected.connected &&
                    effectiveSelected.agents.length > 0 &&
                    effectiveSelected.remoteInvocationEnabled !== undefined) ||
                    (effectiveSelected.subscriptionPoolAlias && ownedShares.get(null)?.has(effectiveSelected.id))) && (
                      <RemoteProviderAccessRow
                        key={effectiveSelected.id}
                        provider={effectiveSelected}
                        remoteControlEnabled={remoteControlEnabled}
                        pendingShareRequests={pendingShareCounts.get(effectiveSelected.id) ?? 0}
                        onManageShare={() => {
                          setFocusedModel(null);
                          setShareManageRemote(null);
                          setShareManageRemoteEngine(null);
                          setShareManageProviderId(effectiveSelected.id);
                        }}
                        {...(effectiveSelected.subscriptionPoolAlias ? { poolName: providers.find(p => p.id === (effectiveSelected.subscriptionPoolTarget ?? 'openai'))?.name ?? 'OpenAI' } : {})}
                      />
                    )}
                  {!effectiveSelected.suspended && selectedBorrowedModels && (
                    <BorrowedProviderModels
                      key={selectedBorrowedModels.device.deviceId}
                      device={selectedBorrowedModels.device}
                      catalog={selectedBorrowedModels.catalog}
                    />
                  )}
                  {!effectiveSelected.suspended &&
                    !selectedBorrowedModels &&
                    modelsProvider &&
                    (providerHasModels(modelsProvider) ||
                      isCustomRoutedProvider(effectiveSelected) ||
                      (isBuiltinRefreshableProviderId(effectiveSelected.id) &&
                        !effectiveSelected.modelDiscoveryFailure) ||
                      isManagedLocalProvider(effectiveSelected.id)) && (
                      <>
                        {(providerHasModels(effectiveSelected) ||
                          !isManagedLocalProvider(effectiveSelected.id)) && (
                          <div
                            className="border-t"
                            style={{ borderColor: 'var(--settings-theme-card-border)' }}
                          />
                        )}
                        <UnifiedModelList
                          readOnly={!can('modelSettings')}
                          modelPanel={can('modelPanel')}
                          provider={selectedBorrow.borrowed ? { ...modelsProvider, connected: true } : modelsProvider}
                          onAddSpeechModels={can('speechModels') && providerSpeechSetup(effectiveSelected) ? () => {
                            setSpeechProvider({ provider: effectiveSelected, owner: dataOwnerId, generation: ownerGeneration });
                          } : undefined}
                          onAddRealtimeModels={can('speechModels') && providerRealtimeSetup(effectiveSelected) ? () => {
                            setSpeechProvider({ provider: effectiveSelected, owner: dataOwnerId, generation: ownerGeneration, mode: 'realtime' });
                          } : undefined}
                          focusModelId={
                            focusedModel?.providerId === effectiveSelected.id
                              ? focusedModel.modelId
                              : undefined
                          }
                          focusAgent={
                            focusedModel?.providerId === effectiveSelected.id
                              ? focusedModel.agent
                              : undefined
                          }
                          emptyMessage={
                            effectiveSelected.source === 'user' &&
                            effectiveSelected.modelDiscoveryFailure
                              ? t(
                                  `settings.providers.detail.discoveryFailed.${effectiveSelected.modelDiscoveryFailure.kind}`,
                                )
                              : isManagedLocalProvider(effectiveSelected.id)
                                ? t('settings.providers.local.emptyInstalled')
                                : t(
                                    effectiveSelected.connected
                                      ? 'settings.providers.detail.emptyModelsConnected'
                                      : 'settings.providers.detail.emptyModels',
                                  )
                          }
                          compactWhenEmpty={isManagedLocalProvider(effectiveSelected.id)}
                          compact={isManagedLocalProvider(effectiveSelected.id)}
                          {...(!can('refreshModels')
                            ? {}
                            : isBuiltinRefreshableProviderId(effectiveSelected.id)
                            ? {
                                onRefresh: () => void handleRefreshBuiltinModels(effectiveSelected),
                                refreshing: refreshingProviderId === effectiveSelected.id,
                                refreshDisabled: refreshingProviderId !== null,
                                refreshIdleLabel: t('settings.providers.models.refreshBuiltinAria'),
                              }
                            : effectiveSelected.source === 'user' && effectiveSelected.id !== MANAGED_LLAMACPP_PROVIDER_ID
                              ? {
                                  onRefresh: () => void (target.kind === 'remote'
                                    ? handleRefreshRemoteModels(effectiveSelected)
                                    : handleRefreshModels(effectiveSelected)),
                                  refreshing: refreshingProviderId === effectiveSelected.id,
                                  refreshDisabled: refreshingProviderId !== null,
                                }
                              : {})}
                        />
                      </>
                    )}
                  {!effectiveSelected.suspended &&
                    !selectedBorrowedModels &&
                    managesGeminiImages && geminiImages && (
                      <>
                        {geminiImages.suspended && (
                          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-13"
                            style={{ borderColor: 'var(--settings-theme-card-border)' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>
                              {t('newChat.modelSelector.category.image')} · {t('settings.providers.pill.suspended')}
                            </span>
                            {can('disable') && <PillButton
                              label={t('settings.providers.button.enableProvider')}
                              onClick={() => writeProviderDisabled(
                                pageApi,
                                geminiImages.id, false, t('settings.providers.models.accessWriteFailed'),
                              )}
                            />}
                          </div>
                        )}
                        <UnifiedModelList
                          readOnly={!can('modelSettings')}
                          modelPanel={can('modelPanel')}
                          key={effectiveSelected.id + ':gemini-images'}
                          provider={{
                            ...geminiImages,
                            // Visibility and disable preferences belong to the existing image route.
                            connected: effectiveSelected.connected,
                            availableMediaModelIds: effectiveSelected.connected ? geminiImages.availableMediaModelIds : [],
                            models: {},
                            videoModels: undefined,
                            audioModels: undefined,
                            embeddingModels: undefined,
                          }}
                        />
                      </>
                    )}
                  {!effectiveSelected.suspended &&
                    !selectedBorrowedModels &&
                    !managesGeminiImages &&
                    !providerHasModels(effectiveSelected) &&
                    !isCustomRoutedProvider(effectiveSelected) &&
                    !isManagedLocalProvider(effectiveSelected.id) &&
                    (Boolean(effectiveSelected.modelDiscoveryFailure) ||
                      !isBuiltinRefreshableProviderId(effectiveSelected.id)) && (
                      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center text-13">
                        {/* 已连接却无模型(如 Codex 刚登录、models_cache 未生成;或网关清单拉取失败)
                        不能沿用未连接的「授权后…」文案——那对已连接供应商自相矛盾。
                        动态发现明确失败时更进一步:讲清**发生了什么 + 下一步**并给出重试入口
                        (DESIGN.md「Errors = what happened + what to do」)——被地域拒绝或凭证
                        被拒的用户不会等来任何自动恢复,继续说「正在发现」就是假话。 */}
                        <span style={{ color: 'var(--text-tertiary)' }}>
                          {effectiveSelected.modelDiscoveryFailure
                            ? t(
                                `settings.providers.detail.discoveryFailed.${effectiveSelected.modelDiscoveryFailure.kind}`,
                              )
                            : t(
                                effectiveSelected.connected
                                  ? 'settings.providers.detail.emptyModelsConnected'
                                  : 'settings.providers.detail.emptyModels',
                              )}
                        </span>
                        {can('refreshModels') && effectiveSelected.modelDiscoveryFailure && (
                          <PillButton
                            label={t(
                              rediscovering
                                ? 'settings.providers.button.retrying'
                                : 'settings.providers.button.retry',
                            )}
                            onClick={() => void handleRediscoverModels(effectiveSelected)}
                            disabled={rediscovering}
                          />
                        )}
                      </div>
                    )}
                  {can('localRuntimes') && effectiveSelected.id === MANAGED_OLLAMA_PROVIDER_ID && (
                    <OllamaProviderDetail onChanged={refetch} />
                  )}
                  {can('localRuntimes') && effectiveSelected.id === MANAGED_LLAMACPP_PROVIDER_ID && (
                    <LlamaCppProviderDetail onChanged={refetch} />
                  )}
                </>,
              )}
              </ProviderTaskCatalogContext.Provider>
            ) : (
              <div
                className="flex flex-1 items-center justify-center px-8 text-center text-13"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {t('settings.providers.detail.emptyList')}
              </div>
            )}
          </div>
          </Activity>
          </OpenSmartRoutingContext.Provider>
        </div>
      )}

      </Activity>

      <WithdrawnModelsDialog
        review={withdrawnReview && withdrawnReview.dataOwnerId === dataOwnerId
          && withdrawnReview.ownerGeneration === ownerGeneration ? withdrawnReview : null}
        removing={removingWithdrawn}
        onCancel={() => setWithdrawnReview(null)}
        onRemove={(modelIds) => void removeWithdrawnModels(modelIds)}
      />
      {speechProvider && speechProvider.owner === dataOwnerId && speechProvider.generation === ownerGeneration && (
        <Suspense fallback={null}>
        <AddSpeechModelsDialog key={`${dataOwnerId}:${ownerGeneration}:${speechProvider.provider.id}`}
          mode={speechProvider.mode}
          provider={speechProvider.provider} onClose={() => setSpeechProvider(null)}
          onSaved={() => { setSpeechProvider(null); void refetch(); }} />
        </Suspense>
      )}
      {wizard && can('setup') && (
        <Suspense fallback={null}>
        <AddProviderWizard
          providers={providers}
          entry={wizard.entry}
          detected={wizard.detected}
          onReturnCustom={(draft) => { setWizard(null); setDialog({ mode: 'create', draft }); }}
          onEntryUnavailable={dialog?.mode === 'create' ? (reason) => {
            setWizard(null);
            if (reason !== 'connection-failed') toast.error(t('settings.providers.custom.nameSearchUnavailable'));
          } : undefined}
          showOfficialModelPlugins={can('pluginEngines')}
          onOpenPluginPage={(ghostInstanceId) => {
            setWizard(null);
            navigate(
              ghostInstanceId
                ? `/settings?tab=ghosts&ghost=${encodeURIComponent(ghostInstanceId)}`
                : '/settings?tab=ghosts',
            );
          }}
          onOpenCustomForm={() => {
            setWizard(null);
            setDialog({ mode: 'create' });
          }}
          onClose={() => setWizard(null)}
          onDone={async (providerId) => {
            // 退出已完成；先卸载本实例，让刷新期间的新入口挂载全新向导。
            setWizard(current => current === wizard ? null : current);
            // 只清理本次搜索挂起的草稿；刷新期间用户可以打开另一个编辑框。
            setDialog(current => current?.mode === 'create' && current === dialog ? null : current);
            if (providerId) {
              const engineKey = pluginEngineKeyFromProviderId(providerId);
              if (engineKey) selectEngine(engineKey);
              else selectProvider(providerId);
            }
            await refetch();
          }}
        />
        </Suspense>
      )}

      {dialog && can('setup') && (
        <Suspense fallback={null}>
        <ProviderConnectionDialog
          draft={dialog.mode === 'create' ? dialog.draft : undefined}
          onDetected={(detected) => { setDialog(null); setWizard({ detected }); }}
          providers={providers}
          suspended={dialog.mode === 'create' && !!wizard}
          onSelectProvider={dialog.mode === 'create' ? entry => setWizard({ entry }) : undefined}
          initial={dialog.mode === 'edit' ? dialog.config : undefined}
          catalogModels={dialog.mode === 'edit' ? providers.find(p =>
            p.source === 'user' && storedCustomProviderId(p.id) === dialog.config.id)?.models : undefined}
          focusAgent={dialog.mode === 'edit' ? dialog.focusAgent : undefined}
          existingIds={providers.map((p) => p.id)}
          returnFocusRef={dialog.mode === 'create' ? addProviderButtonRef : undefined}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            refetch();
          }}
        />
        </Suspense>
      )}

      {!can('fileImport') && !can('localAppImport') ? null : Array.isArray(providerImportId) ? (
        <ProviderImportBatchDialog
          key={`${dataOwnerId}:${ownerGeneration}:${providerImportId.join(',')}`}
          importIds={providerImportId}
          onClose={closeProviderImport}
          onDone={finishProviderImport}
        />
      ) : providerImportId && (
        <ProviderImportDialog
          key={`${dataOwnerId}:${ownerGeneration}:${providerImportId}`}
          importId={providerImportId}
          onClose={closeProviderImport}
          onDone={finishProviderImport}
        />
      )}
    </div>
    </SubscriptionPoolViewCache.Provider>
  );
}
