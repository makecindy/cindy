import { PI_GOOGLE_AI_ULTRA_PROVIDER, supportsRemoteProviderInvocation } from '../../../shared/piGoogleAiUltra';
import type { ProviderErrorCode } from '../../../shared/providerErrors';
import { Select } from '@/components/ui/select';
import { duplicateSubscriptionProviders, isLoopbackProviderUrl, listedSourceFolds, openRouterDiscoveryCatalogUrl } from '@cindy/model-providers';
import { isProviderConnectionIcon, isProviderLogoKind } from '@cindy/model-providers/branding';
import { useSettingsSubpageBack } from './useSettingsEscape';
import { useRoutingReturn } from './useRoutingReturn';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { hasSmartRoutes } from '@/features/model-groups/modelGroupsClient';
import { useProviderAccountPools } from '@/features/model-groups/providerAccountPools';
import { modelGroupSourceKey } from '../../../shared/modelGroups';
import { formatPluginEngineAccountLabel, formatProviderAccountLabel, remoteProviderSourceDisplay, subscriptionAccountDisplayName } from '../../../shared/subscriptionProviderName';
import { providerSharePickerState } from '@cindy/device-link';
import { providersSettings } from './ProvidersSection.settings-search';
import {
  BorrowedProviderModels,
  borrowedProviderModelCount,
  ProviderOwnComputersStatus,
  ProviderRunLocationSubtitle,
} from './ProviderRunLocationRow';
import {
  ProviderUseAutoOpenedNote,
  ProviderUseElsewhereDetail,
  ProviderUseElsewhereGroup,
  ProviderUseSection,
  ProviderUseViaNote,
} from './ProviderUsePanel';
import { providerUseActive, useProviderUseEntry, useProviderUseView } from '@/hooks/useProviderUseView';
import { providerSpeechSetup, providerRealtimeSetup } from '../../../shared/speechProviderSetup';
import { SubscriptionFastSetting } from '@/features/provider-share/SubscriptionFastSetting';
import { CodexResetCredits } from '../status/CodexResetCredits';
import { providerUsageReaderSource } from '../new-chat/useProviderWeeklyQuota';

import { Activity, createContext, useContext, lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSettingsSearchParams } from './settingsSearchContext';
import { useTranslation } from 'react-i18next';
import { isHostWeb, useProvidersPageSource, type ProvidersPageSourceApi } from './providersPageSource';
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
import { vertexCatalogUnavailable } from '@/lib/providerModelFetch';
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
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { WithdrawnModelsDialog, type WithdrawnModelsReview } from './WithdrawnModelsDialog';
import { createLogger } from '@/lib/logger';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { providerMonogram } from '@/lib/providerModels';
import { clearGlmFlashDiscovery, hasGlmFlashDiscovery, isGlmApiBase, isGlmPresetRoute } from '../../../shared/glmRealtimeDiscovery';
import { isBuiltinApiKeyProviderId } from '../../../shared/providerSecrets';
import {
  MODEL_DISCOVERY_CONTEXT_CHANGED,
  isCompleteModelListing,
  type CustomProviderUpdateOptions,
  type CustomProviderUpdateResult,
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
import { BILLING_CURRENCY, formatBillingAmount, formatOutstandingDebt } from '@/features/billing/money';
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
import { isAntigravityPluginId, isAntigravityPluginName } from '@cindy/maker-shared/branding';
import { GoogleGeminiDetailPlanRow, isGoogleGeminiApiProvider } from './GoogleAiPlanBanner';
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
import type { RemoteAgentLimitsDrafts } from '@/features/provider-share/RemoteAgentLimitsSection';
import { ProviderShareUnavailablePane } from '@/features/provider-share/ProviderSharePaneHeader';
import { ProviderAccountHeader, ConnectedPill, PROVIDER_PANE_HEADER_HEIGHT } from './ProviderAccountHeader';
import { OAuthBrowserLink, OAuthDeviceCodeCard } from './OAuthDeviceCodeCard';
import { ProviderImportDialog, ProviderImportBatchDialog, ProviderImportFileButton } from './ProviderImportDialog';
import { ProviderAppearanceDialog } from './ProviderAppearanceDialog';
import { SettingsTextInput } from './SettingsTextInput';
import { buildUnionRows, UnifiedModelList } from './UnifiedModelList';
import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { pluginEngineProviderIconDataUrl } from '@cindy/maker-shared/branding';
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
import { SortableList } from '@/components/sidebar/SortableList';
import { ProviderShareEntryButton } from '@/features/provider-share/ProviderShareEntryButton';
import { ProviderSharePasteButton } from '@/features/provider-share/ProviderSharePasteDialog';
import { useProviderShareDisplayNames } from '@/features/provider-share/providerShareNames';
import { receivedSharesForDisplay } from '@/features/provider-share/providerShareStore';
import {
  ProviderShareInvitationDetail,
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

import type { ProviderShareInvitation } from '@cindy/device-link';
import { isBuiltinRefreshableProviderId } from '../../../shared/providerModelRefresh';

const EMPTY_PROVIDER_SHARE_INVITATIONS: readonly ProviderShareInvitation[] = [];
function useEmptyProviderShareInvitations(): readonly ProviderShareInvitation[] {
  return EMPTY_PROVIDER_SHARE_INVITATIONS;
}
import { SettingsPageHeader } from '@/components/ui/settings-rows';
import { LocalProviderImportButton } from './LocalProviderImportButton';
import { providerGroupDeviceCount } from '../../../shared/providerGroup';
import { remoteProviderEntryKey } from '@/lib/remoteProviderGroups';
import { applyProviderOrder } from '../../../shared/providerOrder';
import type { AgentKind, CustomProviderConfig, ProviderView } from '@cindy/model-providers';
import { isCustomRoutedProvider, isOrganizationManagedProvider, storedCustomProviderId } from '@cindy/model-providers';

const loadModelGroupsSection = () => import('./ModelGroupsSection');
const ModelGroupsSection = lazy(() => loadModelGroupsSection().then(module => ({ default: module.ModelGroupsSection })));
const loadOtherModelSettings = () => import('./OtherModelSettings');

const loadAddProviderWizard = () => import('./AddProviderWizard');
const loadProviderConnectionDialog = () => import('./ProviderConnectionDialog');
const loadAddSpeechModelsDialog = () => import('./AddSpeechModelsDialog');
const loadProviderShareManagePage = () => import('@/features/provider-share/ProviderShareManagePage');
const AddProviderWizard = lazy(() => loadAddProviderWizard().then(module => ({ default: module.AddProviderWizard })));
const ProviderConnectionDialog = lazy(() => loadProviderConnectionDialog().then(module => ({ default: module.ProviderConnectionDialog })));
const AddSpeechModelsDialog = lazy(() => loadAddSpeechModelsDialog().then(module => ({ default: module.AddSpeechModelsDialog })));
const ProviderShareManagePage = lazy(() => loadProviderShareManagePage().then(module => ({ default: module.ProviderShareManagePage })));
function preloadProviderDialogs(): void {
  for (const load of [loadModelGroupsSection, loadOtherModelSettings, loadAddProviderWizard, loadProviderConnectionDialog, loadAddSpeechModelsDialog, loadProviderShareManagePage]) {
    void load().catch(() => undefined);
  }
}

function providerHasModels(provider: ProviderView): boolean {
  return (
    provider.agents.some((a) => (provider.models[a]?.length ?? 0) > 0) ||
    (provider.source === 'organization' && !!provider.byokPluginEngine && Boolean(provider.byokPluginModels?.length)) ||
    (provider.byokMediaModels?.some(model => !model.paused) ?? false) ||
    (provider.imageModels?.length ?? 0) > 0 ||
    (provider.videoModels?.length ?? 0) > 0 ||
    (provider.audioModels?.length ?? 0) > 0 ||
    (provider.evaluationModels?.length ?? 0) > 0 ||
    (provider.embeddingModels?.length ?? 0) > 0
  );
}

function writeProviderDisabled(pageApi: ProvidersPageSourceApi, providerId: string, disabled: boolean, errorText: string): void {
  void pageApi.maker
    .setModelDisable({ kind: 'provider', providerId, disabled })
    .catch(() => toast.error(errorText));
}

function writeProviderHidden(pageApi: ProvidersPageSourceApi, providerId: string, hidden: boolean, errorText: string): void {
  void pageApi.maker
    .setModelDisable({ kind: 'provider-hidden', providerId, hidden })
    .catch(() => toast.error(errorText));
}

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
  poolName?: string;
}) {
  const { api: pageApi, hooks: pageHooks, target } = useProvidersPageSource();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const localGroups = pageHooks.useLocalProviderGroupsState();
  const providerUse = useProviderUseEntry(target.kind === 'local' && provider.remoteInvocationEnabled === true ? provider.id : null);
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
            t('settings.providers.detail.remoteAccess.descriptionGroup')
          ) : (
            t('settings.providers.detail.remoteAccess.description')
          )}
        </span>
        {enabled && providerUse.entry && providerUse.view ? (
          <ProviderUseAutoOpenedNote entry={providerUse.entry} view={providerUse.view} />
        ) : null}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        <ProviderShareEntryButton
          groupSize={group ? providerGroupDeviceCount(group.members) : null}
          pendingCount={pendingShareRequests}
          onOpen={onManageShare}
        />
        <Switch data-setting-id={providersSettings.sharing.id}
          checked={enabled}
          disabled={busy || !remoteControlEnabled || poolName !== undefined || (!supportsRemoteProviderInvocation(provider.id) && !enabled)}
          aria-label={t('settings.providers.detail.remoteAccess.ariaLabel')}
          onCheckedChange={(next) => {
            if (next && !supportsRemoteProviderInvocation(provider.id)) return;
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

const withdrawnLog = createLogger('ProvidersWithdrawnModels');
type WithdrawnModelsOwnedReview = WithdrawnModelsReview & {
  dataOwnerId: string | null;
  ownerGeneration: number | null;
};

type ProviderOwnerScope = { dataOwnerId: string | null; ownerGeneration: number };
async function readProviderOwnerScope(pageApi: ProvidersPageSourceApi): Promise<ProviderOwnerScope> {
  const { dataOwnerId, ownerGeneration } = await pageApi.maker.listProviders();
  return { dataOwnerId, ownerGeneration };
}
function supportsBuiltinConnectionManagement(provider: ProviderView): boolean {
  return (
    provider.source === 'builtin' &&
    provider.id !== 'xd' &&
    !provider.subscriptionPool &&
    (['openai', 'anthropic', 'xai', PI_GOOGLE_AI_ULTRA_PROVIDER].includes(provider.id) ||
      (provider.auth.method === 'oauth' && !!provider.auth.oauth) ||
      (provider.auth.method === 'apiKey' && isBuiltinApiKeyProviderId(provider.id)))
  );
}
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
  { dataOwnerId, ownerGeneration }: ProviderOwnerScope,
  options?: CustomProviderUpdateOptions,
): Promise<CustomProviderUpdateResult | void> {
  const scope = { dataOwnerId, ownerGeneration };
  if (provider.source === 'builtin') {
    if (!supportsBuiltinConnectionManagement(provider))
      throw new Error('Provider connection management is unavailable');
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
      const { dataOwnerId, ownerGeneration } = await pageApi.maker.listProviders();
      const scope = { dataOwnerId, ownerGeneration };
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
      if (provider.id === 'openai') {
        await pageApi.builtinApiKeyRemove('openai-images', scope);
      }
      await pageApi.maker.setProviderPresentation({
        providerId: provider.id,
        action: 'remove',
        ...scope,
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
    provider.agents.length || provider.availableMediaModelIds?.length ? 'ready' : 'pending',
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

const ProviderTaskUsageContext = createContext<ProviderTaskUsage | null>(null);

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
  identityBadge?: ReactNode;
  subtitle: string;
  status?: { kind: 'connected' | 'reconnect-required' | 'neutral'; label?: string };
  primaryAction?: { label: string; onClick: () => void; disabled?: boolean };
  editAction?: { label: string; onClick: () => void; disabled?: boolean };
  deleteAction?: { label: string; onClick: () => void };
  provider?: ProviderView;
  detail?: ReactNode;
  badge?: ReactNode;
  menuItems?: ReactNode;
  menuFooter?: ReactNode;
  assetModule?: ReactNode;
}) {
  const { api: pageApi, hooks: pageHooks, can, target } = useProvidersPageSource();
  const { t } = useTranslation();
  const loginPrompt = pageHooks.useProviderLoginPrompt(provider?.id);
  const shownDetail = loginPrompt ?? detail;
  const taskUsage = useContext(ProviderTaskUsageContext);
  const taskHeader = useProviderTaskHeader(provider ? taskUsage ?? undefined : undefined, { providerName: provider ? providerDisplayName(provider, t) : title });
  const management = useProviderManagement(provider);
  const borrowing = pageHooks.useProviderBorrow(provider).borrowed !== null;
  const providerUse = useProviderUseEntry(target.kind === 'local' && can('runLocation') ? provider?.id : null);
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
  const hasMenuActions = canRename || showEdit || can('pickerHide') || showDisable
    || Boolean(menuItems) || Boolean(menuFooter) || Boolean(resolvedDelete);
  const subscription = pageHooks.useProviderSubscriptionCard(provider);
  const resetEnabled = can('codexLimits') && Boolean(provider && providerUsageReaderSource({ ...provider, suspended: false }) === 'codex');
  const { snapshot: resetSnapshot, refresh: refreshResets } = pageHooks.useCodexRateLimits(resetEnabled, provider?.id ?? 'openai');
  const manualReset = pageHooks.useCodexRateLimitReset(resetSnapshot, refreshResets, provider?.id ?? 'openai');
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const hasDetail = Boolean(shownDetail);
  const detailWasOpen = useRef(false);
  useLayoutEffect(() => {
    if (hasDetail && !detailWasOpen.current && detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
    detailWasOpen.current = hasDetail;
  }, [hasDetail]);
  const subscriptionProduct =
    provider?.access?.kind === 'subscription' ? provider.access.product : null;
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

  const subscriptionKind = !provider ? null
    : isSubscriptionProvider(provider.id) ? provider.id
      : provider.subscriptionAccountPool ?? provider.subscriptionPool ?? null;
  const subscriptionPool = subscriptionKind && provider ? provider.id : null;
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
        <CodexResetCredits providerId={provider?.id} onChanged={target.kind === 'local' ? refreshResets : undefined} key={provider?.id} variant="embedded" snapshot={resetSnapshot} busy={manualReset.busy} canReset={manualReset.canReset} canRetry={manualReset.canRetry} onReset={(credit) => void manualReset.reset(credit)} />
      ) : null}
    </QuotaHoverCard>
  ) : null;

  return (
    <div ref={taskHeader.rootRef} className="flex min-h-0 flex-1 flex-col">
      <ProviderAccountHeader
        icon={provider && (isProviderConnectionIcon(provider.logoKind) || provider.customIcon) ? providerIcon(provider, 18) : icon}
        title={provider ? providerDisplayName(provider, t) : title}
        subtitle={provider && can('runLocation') && !providerUse.entry ? (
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
        {provider && providerUse.entry && providerUse.view ? (
          <ProviderUseViaNote
            key={`use-via:${provider.id}`}
            provider={provider}
            entry={providerUse.entry}
            view={providerUse.view}
            {...(primaryAction && !primaryAction.disabled ? { signIn: primaryAction.onClick } : {})}
          />
        ) : null}
        {shownDetail && <div className="px-5 pb-4">{shownDetail}</div>}
        {provider && providerUse.entry && providerUse.view ? (
          <ProviderUseSection key={`use:${provider.id}`} entry={providerUse.entry} view={providerUse.view} />
        ) : null}
        {provider?.subscriptionFastPolicy && can('modelSettings') && <div className="px-5 pb-4"><SubscriptionFastSetting key={provider.id} provider={provider} deviceId={target.kind === 'remote' ? target.deviceId : undefined} /></div>}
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
            localHost={target.kind === 'local'}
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
  const pooled = pool?.configured ?? (provider?.subscriptionAccountPool === providerId);
  if (!pooled) return providerId === 'anthropic'
    ? <AnthropicHeader provider={provider} onChanged={onChanged}>{children}</AnthropicHeader>
    : <OpenAiHeader provider={provider} onChanged={onChanged}>{children}</OpenAiHeader>;
  const poolUnknown = !connected && readUnknown;
  const accounts = pool?.accounts;
  const account = accounts?.length === 1 ? accounts[0] : accounts?.find(account => account.id === 'default');
  const signIn = account ? { action: 'login' as const, accountId: account.id }
    : accounts?.length === 0 ? { action: 'add' as const } : undefined;
  const actionLabel = login.current ? 'settings.providers.button.cancel'
    : connected ? (can('disconnect') ? 'settings.providers.button.disconnect' : undefined)
    : poolUnknown ? 'subscriptionAccounts.signIn.retry'
    : signIn && can('setup') ? 'subscriptionAccounts.login' : undefined;
  const act = async () => {
    if (poolUnknown && !login.current) {
      setBusy(true);
      try { await refreshRef.current(); } finally { setBusy(false); }
      return;
    }
    if (login.current) {
      await pageApi.subscriptionAccounts.command({ action: 'cancel', providerId, loginKey: login.current }).catch(() => {});
      return;
    }
    setBusy(true);
    try {
      if (connected) {
        if (!provider) return;
        const scope = await pageApi.maker.listProviders();
        const prefix = providerId === 'anthropic' ? 'claude' : 'codex';
        if (!(await confirm({
          title: t(`settings.connections.${prefix}.logoutConfirm.title`),
          description: t(`settings.connections.${prefix}.logoutConfirm.description`),
          confirmText: t(`settings.connections.${prefix}.logoutConfirm.confirm`),
        }))) return;
        await disconnectProvider(pageApi, provider, scope);
      } else if (signIn) {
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
  const { api: pageApi, hooks: pageHooks, can, target } = useProvidersPageSource();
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
      primaryAction={(connected ? can('disconnect') : can('setup') || (target.kind === 'local' && isHostWeb() && !(reconnectRequired && credentialScope === 'system-shared'))) ? primaryAction : undefined}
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
        can('setup') && !connected && (!loggingIn || deviceLogin) ? (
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
      observeProgress: deviceFlow || xaiDeviceFlow || provider.auth.native === 'codex' || provider.id === PI_GOOGLE_AI_ULTRA_PROVIDER,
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
    !can('setup') ? undefined
    : loggingIn && (deviceFlow || xaiDeviceLogin) ? (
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
  const { api: pageApi, hooks: pageHooks, can, target, DeviceCredit } = useProvidersPageSource();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const { mode, user } = useAuth();
  const { key, hasSavedKey, clearKey } = pageHooks.useApiKey();
  const syncStatus = pageHooks.useModelAccessStatus();
  const connected = provider?.connected ?? false;
  const [rotating, setRotating] = useState(false);

  const cindyCredit = can('cindyCredit');
  const billingAccessible = canAccessBillingSettings({
    mode,
    membershipKind: user?.membershipKind ?? null,
  });
  const credit = pageHooks.useModelAccessCreditUsageResult(cindyCredit && billingAccessible);
  const debt = formatOutstandingDebt(credit.usage, i18n.resolvedLanguage ?? i18n.language);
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

  const disconnectable = connected && can('disconnect');
  const menuItems = serverManaged || disconnectable ? (
    <>
      {serverManaged && (
        <DropdownMenuItem onClick={handleRetry}>
          <RefreshCw size={14} className="mr-2.5 text-[var(--text-tertiary)]" />
          {t('settings.providers.xd.sync.refresh')}
        </DropdownMenuItem>
      )}
      {serverManaged && !(target.kind === 'local' && isHostWeb()) && (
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
              <p
                className="mt-1.5 text-20 font-medium leading-[1.3] tracking-[-0.02em] tabular-nums"
                style={{ color: 'var(--text-primary)' }}
              >
                {debt ?? formatBillingAmount(
                  assetState.available,
                  BILLING_CURRENCY,
                  i18n.resolvedLanguage ?? i18n.language,
                )}
              </p>
            </div>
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
      const scope = await readProviderOwnerScope(pageApi);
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
  stateNote?: boolean;
}) {
  const { hooks: pageHooks, can } = useProvidersPageSource();
  const { t } = useTranslation();
  const management = useProviderManagement(provider);
  const { borrowed, borrowedCatalog } = pageHooks.useProviderBorrow(provider);
  const borrowing = borrowed !== null;
  const localLive = useManagedLocalRuntimeLive(provider.id);
  const modelCount = useMemo(
    () => borrowedCatalog
      ? borrowedProviderModelCount(borrowedCatalog)
      : providerHasModels(provider) ? buildUnionRows(provider).length : null,
    [provider, borrowedCatalog],
  );
  const title = providerDisplayName(provider, t);
  return (
    <div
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
          onDoubleClick={!can('rename') || provider.id === 'xd' ? undefined : () => void management.rename()}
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
            <span
              className="shrink-0 select-none text-11"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('settings.providers.pill.suspended')}
            </span>
          ) : stateNote && provider.hidden ? (
            <span
              className="shrink-0 select-none text-11"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('settings.providers.pill.hidden')}
            </span>
          ) : (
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

const PROVIDER_PAGE_TARGET_PARAMS = [
  'connect', 'wizard', 'import', 'model', 'agent', 'section',
  PROVIDER_SHARE_MANAGE_PARAM, PROVIDER_SHARE_RECEIVED_PARAM, PLUGIN_ENGINE_SETTINGS_PARAM, 'route', 'buddyDevice',
] as const;

const ownerSubscriptionPoolViews = new WeakMap<DataOwnerGeneration, Map<string, Map<string, SubscriptionPoolView>>>();

function getOwnerSubscriptionPoolViews(owner: DataOwnerGeneration, scopeKey: string): Map<string, SubscriptionPoolView> {
  let byScope = ownerSubscriptionPoolViews.get(owner);
  if (!byScope) {
    byScope = new Map();
    ownerSubscriptionPoolViews.set(owner, byScope);
  }
  let map = byScope.get(scopeKey);
  if (!map) {
    map = new Map<string, SubscriptionPoolView>();
    byScope.set(scopeKey, map);
  }
  return map;
}

type ShareManageTarget =
  | { kind: 'local'; providerId: string }
  | { kind: 'remote'; entry: OwnRemoteProvider }
  | { kind: 'remote-engine'; entry: OwnRemotePluginEngine }
  | { kind: 'selection' };

export function ProvidersSection({ routing = false, onRoutingChange, routingFallback }: {
  routing?: boolean;
  onRoutingChange?: (routing: boolean) => void;
  routingFallback?: ReactNode;
} = {}) {
  const { api: pageApi, hooks: pageHooks, can, target } = useProvidersPageSource();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [routingFocus, setRoutingFocus] = useState<{ providerId: string; at: number } | null>(null);
  const [routingRouteFocus, setRoutingRouteFocus] = useState<{ routeId: string; at: number } | null>(null);
  const [routingBuddyFocus, setRoutingBuddyFocus] = useState<{ deviceId: string } | null>(null);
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
  const codexAuth = pageHooks.useCodexAuth();
  const [openaiPoolState, setOpenaiPoolState] = useState<{ dataOwnerId: string | null; connected: boolean } | null>(null);
  const onOpenaiPoolConnectionChange = useCallback((connected: boolean | null) => {
    setOpenaiPoolState(connected === null ? null : { dataOwnerId, connected });
  }, [dataOwnerId]);
  const poolViewsScope = target.kind === 'remote' ? target.deviceId : 'local';
  const currentOwner = getDataOwnerGeneration();
  const subscriptionPoolViews = useMemo(
    () => getOwnerSubscriptionPoolViews(currentOwner, poolViewsScope),
    [currentOwner, poolViewsScope, dataOwnerId, ownerGeneration],
  );
  const remoteControlEnabled = pageHooks.useRemoteControlEnabled();
  const pendingShareRequests = pageHooks.useProviderSharePendingRequests();
  const pendingReshares = pageHooks.useProviderSharePendingReshares();
  const pendingShareCounts = useMemo(
    () => pendingRequestCountByProvider([
      ...pendingShareRequests.filter((item) => !item.hostDeviceId).map((item) => item.share),
      ...pendingReshares.map((item) => item.share),
    ]),
    [pendingShareRequests, pendingReshares],
  );
  const [shareTarget, setShareTarget] = useState<ShareManageTarget | null>(null);
  const sharing = shareTarget !== null;
  const shareLimitsDrafts = useState<RemoteAgentLimitsDrafts>({});
  const [, setShareLimitsDrafts] = shareLimitsDrafts;
  useEffect(() => setShareLimitsDrafts({}), [dataOwnerId, setShareLimitsDrafts, sharing]);
  const railId = useId();
  const [railOpen, setRailOpen] = useState(false);
  const { entry: searchEntry, activation: searchActivation } = useSettingsSearchNavigation();
  useEffect(() => {
    if (searchEntry?.tab === 'providers') {
      setRailOpen(searchEntry.id === providersSettings.addProvider.id || searchEntry.id === providersSettings.localImport.id);
      setShareTarget(null);
    }
  }, [searchEntry, searchActivation]);
  const openaiReconnectRequired = codexAuth.state.kind === 'reconnect-required';

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedShareId, setSelectedShareId] = useState<string | null>(null);
  const [selectedInvitationId, setSelectedInvitationId] = useState<string | null>(null);
  const [retainingInvitation, setRetainingInvitation] = useState<{
    invitation: ProviderShareInvitation;
    epoch: number;
  } | null>(null);
  const [pendingAcceptedShare, setPendingAcceptedShare] = useState<{
    shareId: string;
    epoch: number;
  } | null>(null);
  const selectionEpochRef = useRef(0);
  const retainingInvitationRef = useRef<{ invitation: ProviderShareInvitation; epoch: number } | null>(null);
  retainingInvitationRef.current = retainingInvitation;
  const [selectedRemoteKey, setSelectedRemoteKey] = useState<string | null>(null);
  const [selectedUseKey, setSelectedUseKey] = useState<string | null>(null);
  const providerUseView = useProviderUseView(target.kind === 'local' && can('runLocation'));
  const activeProviderUse = target.kind === 'local' && providerUseActive(providerUseView) ? providerUseView : null;
  const selectedUseEntry = selectedUseKey && activeProviderUse
    ? activeProviderUse.entries.find((entry) => entry.key === selectedUseKey && !entry.localProviderId) ?? null
    : null;
  const { received: receivedShares, loaded: receivedSharesLoaded, retryCatalogShareIds } = pageHooks.useProviderShareReceived();
  const receivedSharesRef = useRef(receivedShares);
  receivedSharesRef.current = receivedShares;
  const useShareInvitations = pageHooks.useProviderShareInvitations ?? useEmptyProviderShareInvitations;
  const receivedInvitations = useShareInvitations();
  const retryCatalogShareId = selectedShareId && retryCatalogShareIds?.has(selectedShareId) ? selectedShareId : null;
  const selectedShare = selectedShareId
    ? receivedShares.find((share) => share.shareId === selectedShareId) ?? null
    : null;
  const selectedInvitation = selectedInvitationId
    ? receivedInvitations.find((invitation) => invitation.memberId === selectedInvitationId)
      ?? (retainingInvitation?.invitation.memberId === selectedInvitationId ? retainingInvitation.invitation : null)
    : null;
  const providerGroups = pageHooks.useLocalProviderGroupsState();
  const {
    entries: offeredRemoteProviders,
    hiddenShareIds: groupedShareIds,
    ownedShares,
    devices: controllableDevices,
    catalogs: remoteTaskCatalogs, groups: taskGroups,
  } = pageHooks.useOwnRemoteProviderList();
  const offeredRemotePluginEngines = pageHooks.useOwnRemotePluginEngines(controllableDevices, can('otherDevices'));
  const remoteDisable = pageHooks.useRemoteProviderDisable();
  const ownRemoteProviders = useMemo(() => offeredRemoteProviders.map(entry => remoteDisable.isDisabled(entry.deviceId, entry.provider.id)
    ? { ...entry, provider: { ...entry.provider, suspended: true } } : entry), [offeredRemoteProviders, remoteDisable]);
  const selectedRemote = selectedRemoteKey
    ? ownRemoteProviders.find((entry) => entry.key === selectedRemoteKey) ?? null
    : null;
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
  const otherDeviceSelected = selectedShare !== null || selectedInvitation !== null || retryCatalogShareId !== null || selectedRemote !== null || selectedEngine !== null
    || selectedRemoteEngine !== null || selectedUseEntry !== null;
  const selectProvider = useCallback((providerId: string) => {
    selectionEpochRef.current += 1;
    setShareTarget(null);
    setRailOpen(false);
    setSelectedUseKey(null);
    setSelectedShareId(null);
    setSelectedInvitationId(null);
    setRetainingInvitation(null);
    setPendingAcceptedShare(null);
    setSelectedRemoteKey(null);
    setSelectedEngineKey(null);
    setSelectedId(providerId);
  }, []);
  const selectShare = useCallback((shareId: string) => {
    selectionEpochRef.current += 1;
    setShareTarget(null);
    setRailOpen(false);
    setSelectedUseKey(null);
    setSelectedInvitationId(null);
    setRetainingInvitation(null);
    setPendingAcceptedShare(null);
    setSelectedRemoteKey(null);
    setSelectedEngineKey(null);
    setSelectedShareId(shareId);
  }, []);
  const selectInvitation = useCallback((memberId: string) => {
    selectionEpochRef.current += 1;
    setShareTarget(null);
    setRailOpen(false);
    setSelectedUseKey(null);
    setSelectedShareId(null);
    setRetainingInvitation(null);
    setPendingAcceptedShare(null);
    setSelectedRemoteKey(null);
    setSelectedEngineKey(null);
    setSelectedInvitationId(memberId);
  }, []);
  const selectRemote = useCallback((key: string) => {
    selectionEpochRef.current += 1;
    setShareTarget(null);
    setRailOpen(false);
    setSelectedUseKey(null);
    setSelectedShareId(null);
    setSelectedInvitationId(null);
    setRetainingInvitation(null);
    setPendingAcceptedShare(null);
    setSelectedEngineKey(null);
    setSelectedRemoteKey(key);
  }, []);
  const selectEngine = useCallback((key: string) => {
    selectionEpochRef.current += 1;
    setShareTarget(null);
    setRailOpen(false);
    setSelectedUseKey(null);
    setSelectedShareId(null);
    setSelectedInvitationId(null);
    setRetainingInvitation(null);
    setPendingAcceptedShare(null);
    setSelectedRemoteKey(null);
    setSelectedEngineKey(key);
  }, []);
  useEffect(() => {
    setRetainingInvitation(null);
    setPendingAcceptedShare(null);
  }, [dataOwnerId, ownerGeneration]);
  useEffect(() => {
    if (!pendingAcceptedShare) return;
    if (selectionEpochRef.current !== pendingAcceptedShare.epoch) {
      setPendingAcceptedShare(null);
      return;
    }
    if (receivedShares.some((share) => share.shareId === pendingAcceptedShare.shareId)) {
      selectShare(pendingAcceptedShare.shareId);
    }
  }, [pendingAcceptedShare, receivedShares, selectShare]);
  const handleInvitationActionStart = useCallback((invitation: ProviderShareInvitation) => {
    setPendingAcceptedShare(null);
    setRetainingInvitation({ invitation, epoch: selectionEpochRef.current });
  }, []);
  const handleInvitationActionEnd = useCallback((invitation: ProviderShareInvitation) => {
    setRetainingInvitation((current) => (current?.invitation.memberId === invitation.memberId ? null : current));
  }, []);
  const handleInvitationAccepted = useCallback((shareId: string, invitation: ProviderShareInvitation) => {
    const retained = retainingInvitationRef.current;
    const sameSelection = retained?.invitation.memberId === invitation.memberId
      && selectionEpochRef.current === retained.epoch;
    if (!sameSelection) {
      setRetainingInvitation((current) => (current?.invitation.memberId === invitation.memberId ? null : current));
      return;
    }
    if (receivedSharesRef.current.some((share) => share.shareId === shareId)) {
      selectShare(shareId);
      return;
    }
    setPendingAcceptedShare({ shareId, epoch: retained.epoch });
  }, [selectShare]);
  const handleInvitationDeclined = useCallback((invitation: ProviderShareInvitation) => {
    const retained = retainingInvitationRef.current;
    const sameSelection = retained?.invitation.memberId === invitation.memberId
      && selectionEpochRef.current === retained.epoch;
    setRetainingInvitation((current) => (current?.invitation.memberId === invitation.memberId ? null : current));
    setPendingAcceptedShare(null);
    if (sameSelection) {
      setSelectedInvitationId((current) => (current === invitation.memberId ? null : current));
    }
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
  const [speechProvider, setSpeechProvider] = useState<{ provider: ProviderView; owner: string | null; generation: number | null; mode?: 'realtime' } | null>(null);
  const [wizard, setWizard] = useState<null | { entry?: WizardEntry; detected?: DetectedProviderDraft }>(null);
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
  const [rediscovering, setRediscovering] = useState(false);
  const [refreshingProviderId, setRefreshingProviderId] = useState<string | null>(null);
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
  const [withdrawnReview, setWithdrawnReview] = useState<WithdrawnModelsOwnedReview | null>(null);
  const [removingWithdrawn, setRemovingWithdrawn] = useState(false);
  const withdrawnToastIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!can('refreshModels')) return;
    void pageApi.maker
      .requestProviderModelsAutoRefresh('providers-open')
      .catch(() => undefined);
  }, []);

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

  const borrowableIds = useMemo(
    () => new Set(ownRemoteProviders.filter(entry => !entry.group).map(entry => entry.provider.id)),
    [ownRemoteProviders],
  );
  const visibleProviders = useMemo(() => {
    const rows: ProviderView[] = [];
    for (const p of providers) {
      if (p.removed || (p.subscriptionPoolAlias && !ownedShares.get(null)?.has(p.id))) continue;
      if (p.source === 'builtin') {
        const openaiHasImageCap = p.id === 'openai' && (p.imageModels?.length ?? 0) > 0;
        if (
          p.id === 'xd' ||
          p.connected ||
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
    const localDuplicates = duplicateSubscriptionProviders(localBase.filter(provider => !localExempt(provider.id)));
    const sharedRemoteProviders = ownRemoteProviders.filter(entry => ownedShares.get(entry.deviceId)?.has(entry.provider.id));
    const unsharedRemoteProviders = ownRemoteProviders.filter(entry => !ownedShares.get(entry.deviceId)?.has(entry.provider.id));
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

  useEffect(() => {
    if (observedProviderIdsRef.current.dataOwnerId !== dataOwnerId) {
      observedProviderIdsRef.current = { dataOwnerId, ids: new Set<string>() };
    }
    const observedProviderIds = observedProviderIdsRef.current.ids;
    const visibleIds = listProviders.map((provider) => provider.id);
    const persistedIds = new Set(providerOrder);
    const unrecordedIds = listProviders
      .filter((provider) => !isOrganizationManagedProvider(provider))
      .map((provider) => provider.id)
      .filter((providerId) => !observedProviderIds.has(providerId) && !persistedIds.has(providerId));
    visibleIds.forEach((providerId) => observedProviderIds.add(providerId));
    if (unrecordedIds.length === 0 || ownerGeneration === null || !can('order') || target.kind !== 'local') return;
    void Promise.all(
      unrecordedIds.map((providerId) =>
        pageApi.maker.setProviderOrder(dataOwnerId, ownerGeneration, [providerId]),
      ),
    ).catch(() => {
      refetch();
      toast.error(t('settings.providers.order.saveFailed'));
    });
  }, [dataOwnerId, listProviders, ownerGeneration, providerOrder, refetch, t]);

  const persistVisibleProviderOrder = useCallback(
    (reorderedVisibleIds: string[]): void => {
      if (!can('order')) return;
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
          refetch();
          toast.error(t('settings.providers.order.saveFailed'));
        });
    },
    [can, dataOwnerId, listProviders, ownerGeneration, refetch, selectedId, t],
  );

  const moveProviderWithKeyboard = useCallback(
    (providerId: string, delta: -1 | 1, currentIds: readonly string[]): void => {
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

  useEffect(() => {
    if (routing) setShareTarget(null);
  }, [routing]);
  const [searchParams, replaceSearchParams] = useSettingsSearchParams();
  useEffect(() => {
    const target = searchParams.get(PROVIDER_SHARE_MANAGE_PARAM);
    if (!target) return;
    const engineKey = pluginEngineKeyFromProviderId(target);
    if (engineKey) selectEngine(engineKey);
    else selectProvider(target);
    setOpenOnRouting(false);
    setShareTarget({ kind: 'local', providerId: target });
    const next = new URLSearchParams(searchParams);
    next.delete(PROVIDER_SHARE_MANAGE_PARAM);
    replaceSearchParams(next);
  }, [searchParams, replaceSearchParams, selectEngine, selectProvider]);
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
    replaceSearchParams(next);
  }, [searchParams, replaceSearchParams, routing]);
  useEffect(() => {
    const deviceId = searchParams.get('buddyDevice');
    if (!routing || !deviceId) return;
    setRoutingBuddyFocus({ deviceId });
    const next = new URLSearchParams(searchParams);
    next.delete('buddyDevice');
    replaceSearchParams(next);
  }, [searchParams, replaceSearchParams, routing]);
  const selectionKey = `${selectedId ?? ''}\n${selectedShareId ?? ''}\n${selectedRemoteKey ?? ''}\n${selectedEngineKey ?? ''}${selectedInvitationId ? `\n${selectedInvitationId}` : ''}`;
  const smartRouting = can('smartRouting');
  const [openOnRouting, setOpenOnRouting] = useState(() => target.kind === 'local' && smartRouting && !routing && Boolean(onRoutingChange)
    && searchEntry?.tab !== 'providers'
    && !PROVIDER_PAGE_TARGET_PARAMS.some((key) => searchParams.has(key)));
  const {
    config: openRoutingConfig,
    loaded: openRoutingLoaded,
    loadFailed: openRoutingFailed = false,
  } = pageHooks.useModelGroups(openOnRouting);
  const autoOpenRouting = !sharing && openOnRouting && openRoutingLoaded && hasSmartRoutes(openRoutingConfig);
  const awaitingOpenRouting = !sharing && openOnRouting && !openRoutingLoaded && !openRoutingFailed;
  const effectiveRouting = smartRouting && !sharing && (routing || autoOpenRouting);
  const [hideAccounts, setHideAccounts] = useState(false);
  const privateRouting = effectiveRouting && hideAccounts;
  const hideProviderSelection = effectiveRouting || awaitingOpenRouting;
  const [routingVisited, setRoutingVisited] = useState(effectiveRouting);
  if (effectiveRouting && !routingVisited) setRoutingVisited(true);
  useEffect(() => {
    if (!smartRouting || (!openOnRouting && !routing)) return;
    void loadModelGroupsSection().catch(() => undefined);
    void loadOtherModelSettings().catch(() => undefined);
  }, [openOnRouting, routing]);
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
      const direct = ownRemoteProviders.find((item) => item.deviceId === source.agentDeviceId && item.provider.id === source.providerId);
      const owner = direct ? undefined : taskGroups.memberOf.get(remoteProviderEntryKey(source.agentDeviceId, source.providerId));
      if (owner?.deviceId === null) {
        if (!byId.has(owner.providerId)) return null;
        open = () => { selectProvider(owner.providerId); return `${owner.providerId}\n\n\n`; };
      } else {
        const entry = direct ?? (owner && ownRemoteProviders.find((item) => item.deviceId === owner.deviceId && item.provider.id === owner.providerId));
        if (!entry) return null;
        open = () => { selectRemote(entry.key); return `${selectedId ?? ''}\n\n${entry.key}\n`; };
      }
    }
    return () => {
      setFocusedModel(null);
      beginRoutingReturn(open());
      onRoutingChange(false);
    };
  }, [beginRoutingReturn, byId, onRoutingChange, ownRemoteProviders, pluginEngines, receivedShares, remotePluginEngines, selectEngine, selectProvider, selectRemote, selectShare, selectedId, taskGroups.memberOf]);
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
      setShareTarget(null);
      setFocusedModel(null);
      selectShare(target);
    }
    const next = new URLSearchParams(searchParams);
    next.delete(PROVIDER_SHARE_RECEIVED_PARAM);
    replaceSearchParams(next);
  }, [searchParams, replaceSearchParams, receivedSharesLoaded, receivedShares, selectShare, selectionKey]);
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
      setFocusedModel(null);
      selectEngine(target);
    }
    const next = new URLSearchParams(searchParams);
    next.delete(PLUGIN_ENGINE_SETTINGS_PARAM);
    replaceSearchParams(next);
  }, [searchParams, replaceSearchParams, pluginEngines, pluginEnginesSettled, selectEngine, selectionKey]);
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
    setShareTarget(null);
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
    replaceSearchParams(next);
  }, [loading, searchParams, replaceSearchParams, byId, listProviders, selectProvider]);

  const showCindySignin = !byId.has('xd');
  const cindySigninActive =
    showCindySignin &&
    (selectedId === CINDY_SIGNIN_ID || (selectedId == null && listProviders.length === 0));

  const defaultSelectedIdRef = useRef<string | null>(null);
  const effectiveSelected = useMemo(() => {
    const selected = listProviders.find((p) => p.id === selectedId)
      ?? listProviders.find((p) => p.id === defaultSelectedIdRef.current)
      ?? listProviders.find((p) => !p.suspended && !p.hidden)
      ?? listProviders[0] ?? null;
    defaultSelectedIdRef.current = selected?.id ?? null;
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
  const selectedBorrowedModels = selectedBorrow.borrowed && selectedBorrow.borrowedCatalog
    ? { device: selectedBorrow.borrowed, catalog: selectedBorrow.borrowedCatalog }
    : null;

  const handleDelete = useCallback(
    async (p: ProviderView) => {
      try {
        const scope = await readProviderOwnerScope(pageApi);
        const ok = await confirm({
          title: t('settings.providers.custom.deleteConfirm.title'),
          description: t(ownedShares.get(null)?.has(p.id)
            ? 'settings.providers.custom.deleteConfirm.sharedDescription'
            : 'settings.providers.custom.deleteConfirm.description', { name: p.name }),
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
    [confirm, confirmProviderChange, ownedShares, pageApi, t],
  );

  const handleDeleteOllama = useCallback(async () => {
    try {
      const scope = await readProviderOwnerScope(pageApi);
      const ok = await confirm({
        title: t('settings.providers.local.deleteConfirmTitle'),
        description: t(ownedShares.get(null)?.has(MANAGED_OLLAMA_PROVIDER_ID)
          ? 'settings.providers.local.deleteConfirmSharedBody'
          : 'settings.providers.local.deleteConfirmBody'),
        confirmText: t('settings.providers.custom.deleteConfirm.confirm'),
        cancelText: t('settings.providers.custom.deleteConfirm.cancel'),
      });
      if (!ok) return;
      await pageApi.customProviders.delete(MANAGED_OLLAMA_PROVIDER_ID, scope);
      toast.success(t('settings.providers.custom.toast.deleted'));
    } catch {
      toast.error(t('settings.providers.custom.toast.deleteFailed'));
    }
  }, [confirm, ownedShares, pageApi, t]);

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
        let vertexUnavailable = false;
        let flashAccessRevoked = false;
        const refreshedAgents = new Set<AgentKind>();
        const loopbackNoAuth = p.auth.method === 'none' && p.agents.length > 0 && p.agents.every((agent) => {
          const routing = p.routing[agent];
          return !!routing
            && isLoopbackProviderUrl(routing.upstream)
            && (routing.modelsUrl === undefined || isLoopbackProviderUrl(routing.modelsUrl));
        });
        let catalogsComplete = p.auth.method === 'apiKey' || loopbackNoAuth;
        let withdrawnSuspicious = false;
        const withdrawn = new Map<string, { id: string; name: string; agents: AgentKind[] }>();
        const absentByAgent = new Map<AgentKind, Set<string>>();
        const listingReceipts: Partial<Record<AgentKind, string>> = {};
        const refreshBatch = crypto.randomUUID();
        const batch = await pageApi.customProviders.fetchModelsForRefresh(p, config);
        for (const agent of p.agents) {
          const rt = config.runtimes[agent];
          if (!rt?.baseUrl) continue;
          const authMethod =
            p.auth.method === 'none' ? 'none' : p.auth.method === 'oauth' ? 'oauth' : 'apiKey';
          const apiKey = !batch && authMethod === 'apiKey' ? await pageApi.customProviders.readKey(p.id, agent) : null;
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
          if (r.detail === MODEL_DISCOVERY_CONTEXT_CHANGED) {
            toast.error(t('settings.providers.models.refreshFailed'));
            refetch();
            return;
          }
          if (r.glmFlashProbe === 'unavailable' && rt.models.some(hasGlmFlashDiscovery)) {
            rt.models = rt.models.map(clearGlmFlashDiscovery);
            flashAccessRevoked = true;
          }
          if (!r.ok || !r.models) {
            if (!failureCode || failureCode === 'UNKNOWN' || r.code === 'AUTH_INVALID') {
              failureCode = r.code;
              vertexUnavailable = vertexCatalogUnavailable(rt, authMethod, r.code);
            }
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
          const openRouterCatalog = openRouterDiscoveryCatalogUrl(rt.baseUrl, rt.modelsUrl ?? config.auth?.oauth?.modelsDiscoveryUrl);
          const merged = appendDiscoveredCustomProviderModels(
            rt.models,
            r.models,
            openRouterCatalog,
          );
          rt.models = merged.models;
          added += merged.addedIds.length;
          if (!isCompleteModelListing(r)) {
            catalogsComplete = false;
          } else {
            const result = findWithdrawnCustomProviderModels(merged.models, r.models);
            withdrawnSuspicious ||= result.suspicious;
            absentByAgent.set(agent, new Set(result.withdrawn.map((model) => model.id)));
            for (const model of result.withdrawn) {
              const entry = withdrawn.get(model.id);
              if (entry) entry.agents.push(agent);
              else withdrawn.set(model.id, { id: model.id, name: model.name || model.id, agents: [agent] });
            }
          }
        }
        if (!refreshedAgents.size) {
          if (flashAccessRevoked) {
            const saved = await confirmProviderChange(options => pageApi.customProviders.update(config, {}, options));
            if (!saved) return;
            refetch();
          }
          toast.error(t(vertexUnavailable ? 'settings.providers.models.vertexCatalogUnavailable'
            : failureCode === 'AUTH_INVALID' && p.auth.method === 'oauth'
            ? 'settings.providers.models.refreshReconnect'
            : failureCode && failureCode !== 'UNKNOWN'
              ? `providerError.${failureCode}`
              : 'settings.providers.models.refreshFailed'));
          return;
        }
        for (const agent of Object.keys(config.runtimes) as AgentKind[]) {
          const runtime = config.runtimes[agent];
          if (!runtime) continue;
          const absent = catalogsComplete ? absentByAgent.get(agent) : undefined;
          runtime.models = runtime.models.map(({ missingUpstream: _missing, ...model }) =>
            absent?.has(model.id) ? { ...model, missingUpstream: true as const } : model);
        }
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

  const removeWithdrawnModels = useCallback(
    async (modelIds: string[]) => {
      const review = withdrawnReview;
      if (!review || removingWithdrawn || refreshingProviderIdRef.current === review.providerId) return;
      const provider = providers.find((candidate) => candidate.id === review.providerId);
      if (!provider || review.dataOwnerId !== dataOwnerId || review.ownerGeneration !== ownerGeneration) {
        setWithdrawnReview(null);
        toast.error(t('settings.providers.models.withdrawn.removeFailed'));
        return;
      }
      setRemovingWithdrawn(true);
      const owner = getDataOwnerGeneration();
      try {
        const chosen = new Set(modelIds);
        const targets = review.models.filter((model) => chosen.has(model.id))
          .flatMap((model) => model.agents.map((agent) => ({ agent, modelId: model.id })));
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
        const disableBatches: string[][] = [];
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

  const handleRefreshBuiltinModels = useCallback(
    async (p: ProviderView) => {
      if (!isBuiltinRefreshableProviderId(p.id) || !beginProviderRefresh(p.id)) return;
      try {
        await pageApi.maker.refreshBuiltinProviderModels(p.id);
        toast.success(t('settings.providers.models.refreshDone'));
        refetch();
      } catch (err) {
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

  const handleRediscoverModels = useCallback(
    async (p: ProviderView) => {
      setRediscovering(true);
      try {
        await pageApi.maker.rediscoverModels(p.id);
      } catch {
        toast.error(t('settings.providers.models.refreshFailed'));
        refetch();
      } finally {
        setRediscovering(false);
      }
    },
    [refetch, t],
  );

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

  const renderDetailHeader = (p: ProviderView, children: ReactNode): ReactNode => {
    if (isOrganizationManagedProvider(p)) return <ManagedProviderHeader key={p.id} provider={p} children={children} />;
    if (p.id === 'xd')
      return <XdGatewayHeader children={children} provider={p} onChanged={refetch} />;
    if (p.id === 'anthropic')
      return <NativeSubscriptionHeader key={p.id} children={children} provider={p} providerId="anthropic" onChanged={refetch} />;
    if (p.id === 'openai')
      return <NativeSubscriptionHeader key={p.id} children={children} provider={p} providerId="openai" onChanged={refetch} onPoolConnectionChange={onOpenaiPoolConnectionChange} />;
    if (p.id === 'xai') return <XaiHeader children={children} provider={p} onChanged={refetch} />;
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

  const localSharePending = (providerId: string) =>
    ownedShares.get(null)?.has(providerId) === true || (pendingShareCounts.get(providerId) ?? 0) > 0;
  const providerShareEntryAvailable = (provider: ProviderView) => {
    if (!can('remoteAccess')) return false;
    const supported = supportsRemoteProviderInvocation(provider.id);
    if (!provider.suspended && provider.connected && provider.agents.length > 0
      && provider.remoteInvocationEnabled !== undefined && (supported || target.kind === 'remote')) return true;
    if (provider.subscriptionPoolAlias && ownedShares.get(null)?.has(provider.id)) return true;
    return !supported && (provider.remoteInvocationEnabled === true || localSharePending(provider.id)
      || Boolean(providerGroups.groups[provider.id]));
  };
  const remoteEngineShareManageable = (entry: OwnRemotePluginEngine) =>
    entry.engine.remoteUse?.shareSupported === true
    || ownedShares.get(entry.deviceId)?.has(entry.engine.providerId) === true;
  const selectionShareTarget = (): ShareManageTarget => {
    const local = (providerId: string, available: boolean): ShareManageTarget =>
      available || localSharePending(providerId) ? { kind: 'local', providerId } : { kind: 'selection' };
    if (selectedInvitation || selectedShare || retryCatalogShareId !== null) return { kind: 'selection' };
    if (selectedRemote) return { kind: 'remote', entry: selectedRemote };
    if (selectedEngine) return local(selectedEngine.providerId, !selectedEngine.suspended && can('remoteAccess')
      && selectedEngine.remoteUse?.supported === true && selectedEngine.remoteUse.shareSupported === true);
    if (selectedRemoteEngine) return remoteEngineShareManageable(selectedRemoteEngine)
      ? { kind: 'remote-engine', entry: selectedRemoteEngine } : { kind: 'selection' };
    if (cindySigninActive || !effectiveSelected) return { kind: 'selection' };
    return local(effectiveSelected.id, providerShareEntryAvailable(effectiveSelected));
  };
  if (shareTarget?.kind === 'selection') {
    const resolved = selectionShareTarget();
    if (resolved.kind !== 'selection') setShareTarget(resolved);
  }
  const selectFromRail = (select: () => void) => {
    setFocusedModel(null);
    select();
    if (sharing) setShareTarget({ kind: 'selection' });
  };

  const shareManageRemote = shareTarget?.kind === 'remote' ? shareTarget.entry : null;
  const shareManageRemoteEngine = shareTarget?.kind === 'remote-engine' ? shareTarget.entry : null;
  const shareManageProviderId = shareTarget?.kind === 'local' ? shareTarget.providerId
    : shareManageRemote?.provider.id ?? shareManageRemoteEngine?.engine.providerId ?? null;
  const shareManageIsPluginEngine = Boolean(shareManageProviderId && pluginEngineKeyFromProviderId(shareManageProviderId));
  const shareManagePluginEngine = shareManageIsPluginEngine && shareManageProviderId
    ? shareManageRemoteEngine?.engine ?? pluginEngines.find((engine) => engine.providerId === shareManageProviderId) ?? null
    : null;
  const shareManageProvider = shareManageRemote?.provider ?? (shareManageProviderId ? byId.get(shareManageProviderId) ?? null : null);
  const pageDevice = target.kind === 'remote' ? target : null;
  const shareManageDeviceId = shareManageRemoteEngine?.deviceId ?? shareManageRemote?.deviceId ?? pageDevice?.deviceId;
  const shareManageDeviceName = shareManageRemoteEngine?.deviceName ?? shareManageRemote?.deviceName ?? pageDevice?.deviceName;
  const backFromSharing = () => setShareTarget(null);
  useSettingsSubpageBack(sharing ? backFromSharing : routingReturnShown ? backToRouting : null);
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
      gate={providerShareGate({
        remoteControlEnabled: shareManageDeviceId ? true : remoteControlEnabled,
        invocationEnabled: shareManageIsPluginEngine
          ? (shareManageRemoteEngine
              ? shareManageRemoteEngine.engine.remoteUse?.enabled !== false
              : (!shareManagePluginEngine || shareManagePluginEngine.remoteUse?.enabled === true))
          : (!shareManageProvider || shareManageProvider.remoteInvocationEnabled === true),
      })}
      limitsDrafts={shareLimitsDrafts}
      onBack={backFromSharing}
    />
    </Suspense>
  ) : null;

  const railLocalId = shareTarget?.kind === 'local' ? shareTarget.providerId : effectiveSelected?.id ?? '';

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
  const sharedEngines = pluginEngines.filter(engine => ownedShares.get(null)?.has(engine.providerId));
  const ordinaryEngines = pluginEngines.filter(engine => !ownedShares.get(null)?.has(engine.providerId));
  const activeEngines = ordinaryEngines.filter(engine => pluginEngineRailGroup(engine) === 'active');
  const hiddenEngines = ordinaryEngines.filter(engine => pluginEngineRailGroup(engine) === 'hidden');
  const suspendedEngines = ordinaryEngines.filter(engine => pluginEngineRailGroup(engine) === 'suspended');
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
  const { taskShareProviderCatalogues, taskEngineShareCatalogues } = pageHooks.useSharedTaskCatalogues(receivedShares);
  const displayShares = useMemo(
    () => target.kind === 'remote' || !taskShareProviderCatalogues.size
      ? receivedShares : receivedSharesForDisplay(receivedShares, taskShareProviderCatalogues),
    [target.kind, receivedShares, taskShareProviderCatalogues, currentOwner],
  );
  const taskShareNames = useProviderShareDisplayNames(receivedShares, t,
    can('shareReceived') && receivedShares.length > 0 && !hideProviderSelection);
  const taskDeviceNames = useMemo(() => new Map(controllableDevices.map(device => [device.deviceId, device.name] as const)), [controllableDevices]);

  const unavailableReceived = selectedInvitation ?? selectedShare;
  const unavailableShareName = selectedInvitation?.providerLabel
    ?? (selectedShare ? taskShareNames.get(selectedShare.shareId) ?? selectedShare.providerLabel : null)
    ?? selectedEngine?.name ?? selectedRemoteEngine?.engine.name
    ?? (cindySigninActive || !effectiveSelected ? t('settings.providers.xd.title') : providerDisplayName(effectiveSelected, t));
  const unavailableShareEngine = selectedEngine ?? selectedRemoteEngine?.engine ?? null;
  const sharePane = shareTarget?.kind === 'selection' ? (
    <ProviderShareUnavailablePane
      received={unavailableReceived !== null}
      name={unavailableShareName}
      deviceName={selectedRemoteEngine?.deviceName}
      icon={unavailableShareEngine
        ? <PluginEngineIcon size={18} iconDataUrl={unavailableShareEngine.iconDataUrl} />
        : unavailableReceived ? (
          pluginEngineKeyFromProviderId(unavailableReceived.providerId)
            ? <PluginEngineIcon size={18} iconDataUrl={pluginEngineProviderIconDataUrl({ providerId: unavailableReceived.providerId, name: unavailableReceived.providerLabel })} />
            : hasProviderLogo(unavailableReceived.providerId)
              ? <ProviderLogoMark providerId={unavailableReceived.providerId} size={18} />
              : <span className="text-15 font-medium leading-none">{providerMonogram(unavailableReceived.providerLabel)}</span>
        )
          : cindySigninActive || !effectiveSelected ? <CindyMark size={18} /> : providerIcon(effectiveSelected, 18)}
      onBack={backFromSharing}
    />
  ) : shareManagePage;

  const railSelectedShareId = hideProviderSelection ? null : selectedShare?.shareId ?? null;
  const taskAccountProviderIds = useMemo(() => [
    ...currentProviders.filter(provider => !provider.removed && !provider.subscriptionPoolAlias &&
      (provider.subscriptionPool || provider.subscriptionAccountPool || (provider.subscriptionAccountKeys?.length ?? 0) >= 2))
      .map(provider => provider.id),
    ...pluginEngines.filter(engine => !engine.suspended && engine.accounts?.methods.length).map(engine => engine.providerId),
  ], [currentProviders, pluginEngines]);
  const taskAccountSource = useMemo(() => ({ api: pageApi.subscriptionAccounts }), [pageApi, dataOwnerId, ownerGeneration]);
  const readTaskAccounts = !hideProviderSelection && can('subscriptionAccounts');
  const taskAccountPools = useProviderAccountPools(taskAccountProviderIds, null, readTaskAccounts, taskAccountSource);
  const taskSourceLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const { deviceId, deviceName, provider } of offeredRemoteProviders) {
      labels.set(modelGroupSourceKey({ providerId: provider.id, agentDeviceId: deviceId }), remoteProviderSourceDisplay(provider, deviceName).label);
    }
    for (const { deviceId, deviceName, engine } of offeredRemotePluginEngines) {
      labels.set(modelGroupSourceKey({ providerId: engine.providerId, agentDeviceId: deviceId }), deviceName ? `${engine.name} · ${deviceName}` : engine.name);
    }
    for (const share of receivedShares) {
      const deviceId = PROVIDER_SHARE_AGENT_DEVICE_PREFIX + share.shareId;
      const name = taskShareNames.get(share.shareId) ?? share.providerLabel;
      const shareName = providerSharePickerState(share) === 'offline' ? t('providerShare.picker.offline', { name }) : name;
      const engine = taskEngineShareCatalogues.get(deviceId)?.find(item => item.providerId === share.providerId);
      const label = pluginEngineKeyFromProviderId(share.providerId)
        ? `${engine?.name ?? (share.providerLabel || share.providerId)} · ${shareName}` : shareName;
      labels.set(modelGroupSourceKey({ providerId: share.providerId, agentDeviceId: deviceId }), label);
    }
    if (!readTaskAccounts) return labels;
    for (const [providerId, pool] of taskAccountPools) {
      const provider = currentProviders.find(item => item.id === providerId);
      const engine = pluginEngines.find(item => item.providerId === providerId);
      if (!provider && !engine) continue;
      const identities = pool.accounts.map(account => account.identity);
      const accounts = [...pool.accounts.filter(account => !account.paused), ...pool.accounts.filter(account => account.paused)];
      accounts.forEach((account, index) => {
        const name = subscriptionAccountDisplayName(account, t('providerGroup.member.accountFallback', { index: index + 1 }));
        const label = provider ? formatProviderAccountLabel(provider, name, identities)
          : formatPluginEngineAccountLabel(engine!, name, identities);
        labels.set(modelGroupSourceKey({ providerId, accountId: account.id }), label);
      });
    }
    return labels;
  }, [readTaskAccounts, taskAccountPools, currentProviders, pluginEngines, offeredRemoteProviders, offeredRemotePluginEngines,
    receivedShares, taskShareNames, taskEngineShareCatalogues, t]);
  const taskRouteIndex = useMemo<ProviderTaskRouteIndex>(() => {
    const visible = new Set<string>();
    for (const provider of [...ordinaryLocalProviders, ...sharedLocalProviders]) visible.add(providerTaskKey(null, provider.id));
    for (const entry of [...ordinaryRemoteProviders, ...sharedRemoteProviders]) visible.add(providerTaskKey(entry.deviceId, entry.provider.id));
    const engines = [
      ...pluginEngines.map(engine => ({ deviceId: null, engine })),
      ...remotePluginEngines.map(entry => ({ deviceId: entry.deviceId, engine: entry.engine })),
    ];
    for (const entry of engines) visible.add(providerTaskKey(entry.deviceId, entry.engine.providerId));
    const engineIdentities = [
      ...allPluginEngines.map(engine => ({ deviceId: null, engine })),
      ...offeredRemotePluginEngines.map(entry => ({ deviceId: entry.deviceId, engine: entry.engine })),
      ...Array.from(taskEngineShareCatalogues).flatMap(([deviceId, catalog]) => (catalog ?? []).map(engine => ({ deviceId, engine }))),
    ];
    const remote = new Map<string, { providers: readonly ProviderView[] }>(remoteTaskCatalogs);
    for (const share of receivedShares) {
      const deviceId = PROVIDER_SHARE_AGENT_DEVICE_PREFIX + share.shareId;
      if (!groupedShareIds.has(share.shareId) || share.shareId === railSelectedShareId) visible.add(providerTaskKey(deviceId, share.providerId));
      const cached = taskShareProviderCatalogues.get(deviceId);
      if (cached) remote.set(deviceId, cached);
    }
    return { selfDeviceId: null, local: currentProviders, remote, shares: receivedShares, deviceNames: taskDeviceNames,
      engines, engineIdentities, visible, foldedInto: listedFolds.foldedInto, groupMembers: taskGroups.memberOf, sourceLabels: taskSourceLabels };
  }, [ordinaryLocalProviders, sharedLocalProviders, ordinaryRemoteProviders, sharedRemoteProviders, pluginEngines,
    remotePluginEngines, allPluginEngines, offeredRemotePluginEngines, receivedShares, groupedShareIds, railSelectedShareId,
    currentProviders, remoteTaskCatalogs, listedFolds, taskGroups, taskShareProviderCatalogues, taskEngineShareCatalogues, taskSourceLabels, taskDeviceNames]);
  const selectedTaskKey = selectedShare ? providerTaskKey(PROVIDER_SHARE_AGENT_DEVICE_PREFIX + selectedShare.shareId, selectedShare.providerId)
    : selectedRemote ? providerTaskKey(selectedRemote.deviceId, selectedRemote.provider.id)
    : selectedEngine ? providerTaskKey(null, selectedEngine.providerId)
    : selectedRemoteEngine ? providerTaskKey(selectedRemoteEngine.deviceId, selectedRemoteEngine.engine.providerId)
    : effectiveSelected ? providerTaskKey(null, localDuplicates.get(effectiveSelected.id) ?? effectiveSelected.id) : '';
  const selectedTaskUsage = pageHooks.useProviderTasksInUse(hideProviderSelection ? '' : selectedTaskKey, currentProviders, taskRouteIndex);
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
          selected={!hideProviderSelection && !otherDeviceSelected && !cindySigninActive && (railLocalId === provider.id || localDuplicates.get(railLocalId) === provider.id)}
          reconnectRequired={
            (provider.id === 'openai' && openaiReconnectRequired) ||
            provider.openAiAccount?.reconnectRequired === true
          }
          onSelect={() => selectFromRail(() => selectProvider(provider.id))}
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
      onSelect={key => selectFromRail(() => selectRemote(key))}
    />
  );

  const renderEngineRows = (engines: readonly PluginEngineView[]) => (
    <PluginEngineProviderRows
      engines={engines}
      selectedKey={hideProviderSelection ? null : selectedEngine?.key ?? null}
      onSelect={key => selectFromRail(() => selectEngine(key))}
    />
  );

  const renderRemoteEngineRows = (entries: readonly OwnRemotePluginEngine[]) => (
    <OwnRemotePluginEngineRows
      entries={entries}
      selectedKey={hideProviderSelection ? null : selectedRemoteEngine?.key ?? null}
      onSelect={key => selectFromRail(() => selectEngine(key))}
    />
  );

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
    <div className="flex h-full min-h-0 flex-col gap-6 [container-type:inline-size]" onPointerDownCapture={awaitingOpenRouting ? userActedOnOpen : undefined}
      onKeyDownCapture={awaitingOpenRouting ? userActedOnOpen : undefined}>
      <div className="shrink-0">
        <SettingsPageHeader
          title={t('settings.providers.title')}
          description={privateRouting ? t('modelGroups.hiddenAccountsHint') : t('settings.providers.subtitle')}
          action={effectiveRouting ? (
            <div className="flex flex-wrap items-center justify-end gap-3">
              <label className="flex min-h-8 cursor-pointer items-center gap-2 text-13 text-[var(--text-primary)]">
                {t('modelGroups.hideAccounts')}
                <Switch data-testid="routing-privacy" data-settings-search-action="Hide account information in smart routing"
                  checked={hideAccounts} onCheckedChange={setHideAccounts} />
              </label>
              {!privateRouting && can('shareJoin') && <ProviderSharePasteButton />}
            </div>
          ) : can('shareJoin') ? <ProviderSharePasteButton /> : undefined}
        />
      </div>

      {catalogError && <LocalModelCatalogNotice failure={catalogError} onRetry={refetch} />}
      {!loading && (
        <div
          className="flex min-h-0 flex-1 overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] [@container(max-width:520px)]:flex-col"
        >
          {!privateRouting && <>
          <button
            type="button"
            data-settings-search-action="Expand or collapse the provider list in narrow settings panels"
            aria-controls={railId}
            aria-expanded={railOpen}
            onClick={() => setRailOpen(open => !open)}
            className="hidden shrink-0 items-center gap-2 border-b border-[var(--settings-theme-card-border)] px-3 py-2 text-13 font-medium hover:bg-[var(--settings-menu-bg-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)] [@container(max-width:520px)]:flex"
          >
            <ChevronRight size={14} aria-hidden className={cn(railOpen && 'rotate-90')} />
            {t('settings.tabs.providers')}
          </button>
          <div
            id={railId}
            className={cn(
              'flex w-[224px] shrink-0 flex-col border-r [@container(max-width:520px)]:max-h-[60%] [@container(max-width:520px)]:w-full [@container(max-width:520px)]:overflow-y-auto [@container(max-width:520px)]:border-b [@container(max-width:520px)]:border-r-0',
              !railOpen && '[@container(max-width:520px)]:hidden',
            )}
            style={{ borderColor: 'var(--settings-theme-card-border)' }}
          >
            {smartRouting && <div
              data-testid="provider-routing-bar"
              className={cn('box-content flex shrink-0 items-center border-b px-2', PROVIDER_PANE_HEADER_HEIGHT)}
              style={{ borderColor: 'var(--settings-theme-card-border)' }}
            >
              <button
                data-provider-routing-entry
                data-settings-search-action="Open smart routing inside the model providers page"
                type="button"
                aria-current={effectiveRouting ? 'true' : undefined}
                onClick={() => {
                  setRailOpen(false);
                  setShareTarget(null);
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
              className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2 [@container(max-width:520px)]:flex-none"
              onClickCapture={(event) => {
                if ((effectiveRouting || openOnRouting) && !(event.target as HTMLElement).closest(
                  '[aria-expanded],[aria-haspopup]',
                )) {
                  setOpenOnRouting(false);
                  onRoutingChange?.(false);
                }
              }}
            >
              {showCindySignin && (
                <CindySigninRow
                  selected={!hideProviderSelection && cindySigninActive && !otherDeviceSelected}
                  onSelect={() => selectFromRail(() => selectProvider(CINDY_SIGNIN_ID))}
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
              {renderEngineRows(activeEngines)}
              {renderRemoteProviderRows(activeRemoteProviders)}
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
              {can('shareReceived') && <ProviderShareReceivedRailGroup
                displayShares={displayShares}
                selectedShareId={railSelectedShareId}
                hiddenShareIds={groupedShareIds}
                invitations={receivedInvitations}
                selectedInvitationId={hideProviderSelection ? null : selectedInvitation?.memberId ?? null}
                onSelect={(shareId) => selectFromRail(() => selectShare(shareId))}
                onSelectInvitation={(memberId) => selectFromRail(() => selectInvitation(memberId))}
              />}
              {renderRailStateGroup('hidden', hiddenLocalProviders, hiddenRemoteProviders, hiddenEngines, hiddenRemoteEngines)}
              {renderRailStateGroup('suspended', suspendedLocalProviders, suspendedRemoteProviders, suspendedEngines, suspendedRemoteEngines)}
              {activeProviderUse ? (
                <ProviderUseElsewhereGroup
                  view={activeProviderUse}
                  selectedKey={hideProviderSelection ? null : selectedUseEntry?.key ?? null}
                  onOpen={(entry) => {
                    selectionEpochRef.current += 1;
                    setShareTarget(null);
                    setFocusedModel(null);
                    setRailOpen(false);
                    setSelectedShareId(null);
                    setSelectedInvitationId(null);
                    setRetainingInvitation(null);
                    setPendingAcceptedShare(null);
                    setSelectedRemoteKey(null);
                    setSelectedEngineKey(null);
                    setSelectedUseKey(entry.key);
                  }}
                />
              ) : null}
            </div>
            {(can('setup') || can('fileImport') || can('localAppImport')) && (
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
            </div>)}
          </div>

          </>}
          <OpenSmartRoutingContext.Provider value={onRoutingChange && smartRouting ? openSmartRouting : null}>
          {routingVisited && (
            <Activity mode={effectiveRouting ? 'visible' : 'hidden'}>
              <div ref={routingPaneRef} id="settings-panel-model-groups" data-testid="provider-routing-pane" className="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 py-5">
                {routingFallback ?? (
                  <Suspense fallback={<div role="status" className="py-1 text-13 leading-[1.5] text-[var(--text-secondary)]">{t('ccAgent.common.loading')}</div>}>
                    <ModelGroupsSection hideAccounts={hideAccounts} scrollRef={routingPaneRef} focusProvider={routingFocus} focusRoute={routingRouteFocus}
                      focusBuddyDevice={routingBuddyFocus} providerOpener={providerOpener} taskRouteIndex={taskRouteIndex} />
                  </Suspense>
                )}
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
          {sharePane && <div className="flex min-h-0 min-w-0 flex-1 flex-col">{sharePane}</div>}
          <Activity mode={hideProviderSelection || sharing ? 'hidden' : 'visible'}>
          <div
            key={
              selectedInvitation
                ? `invitation:${selectedInvitation.memberId}`
                : selectedUseEntry
                ? `use:${selectedUseEntry.key}`
                : selectedShare || retryCatalogShareId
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
            {selectedInvitation ? (
              <ProviderShareInvitationDetail
                invitation={selectedInvitation}
                onActionStart={handleInvitationActionStart}
                onActionEnd={handleInvitationActionEnd}
                onAccepted={handleInvitationAccepted}
                onDeclined={handleInvitationDeclined}
              />
            ) : selectedUseEntry && activeProviderUse ? (
              <ProviderUseElsewhereDetail entry={selectedUseEntry} view={activeProviderUse} />
            ) : selectedShare ? (
              <ProviderShareReceivedDetail share={selectedShare} displayShares={displayShares} taskUsage={selectedTaskUsage} />
            ) : retryCatalogShareId ? (
              <ProviderShareReceivedCatalogRetry shareId={retryCatalogShareId} />
            ) : selectedRemote ? (
              <OwnRemoteProviderDetail
                entry={selectedRemote}
                taskUsage={selectedTaskUsage}
                pendingShareRequests={pendingShareRequests.filter((item) =>
                  item.hostDeviceId === selectedRemote.deviceId && item.share.providerId === selectedRemote.provider.id).length}
                onManage={() => {
                  setShareTarget({ kind: 'remote', entry: selectedRemote });
                }}
              />
            ) : selectedEngine ? (
              <PluginEngineProviderDetail
                engine={selectedEngine}
                taskUsage={selectedTaskUsage}
                remoteControlEnabled={remoteControlEnabled}
                pendingShareRequests={pendingShareCounts.get(selectedEngine.providerId) ?? 0}
                onManageShare={() => {
                  setShareTarget({ kind: 'local', providerId: selectedEngine.providerId });
                }}
              />
            ) : selectedRemoteEngine ? (
              <OwnRemotePluginEngineDetail
                entry={selectedRemoteEngine}
                taskUsage={selectedTaskUsage}
                pendingShareRequests={pendingShareRequests.filter((item) =>
                  item.hostDeviceId === selectedRemoteEngine.deviceId && item.share.providerId === selectedRemoteEngine.engine.providerId).length}
                onManage={
                  remoteEngineShareManageable(selectedRemoteEngine)
                    ? () => setShareTarget({ kind: 'remote-engine', entry: selectedRemoteEngine })
                    : undefined
                }
              />
            ) : cindySigninActive ? (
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
              <ProviderTaskUsageContext.Provider value={selectedTaskUsage}>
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
                  {effectiveSelected.suspended && effectiveSelected.geminiImageSettingsConnectionId === undefined && (
                    <div
                      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-13"
                      style={{ borderColor: 'var(--settings-theme-card-border)' }}
                    >
                      <span style={{ color: 'var(--text-tertiary)' }}>
                        {t('settings.providers.detail.suspendedBanner')}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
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
                  {!effectiveSelected.suspended &&
                    !selectedBorrowedModels &&
                    effectiveSelected.modelDiscoveryFailure &&
                    providerHasModels(effectiveSelected) && (
                      <div
                        className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-13"
                        style={{ borderColor: 'var(--settings-theme-card-border)' }}
                      >
                        <span style={{ color: 'var(--text-tertiary)' }}>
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
                  {target.kind === 'local' &&
                    !effectiveSelected.suspended &&
                    isGoogleGeminiApiProvider(effectiveSelected) && (
                      <GoogleGeminiDetailPlanRow
                        antigravityInstalled={pluginEngines.some(
                          (engine) => isAntigravityPluginId(engine.ghostId) || isAntigravityPluginName(engine.name),
                        )}
                        onOpenExternal={(url) => pageApi.openExternal(url)}
                        onOpenAntigravity={
                          (() => {
                            const existingEngine = pluginEngines.find(
                              (engine) => isAntigravityPluginId(engine.ghostId) || isAntigravityPluginName(engine.name),
                            );
                            if (existingEngine) {
                              return () => selectEngine(existingEngine.key);
                            }
                            if (can('setup')) {
                              return () => setWizard({ entry: { kind: 'google-gemini-subscription' } });
                            }
                            return undefined;
                          })()
                        }
                      />
                    )}
                  {remoteControlEnabled !== null && providerShareEntryAvailable(effectiveSelected) && (
                      <RemoteProviderAccessRow
                        key={effectiveSelected.id}
                        provider={effectiveSelected}
                        remoteControlEnabled={remoteControlEnabled}
                        pendingShareRequests={pendingShareCounts.get(effectiveSelected.id) ?? 0}
                        onManageShare={() => {
                          setFocusedModel(null);
                          setShareTarget({ kind: 'local', providerId: effectiveSelected.id });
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
              </ProviderTaskUsageContext.Provider>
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
            setWizard(current => current === wizard ? null : current);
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
