import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { usePluginEngines } from '@/hooks/usePluginEngines';
import { matchingHostRoutedPluginHarnesses } from '@/lib/pluginEngineSelection';
import {
  boundByokEngineMessage,
  boundByokUnavailableKey,
  BoundByokPluginSettingsButton,
  findUnavailableBoundByokEngine,
} from '@/components/BoundByokEngineDetails';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { canSetReasoning, isReasoningOverride, reasoningCapability, supportsReasoningOverride } from '../../../shared/modelReasoningOverride';
import { modelImageInputDefault } from '../../../shared/modelImageInputOverride';
import { displayPricingComponent, isDisplayPricingTableRedundant } from '@/lib/displayPricingFormat';
import { DisplayPricingDetails, DisplayPricingQuote } from '@/components/DisplayPricingDetails';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { localizedModelDescription } from '@/lib/modelDescriptions';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { localizedModelName, localizedBrandName } from '@/lib/modelDisplayNames';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, Check, ChevronDown, CircleHelp, Minus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { providerViewToCustomProviderConfig, updateCustomProvider } from '@/lib/customProviders';
import { Select, type SelectOption } from '@/components/ui/select';
import { MODEL_HARNESS_COLOR } from '@/lib/modelHarnessPresentation';
import { ModelCompatibilityNotice } from '@/components/new-chat/ModelCompatibilityNotice';
import { MODEL_PROTOCOL_LABEL, MODEL_PROTOCOL_OPTIONS } from '@/lib/modelProtocolLabel';
import { toast } from '@/lib/toast';
import { Tip } from '@/components/ui/tooltip';
import { Switch } from '@/components/ui/switch';
import { ClaudeMark } from '@/components/icons/ClaudeMark';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from '@/components/ui/dropdown-menu';
import { CodexMark } from '@/components/icons/CodexMark';
import { PiMark } from '@/components/icons/PiMark';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import { useModelCatalogThinking } from '@/hooks/useModelCatalogThinking';
import { useModelImageInputOverride } from '@/hooks/useModelImageInputOverride';
import { parseContextTokenInput } from '../../../shared/modelContextLimit';
import { buildContextWindowBudgetOptions } from '../../../shared/sessionContextWindowBudget';
import { ModelCompactionSettings } from './ModelCompactionSettings';
import { providersSettings } from './ProvidersSection.settings-search';
import {
  modelAdvancedLayoutClasses, ModelAdvancedColumns, ModelAdvancedContent, ModelAdvancedFooter,
  ModelAdvancedRow as Row, ModelAdvancedSection as Section,
} from './ModelAdvancedLayout';
import { modelPriceDetailRows, type ModelPricePresentation } from '@/lib/modelPriceFormat';
import {
  isModelEnabled as localIsModelEnabled,
  setModelVisibility as localSetModelVisibility,
  setModelVisibilities as localSetModelVisibilities,
  isModelVisibilityCustomized as localIsModelVisibilityCustomized,
  resetModelVisibilities as localResetModelVisibilities,
  useModelVisibilityVersion,
} from '@/state/modelVisibilityPrefs';
import {
  clearProviderModelEffort as localClearProviderModelEffort,
  editProviderModelMemoryBatch as localEditProviderModelMemoryBatch,
  getProviderModelEffort as localGetProviderModelEffort,
  setProviderModelEffort as localSetProviderModelEffort,
  useProviderModelMemoryVersion,
} from '@/state/providerModelMemory';
import { applyCustomModelEdit, type CustomModelEdit } from '../../../shared/customModelEdit';
import { useModelSettingsSource } from './modelSettingsSource';
import { EFFORT_TIER_COLORS } from '@/themes/effortTierColors';

import {
  clampEffortToSupported,
  EFFORT_VALUES,
  isAgentSelectableModel,
  isOrganizationManagedProvider,
  modelProtocolComparison,
  openAiSpecializedModelDefaults,
  pickRecommendedAgent,
  resolveModelImageInputSupport,
} from '@cindy/model-providers';
import type {
  AgentKind,
  CatalogModel,
  Effort,
  PiModelApi,
  ProviderView,
} from '@cindy/model-providers';

import { isLocalRuntimeBetaProviderId, isManagedSidecarProviderId, MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime';
import { MANAGED_LLAMACPP_PROVIDER_ID, supportsLlamaCppMillionContext, llamaCppMaxContextSize } from '../../../shared/llamaCpp';
import { modelBrand, modelEffortSelection, primaryModelAgent, rememberedModelEffort } from './modelManagementPresentation';
import { ModelPriceOverrideDialog } from './ModelPriceOverrideDialog';
import { subscriptionPlanModelDetails } from './subscriptionPlanModelDetails';
import type { UnionModelRow } from './UnifiedModelList';
import { ResetGroupButton } from '@/components/ui/reset-buttons';

const AGENT_LABEL: Record<AgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

const AGENT_MARK: Record<AgentKind, (size: number) => ReactNode> = {
  'claude-code': (size) => <ClaudeMark size={size} />,
  codex: (size) => <CodexMark size={size} />,
  pi: (size) => <PiMark size={size} />,
};

const EFFORT_ORDER = EFFORT_VALUES;

function formatExactTokens(tokens: number, locale: string): string {
  return tokens.toLocaleString(locale);
}

function approxTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(2))}M`;
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

function formatPresetTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  const trim = (text: string): string =>
    text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
  if (tokens >= 1_000_000) return `${trim((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1_000) {
    if (tokens / 1_000 >= 999.95) return `${trim((tokens / 1_000_000).toFixed(2))}M`;
    return `${trim((tokens / 1_000).toFixed(1))}K`;
  }
  return String(Math.round(tokens));
}

function withCurrentOption(value: string | null | undefined, options: SelectOption[], currentLabel: string) {
  if (value && options.some((option) => option.value === value)) return { value, options };
  const current = value || '__current';
  return { value: current, options: [{ value: current, label: currentLabel, disabled: true }, ...options] };
}

function CapabilityValue({ state, label }: { state: boolean | undefined; label: string }) {
  const Icon = state === true ? Check : state === false ? Minus : CircleHelp;
  return (
    <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
      <Icon size={13} aria-hidden />
      {label}
    </span>
  );
}

interface Props {
  selectedMemberId?: string;
  onSelectMember?: (row: UnionModelRow) => void;
  provider: ProviderView;
  row: UnionModelRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pricePresentationOf: (agent: AgentKind | null, model: CatalogModel) => ModelPricePresentation | null;
  onDisable: (row: UnionModelRow) => void;
  onDeleteLocal?: (row: UnionModelRow) => void;
  disabled: boolean;
  canEnable?: boolean;
  paymentRequired: boolean;
}

function BoundByokEngineSupport({ provider, modelId, locked }: { provider: ProviderView; modelId: string; locked: boolean }) {
  const { t } = useTranslation();
  const engines = usePluginEngines();
  const ready = !locked && provider.connected && !provider.suspended &&
    provider.byokPluginInstallState !== 'confirmation-required'
    ? matchingHostRoutedPluginHarnesses(engines, { providerId: provider.id, modelId, capabilities: {} }, null, provider)
      .find(engine => engine.boundByokModels !== undefined)
    : undefined;
  const unavailable = locked || ready ? undefined : findUnavailableBoundByokEngine(engines, provider, modelId);
  const engine = ready ?? unavailable;
  const name = engine?.name || provider.byokPluginEngine?.name || t('newChat.pluginEngines.genericName');
  const reason = locked ? t('newChat.modelSelector.upstreamApplication.pluginSettingsLocked')
    : ready ? null : (unavailable && boundByokEngineMessage(unavailable)) || t(boundByokUnavailableKey(provider));
  return (
    <div role="group" aria-label={name} className="border-b border-[var(--settings-theme-card-border)] py-2 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <PluginEngineIcon iconDataUrl={engine?.iconDataUrl} size={14} className="text-[var(--text-secondary)]" />
        <span className="min-w-0 break-words text-13 text-[var(--text-primary)]">{name}</span>
        <Badge>{t('newChat.pluginEngines.byokEnterpriseManaged')}</Badge>
      </div>
      {reason && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <p className="min-w-0 grow basis-44 text-12 leading-[1.33333] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{reason}</p>
          {unavailable && <BoundByokPluginSettingsButton instanceId={unavailable.ghostId} />}
        </div>
      )}
    </div>
  );
}

export function ModelAdvancedDrawer({
  provider,
  row: groupRow,
  selectedMemberId,
  onSelectMember,
  open,
  onOpenChange,
  pricePresentationOf,
  onDisable,
  onDeleteLocal,
  disabled,
  canEnable: canEnableProp,
  paymentRequired,
}: Props) {
  const row = groupRow?.aliasRows?.find((member) => member.id === selectedMemberId)
    ?? groupRow?.aliasRows?.find((member) => member.id === groupRow.id) ?? groupRow;
  const memberRows = groupRow?.aliasRows ?? (row ? [row] : []);
  const memberTargets = memberRows.flatMap((member) => member.avail.flatMap((agent) => {
    const model = member.byAgent[agent];
    return model ? [{ agent, modelId: model.id, model }] : [];
  }));
  const { t, i18n } = useTranslation();
  const selectionAvailable = provider.connected && !provider.suspended;
  const canEnable = canEnableProp ?? selectionAvailable;
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en';
  const pricePendingRef = useRef(false);
  const [reasoningSaving, setReasoningSaving] = useState(false);
  const [protocolSaving, setProtocolSaving] = useState(false);
  const [imageCapabilitySaving, setImageCapabilitySaving] = useState(false);
  useModelVisibilityVersion();
  useProviderModelMemoryVersion();
  const source = useModelSettingsSource();
  const isModelEnabled: typeof localIsModelEnabled = (...args) =>
    source ? source.isModelEnabled(...args) : localIsModelEnabled(...args);
  const isModelVisibilityCustomized: typeof localIsModelVisibilityCustomized = (...args) =>
    source ? source.isModelVisibilityCustomized(...args) : localIsModelVisibilityCustomized(...args);
  const resetModelVisibilities: typeof localResetModelVisibilities = (...args) =>
    source ? source.resetModelVisibilities(...args) : localResetModelVisibilities(...args);
  const setModelVisibility: typeof localSetModelVisibility = (agent, providerId, modelId, enabled) =>
    source
      ? source.setModelVisibilities(providerId, [{ agent, modelId }], enabled)
      : localSetModelVisibility(agent, providerId, modelId, enabled);
  const getProviderModelEffort: typeof localGetProviderModelEffort = (...args) =>
    source ? source.getEffort(...args) : localGetProviderModelEffort(...args);
  const setProviderModelEffort: typeof localSetProviderModelEffort = (agent, providerId, modelId, effort) =>
    source
      ? source.setEffort(agent, providerId, modelId, effort as Effort)
      : localSetProviderModelEffort(agent, providerId, modelId, effort);
  const clearProviderModelEffort: typeof localClearProviderModelEffort = (agent, providerId, modelId) =>
    source
      ? source.setEffort(agent, providerId, modelId, null)
      : localClearProviderModelEffort(agent, providerId, modelId);
  const setModelVisibilities: typeof localSetModelVisibilities = (providerId, targets, enabled) =>
    source
      ? source.setModelVisibilities(providerId, targets, enabled)
      : localSetModelVisibilities(providerId, targets, enabled);
  const editProviderModelMemoryBatch: typeof localEditProviderModelMemoryBatch = (ops) => {
    if (!source) return localEditProviderModelMemoryBatch(ops);
    if (ops.some((op) => op.kind !== 'set-effort' && op.kind !== 'clear-effort')) return false;
    type SourceEffort = Parameters<typeof source.setEffort>[3];
    for (const op of ops)
      source.setEffort(op.agent, op.providerId, op.model, op.kind === 'set-effort' ? (op.effort as SourceEffort) : null);
    return true;
  };

  const chatAgents = useMemo(() => (row?.avail ?? []).filter((agent) => {
    const model = row?.byAgent[agent];
    return model && isAgentSelectableModel(model, { userProvider: provider.source === 'user' });
  }), [row, provider.source]);
  const priceRow = useMemo<UnionModelRow | null>(() => row && chatAgents.length ? {
    ...row, avail: chatAgents,
    byAgent: Object.fromEntries(chatAgents.map(agent => [agent, row.byAgent[agent]])),
  } : null, [row, chatAgents]);
  const primaryAgent = primaryModelAgent(provider.id, chatAgents.length ? chatAgents : row?.avail ?? []);
  const primaryModel = row && primaryAgent ? (row.byAgent[primaryAgent] ?? null) : null;
  const planDetails = primaryAgent && primaryModel
    ? subscriptionPlanModelDetails(provider, primaryAgent, primaryModel)
    : undefined;
  const [localModelRepo, setLocalModelRepo] = useState<{ id: string; repo: string } | null>(null);
  const [localConfigurationBlocked, setLocalConfigurationBlocked] = useState(false);
  useEffect(() => {
    let active = true;
    setLocalModelRepo(null);
    setLocalConfigurationBlocked(false);
    if (open && !source && provider.id === MANAGED_LLAMACPP_PROVIDER_ID && primaryModel) {
      const modelId = primaryModel.id;
      void window.electronAPI.maker.llamaCppStatus().then((snapshot) => {
        if (active) setLocalConfigurationBlocked(snapshot.canConfigure === false);
        if (active) setLocalModelRepo(snapshot.models.find((model) => model.id === modelId) ?? null);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [open, provider.id, primaryModel?.id]);
  const supportsMillionContext = provider.id === MANAGED_LLAMACPP_PROVIDER_ID &&
    !!primaryModel && localModelRepo?.id === primaryModel.id && supportsLlamaCppMillionContext(localModelRepo);
  const maximumContext = provider.id === MANAGED_LLAMACPP_PROVIDER_ID
    ? llamaCppMaxContextSize(localModelRepo?.id === primaryModel?.id && localModelRepo ? localModelRepo : { repo: '' })
    : 100_000_000;

  const contextAgent = primaryAgent && chatAgents.includes(primaryAgent) ? primaryAgent : null;
  const contextModel = contextAgent ? row?.byAgent[contextAgent] : null;

  const contextTarget = useMemo(
    () =>
      contextAgent && contextModel
        ? {
            providerId: provider.id,
            agent: contextAgent,
            modelId: contextModel.id,
            relatedTargets: chatAgents
              .filter((a) => a !== contextAgent)
              .flatMap((agent) => {
                const model = row?.byAgent[agent];
                return model ? [{ providerId: provider.id, agent, modelId: model.id }] : [];
              }),
          }
        : null,
    [contextAgent, contextModel, provider.id, row, chatAgents],
  );
  const ctx = useModelContextLimit(open ? contextTarget : null);
  const imageInputOverride = useModelImageInputOverride(open ? contextTarget : null);
  const canEditProtocol = provider.source === 'user' && !provider.auth?.native && !isManagedSidecarProviderId(provider.id);
  const imageAgents = canEditProtocol
    ? provider.agents.filter(agent => provider.routing?.[agent]?.imageApi === 'openai-images')
    : [];
  const imageAgent = imageAgents.length === 1 ? imageAgents[0] : undefined;
  const imageModel = imageAgent ? row?.byAgent[imageAgent] : undefined;
  const imageCapability = imageModel?.userModelConfig?.mode === 'image_generation'
    ? imageModel.userModelConfig.modalities?.input.includes('image') ? 'edit' : 'generate'
    : 'default';
  const videoAgents = canEditProtocol
    ? provider.agents.filter(agent => provider.routing?.[agent]?.videoApi !== undefined) : [];
  const videoAgent = videoAgents.length === 1 ? videoAgents[0] : undefined;
  const videoModel = videoAgent ? row?.byAgent[videoAgent] : undefined;
  const videoCapability = videoModel?.userModelConfig?.mode === 'video_generation'
    ? videoModel.userModelConfig.modalities?.input.includes('image') ? 'edit' : 'generate' : 'default';
  const saveModelEdit = async (agent: AgentKind, modelId: string, edit: CustomModelEdit, setSaving: (saving: boolean) => void) => {
    let save: () => Promise<boolean>;
    if (source) save = () => source.editModel(provider, agent, modelId, edit);
    else {
      const config = providerViewToCustomProviderConfig(provider);
      if (!applyCustomModelEdit(config, agent, modelId, edit)) return;
      save = async () => (await updateCustomProvider(config, {}, { source: 'manual-settings' })).ok;
    }
    setSaving(true);
    try {
      if (!await save()) toast.error(t('settings.providers.custom.toast.saveFailed'));
    } catch { toast.error(t('settings.providers.custom.toast.saveFailed')); }
    finally { setSaving(false); }
  };
  const setImageCapability = async (value: string, kind: 'image' | 'video' = 'image') => {
    const agent = kind === 'image' ? imageAgent : videoAgent;
    const sourceModel = kind === 'image' ? imageModel : videoModel;
    if (imageCapabilitySaving || !agent || !sourceModel || (value !== 'default' && value !== 'generate' && value !== 'edit')) return;
    await saveModelEdit(agent, sourceModel.id, { kind: 'capability', media: kind, value }, setImageCapabilitySaving);
  };
  const setModelApi = async (agent: AgentKind, api: string) => {
    if (protocolSaving || !canEditProtocol || !row?.byAgent[agent]) return;
    const choice = row.byAgent[agent]?.availableInterfaces?.find(item => item.profileId === api);
    await saveModelEdit(agent, row.byAgent[agent]!.id, { kind: 'interface', api, profile: !!choice }, setProtocolSaving);
  };

  const [ctxDraft, setCtxDraft] = useState('');
  const ctxDirtyRef = useRef(false);
  const catalogDefaultWindow =
    planDetails ? planDetails.contextWindow ?? 0 : contextModel?.contextWindow ?? 0;
  const defaultWindow =
    contextAgent === 'codex' && ctx.codexContext && !ctx.isCustomized
      ? ctx.codexContext.contextWindow
      : catalogDefaultWindow;
  const modelWindows = chatAgents
    .map((agent) => row?.byAgent[agent]?.contextWindow)
    .filter(
      (window): window is number =>
        typeof window === 'number' && Number.isFinite(window) && window > 0,
    );
  const minimumContextK = isLocalRuntimeBetaProviderId(provider.id)
    ? 1
    : Math.max(1, Math.floor(Math.min(100_000, ...modelWindows) / 1000));
  const routeWindow = supportsMillionContext ? 1_000_000
    : planDetails ? planDetails.contextWindowMax ?? 0
      : (contextModel ?? primaryModel)?.contextWindowMax
      ?? (primaryModel?.contextWindowVerified === true ? primaryModel.contextWindow : 0);
  const engineWindowReference = routeWindow > 0 ? routeWindow : defaultWindow;
  const effectiveLimit = ctx.limit ?? (defaultWindow > 0 ? defaultWindow : null);
  useEffect(() => {
    ctxDirtyRef.current = false;
    setCtxDraft('');
  }, [open, primaryAgent, primaryModel?.id, provider.id]);
  const thinkingTarget = useMemo(() => {
    if (!open || !primaryAgent || !primaryModel) return null;
    const relatedTargets = (row?.avail ?? [])
      .filter((agent) => agent !== primaryAgent)
      .flatMap((agent) => {
        const model = row?.byAgent[agent];
        return model ? [{ providerId: provider.id, agent, modelId: model.id }] : [];
      });
    return {
      providerId: provider.id,
      agent: primaryAgent,
      modelId: primaryModel.id,
      ...(relatedTargets.length > 0 ? { relatedTargets } : {}),
    };
  }, [open, primaryAgent, primaryModel, provider.id, row]);
  const thinking = useModelCatalogThinking(thinkingTarget);
  const THINKING_TIER_CHOICES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
  const setThinkingTiers = async (tiers: string[] | null) => {
    const already =
      tiers === null
        ? !thinking.isCustomized
        : thinking.isCustomized &&
          tiers.length === (thinking.value?.length ?? -1) &&
          tiers.every((tier) => thinking.value?.includes(tier));
    if (already && !thinking.diverged) return;
    const keptDefault =
      tiers !== null && thinking.defaultEffort && tiers.includes(thinking.defaultEffort)
        ? thinking.defaultEffort
        : null;
    const persisted = await thinking.setTiers(tiers, keptDefault);
    if (!persisted) {
      const reason = thinking.errorReason;
      toast.error(
        reason
          ? t('settings.providers.models.advanced.thinkingOverride.saveFailedWithReason', { reason })
          : t('settings.providers.models.advanced.thinkingOverride.saveFailed'),
      );
    }
  };
  useEffect(() => {
    if (ctx.loading || ctxDirtyRef.current) return;
    setCtxDraft(effectiveLimit === null ? '' : String(effectiveLimit));
  }, [ctx.loading, effectiveLimit, open]);
  const parsedTokens = parseContextTokenInput(ctxDraft);
  const ctxInvalid =
    ctxDirtyRef.current &&
    ctxDraft.trim() !== '' &&
    (parsedTokens === null ||
      parsedTokens < minimumContextK * 1000 ||
      parsedTokens > maximumContext);
  const commitCtxDraft = useCallback(() => {
    if (!ctxDirtyRef.current || ctxInvalid || ctx.loading || localConfigurationBlocked) return;
    ctxDirtyRef.current = false;
    void ctx.setLimit(ctxDraft.trim() === '' ? null : parsedTokens);
  }, [ctx, ctxDraft, ctxInvalid, parsedTokens, localConfigurationBlocked]);
  const resetCtx = useCallback(() => {
    if (localConfigurationBlocked) return;
    ctxDirtyRef.current = false;
    setCtxDraft(defaultWindow > 0 ? String(defaultWindow) : '');
    void ctx.reset();
  }, [ctx, defaultWindow, localConfigurationBlocked]);

  const boundModel = !source && open && row && provider.source === 'organization' && provider.byokPluginEngine
    ? provider.byokPluginModels?.find(model => model.id === row.id ||
      row.avail.some(agent => row.byAgent[agent]?.id === model.id))
    : undefined;
  const boundModelId = boundModel?.id;
  const boundModelLocked = boundModel?.upstreamAccess?.state === 'requires_application';

  const referencePricing = (model: CatalogModel, agent: AgentKind | null) => {
    const isPlanModel = Boolean(agent && subscriptionPlanModelDetails(provider, agent, model));
    const price = pricePresentationOf(agent, model);
    const isSubscription =
      isPlanModel ||
      provider.access?.kind === 'subscription' ||
      (price?.kind === 'priced' && price.current.source === 'subscription-reference');
    if (isPlanModel && price === null) {
      return (
        <Section title={t('settings.providers.models.advanced.pricing')}>
          <Row label={t('settings.providers.models.advanced.pricingLabel')} muted>
            {t('settings.providers.models.subscription')}
          </Row>
        </Section>
      );
    }
    const discount =
      (!model.displayPricing && price?.kind === 'priced' ? price.discount : undefined) ??
      model.costDiscount;
    return (
      <Section title={t('settings.providers.models.advanced.pricing')}>
        {isSubscription && price?.kind === 'priced' && (
          <p className="mb-2 text-12 text-[var(--text-secondary)]">
            {t('settings.providers.models.priceOverride.subscriptionEstimateHint')}
          </p>
        )}
        {model.displayPricing && model.currency ? (
          <>
            {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map((role) => {
              const quotes = model.displayPricing?.summary?.[role];
              if (!quotes?.length) return null;
              const components = quotes.map(quote => displayPricingComponent(quote.component));
              const component = components.every(value => value === components[0]) ? components[0] : undefined;
              return (
                <Row
                  key={role}
                  label={component
                    ? t(`newChat.modelSelector.displayPricing.roles.${component}.${role}`)
                    : t(`settings.providers.models.advanced.price.${role === 'cacheWrite' ? 'cacheCreate' : role}`)}
                >
                  <span className="flex flex-col items-end gap-1">
                    {quotes.map((quote, index) => (
                      <DisplayPricingQuote
                        key={index}
                        quote={quote}
                        currency={model.currency!}
                        costDiscount={discount}
                        componentLabel={!component && components[index]
                          ? t(`newChat.modelSelector.displayPricing.components.${components[index]}`)
                          : undefined}
                      />
                    ))}
                  </span>
                </Row>
              );
            })}
          </>
        ) : price === null ? (
          <Row label={t('settings.providers.models.advanced.pricingLabel')} muted>
            {t(
              provider.access?.kind === 'subscription'
                ? 'settings.providers.models.subscription'
                : 'settings.providers.models.advanced.noPricing',
            )}
          </Row>
        ) : price.kind === 'free' ? (
          <Row label={t('settings.providers.models.advanced.pricingLabel')}>
            {t('newChat.modelSelector.pricing.free')}
          </Row>
        ) : (
          modelPriceDetailRows(price.current, price.original).map((detail) => (
            <Row
              key={detail.kind}
              label={t(`settings.providers.models.advanced.price.${detail.kind}`)}
            >
              {detail.value}
              {detail.originalValue && (
                <span className="ml-1.5 text-11 text-[var(--text-tertiary)] line-through">
                  {detail.originalValue}
                </span>
              )}
              <span className="ml-1 text-11 text-[var(--text-tertiary)]">
                {t('settings.providers.models.advanced.perMtok')}
              </span>
            </Row>
          ))
        )}
        {discount !== undefined && discount > 0 && discount <= 1 && (
          <Row label={t('settings.providers.models.advanced.discount')}>
            <span
              className="inline-flex items-center rounded-full px-2 py-px text-10 font-medium"
              style={{
                color: EFFORT_TIER_COLORS.low,
                backgroundColor: `color-mix(in srgb, ${EFFORT_TIER_COLORS.low} 14%, transparent)`,
              }}
            >
              {`↓${Math.round(discount * 100)}%`}
            </span>
          </Row>
        )}
        {model.displayPricing && model.currency &&
          !isDisplayPricingTableRedundant(model.displayPricing) && (
            <div className={model.displayPricing.summary ? 'pt-3' : undefined}>
              <DisplayPricingDetails model={model} />
            </div>
          )}
      </Section>
    );
  };

  const enableDisableButton = (modelRow: UnionModelRow) => (
    <Button
      variant="secondary"
      size="md"
      compact
      type="button"
      disabled={disabled && !canEnable}
      data-settings-search-action="Enable or disable the displayed model group"
      onClick={() => { if (!pricePendingRef.current) onDisable(modelRow); }}
    >
      {disabled
        ? t('settings.providers.models.enableModel')
        : t('settings.providers.models.disableModel')}
    </Button>
  );

  if (row?.byokOnlyModel && boundModelId) {
    const model = row.byokOnlyModel;
    const brand = modelBrand(model);
    const imageInput = model.supportsImageInput ?? model.modalities?.input.includes('image');
    return (
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <ModelAdvancedContent title={localizedModelName(row.name, t)} providerName={providerDisplayName(provider, t)}>
            <ModelAdvancedColumns
              left={(
                <Section id={providersSettings.modelEngines.targetId} title={t(providersSettings.modelEngines.titleKey)}
                  hint={t(providersSettings.modelEngines.descriptionKey)}>
                  <BoundByokEngineSupport provider={provider} modelId={boundModelId} locked={boundModelLocked} />
                </Section>
              )}
              right={(
                <>
                  <Section title={t('settings.providers.models.advanced.capability')}
                    hint={t('settings.providers.models.advanced.capabilityHint')}>
                    <Row label={t('settings.providers.models.advanced.imageInput')}>
                      <CapabilityValue state={imageInput} label={t(
                        `settings.providers.models.advanced.vision.${imageInput === undefined ? 'unknown' : imageInput ? 'vision' : 'no-vision'}`,
                      )} />
                    </Row>
                    {model.modalities && (['input', 'output'] as const).map(direction => (
                      <Row key={direction} label={t(`settings.providers.models.advanced.${direction}Modalities`)}>
                        {model.modalities?.[direction].map(modality =>
                          ['text', 'image', 'audio', 'video', 'file'].includes(modality)
                            ? t(`settings.providers.models.advanced.modalities.${modality}`)
                            : modality,
                        ).join(' · ') || t('settings.providers.models.advanced.undeclared')}
                      </Row>
                    ))}
                  </Section>
                  {referencePricing(model, null)}
                  <Section title={t('settings.providers.models.advanced.identity')}>
                    <Row label={t('settings.providers.models.advanced.modelId')}>
                      <code className="select-text break-all text-12">{model.id}</code>
                    </Row>
                    {brand && (
                      <Row label={t('settings.providers.models.management.brand')} muted>
                        {localizedBrandName(brand, t)}
                      </Row>
                    )}
                  </Section>
                </>
              )}
            />
            {!paymentRequired && <ModelAdvancedFooter>{enableDisableButton(row)}</ModelAdvancedFooter>}
          </ModelAdvancedContent>
        </Dialog.Portal>
      </Dialog.Root>
    );
  }

  if (!row || !primaryAgent || !primaryModel) {
    return (
      <Dialog.Root open={false} onOpenChange={onOpenChange}>
        <Dialog.Portal />
      </Dialog.Root>
    );
  }

  const capabilityModel = primaryModel.mode === 'video_generation' ? videoModel ?? primaryModel : imageModel ?? videoModel ?? primaryModel;
  const displayModalities = planDetails ? planDetails.modalities : capabilityModel.modalities;
  const planImageInput = planDetails?.imageInput ?? planDetails?.modalities?.input.includes('image');
  const primaryImageInput = resolveModelImageInputSupport(primaryModel);
  const vision = planDetails
    ? planImageInput === true ? 'vision' : planImageInput === false ? 'no-vision' : 'unknown'
    : imageModel?.modalities
    ? imageModel.modalities.input.includes('image') ? 'vision' : 'no-vision'
    : primaryImageInput === undefined ? 'unknown' : primaryImageInput ? 'vision' : 'no-vision';
  const imageDefaultFor = (candidate: CatalogModel, agent: AgentKind, ignoreOverride = false) => {
    const details = subscriptionPlanModelDetails(provider, agent, candidate);
    if (details) return details.imageInput ?? details.modalities?.input.includes('image') ?? null;
    return modelImageInputDefault(ignoreOverride ? { ...candidate, imageInputDefault: undefined } : candidate, row.id);
  };
  const imageInputDefault = imageDefaultFor(primaryModel, primaryAgent);
  const imageInputValue = imageInputOverride.value ?? (imageInputOverride.error || imageInputOverride.mixed
    ? imageDefaultFor(primaryModel, primaryAgent, true)
    : imageInputDefault);
  const imageInputTargets = contextTarget ? [contextTarget, ...contextTarget.relatedTargets] : [];
  const imageInputTargetDefaults = imageInputTargets.map(({ agent }) => {
    const candidate = row.byAgent[agent];
    return candidate ? imageDefaultFor(candidate, agent) : null;
  });
  const imageDefaultsMatch = (value: boolean) => imageInputTargetDefaults.length > 0 &&
    imageInputTargetDefaults.every(defaultValue => defaultValue === value);
  const imageInputMixed = imageInputOverride.mixed
    ? new Set(imageInputTargets.map(({ agent }) => {
        const candidate = row.byAgent[agent];
        return candidate ? imageDefaultFor(candidate, agent, true) : null;
      })).size > 1
    : !imageInputOverride.error && imageInputOverride.value === null && new Set(imageInputTargetDefaults).size > 1;

  const conversational = isAgentSelectableModel(primaryModel, {
    userProvider: provider.source === 'user',
  });
  const reasoningModels = chatAgents.map(agent => row.byAgent[agent]!);
  const showReasoning = conversational && !source && contextTarget && supportsReasoningOverride(provider) &&
    reasoningModels.every(model => model.userModelConfig);
  const reasoningMixed = reasoningModels.some(model => model.reasoningOverride !== primaryModel.reasoningOverride);
  const reasoningMode = primaryModel.reasoningOverride ?? 'auto';
  const reasoningToggle = reasoningModels.some(model => reasoningCapability(model) === 'toggle');
  const canSpecify = reasoningModels.every(model => canSetReasoning(model, 'low-high'));
  const canOmit = reasoningModels.every(model => canSetReasoning(model, 'omit'));
  const saveReasoning = async (value: string) => {
    if (!contextTarget || (value !== 'auto' && !isReasoningOverride(value))) return;
    const owner = getDataOwnerGeneration();
    setReasoningSaving(true);
    try {
      await window.electronAPI.maker.setModelReasoningOverride(contextTarget, value === 'auto' ? null : value, {
        dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation,
      });
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('settings.providers.custom.toast.saveFailed'));
    } finally {
      setReasoningSaving(false);
    }
  };
  const recommendedAgent =
    conversational && !disabled && !paymentRequired
      ? pickRecommendedAgent(
          provider,
          row.id,
          row.avail.filter((agent) => {
            const model = row.byAgent[agent];
            return (
              model &&
              isAgentSelectableModel(model, { userProvider: provider.source === 'user' }) &&
              !model.disabled &&
              model.status !== 'retired' &&
              model.availability !== 'requires_payment'
            );
          }),
        )
      : null;
  const visibilityTargets = row.avail.flatMap((agent) => {
    const model = row.byAgent[agent];
    return model && isAgentSelectableModel(model, { userProvider: provider.source === 'user' }) ? [{ agent, modelId: model.id }] : [];
  });
  if (groupRow?.aliasRows) visibilityTargets.splice(0, visibilityTargets.length, ...memberTargets.map(({ agent, modelId }) => ({ agent, modelId })));
  const visibilityCustomized = visibilityTargets.some(({ agent, modelId }) =>
    isModelVisibilityCustomized(agent, provider.id, modelId),
  );
  const description = localizedModelDescription(primaryModel, t);
  const protocols = modelProtocolComparison(provider, row.byAgent);
  const protocolLabel = (api: PiModelApi | null) =>
    api ? MODEL_PROTOCOL_LABEL[api] ?? null : t('settings.providers.models.advanced.undeclared');
  const displayedLimit = ctxDirtyRef.current
    ? ctxDraft.trim() === ''
      ? defaultWindow
      : parsedTokens
    : effectiveLimit;
  const editRouteWindow = routeWindow;
  const overRouteWindow =
    editRouteWindow > 0 &&
    displayedLimit !== null &&
    Number.isFinite(displayedLimit) &&
    displayedLimit > editRouteWindow;

  const rememberedEffort = (agent: AgentKind, modelId: string) =>
    rememberedModelEffort(groupRow?.aliasRows, agent, modelId,
      (engine, aliasId) => getProviderModelEffort(engine, provider.id, aliasId));
  const { efforts, currentEffort, mixedEfforts } = modelEffortSelection(provider.id, chatAgents.map(agent => {
    const model = row.byAgent[agent]!;
    return { agent, model, saved: rememberedEffort(agent, model.id) };
  }));
  const shownEfforts = EFFORT_ORDER.filter((effort) =>
    chatAgents.some((agent) => {
      const model = row.byAgent[agent];
      return model?.efforts.includes(effort) || model?.displayEfforts?.includes(effort);
    }),
  );
  const fastSupport = planDetails ? planDetails.fast : primaryModel.supportsFastMode;
  const engineFastSupport = chatAgents.map(agent => {
    const model = row.byAgent[agent]!;
    const details = subscriptionPlanModelDetails(provider, agent, model);
    return { agent, state: details ? details.fast : model.supportsFastMode };
  });
  const fastMixed = engineFastSupport.some(({ state }) => state !== fastSupport);
  const codexModel = chatAgents.includes('codex') ? row.byAgent.codex : undefined;
  const ultrafastSupport = planDetails ? planDetails.ultrafast : codexModel
    ? codexModel.supportsUltrafastMode
    : false;
  const ultrafastDeclaredUnavailable = !planDetails && provider.source === 'user' &&
    provider.routing?.codex?.authStrategy === 'api-key-header' &&
    codexModel?.userModelConfig?.supportsUltrafastMode === true && ultrafastSupport !== true;
  const applyEffort = (effort: Effort) => {
    if (!efforts.includes(effort)) return;
    if (groupRow?.aliasRows) {
      const ok = editProviderModelMemoryBatch(memberTargets.filter((target) => target.model.efforts.length).map((target) => ({
        kind: 'set-effort' as const, agent: target.agent, providerId: provider.id, model: target.modelId,
        effort: clampEffortToSupported(effort, target.model.efforts) as Effort,
      })));
      if (!ok) toast.error(t('settings.providers.models.visibilityWriteFailed'));
      return;
    }
    for (const agent of chatAgents) {
      const model = row.byAgent[agent];
      if (!model) continue;
      if (!model.efforts.length) continue;
      setProviderModelEffort(agent, provider.id, model.id,
        clampEffortToSupported(effort, model.efforts) as Effort);
    }
  };

  const isLocalOllama = provider.id === MANAGED_OLLAMA_PROVIDER_ID;

  return (
    <>
      <Dialog.Root open={open} onOpenChange={(next) => {
        if (!next && pricePendingRef.current) return;
        onOpenChange(next);
      }}>
        <Dialog.Portal>
          <ModelAdvancedContent
            title={localizedModelName(primaryModel.name, t)}
            providerName={providerDisplayName(provider, t)}
            onEscapeKeyDown={(event) => {
              if (event.target instanceof HTMLElement && event.target.closest('[data-model-price-editor]')) {
                event.preventDefault();
              }
            }}
            titleExtra={groupRow?.aliasRows && (
              <Select data-settings-search-action="Choose which member model of this alias group the drawer shows"
                label={t('settings.providers.models.advanced.modelId')}
                size="compact"
                width="sm"
                className="mb-2"
                truncateOptions
                value={row.id}
                disabled={ctx.loading || protocolSaving}
                onValueChange={(id) => {
                  if (ctx.loading || ctxDirtyRef.current || protocolSaving || pricePendingRef.current) return;
                  const member = memberRows.find((candidate) => candidate.id === id);
                  if (member) onSelectMember?.(member);
                }}
                options={memberRows.map((member) => ({ value: member.id, label: member.id }))}
              />
            )}
          >
            <div
              key={`${provider.id}:${primaryModel.id}`}
              className={modelAdvancedLayoutClasses.body}
            >
              <div className={modelAdvancedLayoutClasses.grid}>
                <div className="min-w-0">
                  {(conversational || boundModelId) && (
                    <Section
                      id={providersSettings.modelEngines.targetId}
                      title={t(providersSettings.modelEngines.titleKey)}
                      hint={t(providersSettings.modelEngines.descriptionKey)}
                    >
                      {!selectionAvailable && (
                        <p className="mb-2 text-12 text-[var(--text-secondary)]">
                          {t('settings.providers.models.manage.connectionRequired')}
                        </p>
                      )}
                      {protocols.upstreamApis.length > 0 && <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-11">
                        <span className="text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.protocol.upstream')}
                        </span>
                        <span className="text-[var(--text-secondary)]">
                          {protocols.upstreamApis.map(api => MODEL_PROTOCOL_LABEL[api as PiModelApi] ?? api).join(' · ')}
                        </span>
                      </div>}
                      {provider.agents.map((agent) => {
                        const model = row.byAgent[agent];
                        const supported = Boolean(model && isAgentSelectableModel(model, { userProvider: provider.source === 'user' }));
                        const protocol = protocols.forAgent(agent);
                        const compatibility = protocol?.path === 'local';
                        const protocolId = `model-protocol-${agent}`;
                        const notes: string[] = [];
                        if (model) {
                          const details = subscriptionPlanModelDetails(provider, agent, model);
                          const engineDefault = details ? details.contextWindow ?? 0 : model.contextWindow;
                          const engineWindow = ctx.mixed ? model.contextWindowOverride ?? engineDefault : engineDefault;
                          const engineFast = details ? details.fast : model.supportsFastMode;
                          if (!supportsMillionContext && (ctx.limit === null || ctx.mixed) &&
                              engineWindow > 0 && (ctx.mixed || engineWindow !== engineWindowReference)) {
                            notes.push(approxTokens(engineWindow));
                          }
                          if (
                            engineFast === false && fastSupport === true
                          ) {
                            notes.push(t('settings.providers.models.advanced.engineNoFast'));
                          }
                        }
                        return (
                          <div
                            key={agent}
                            className={cn(
                              'flex min-h-[34px] items-center gap-2.5 border-b border-[var(--settings-theme-card-border)] py-2 last:border-b-0',
                              !supported && 'opacity-50',
                            )}
                          >
                            <span
                              className="inline-flex h-5 w-4 shrink-0 self-start items-center justify-center leading-none"
                              style={{ color: MODEL_HARNESS_COLOR[agent] }}
                              aria-hidden
                            >
                              {AGENT_MARK[agent](14)}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="text-13 leading-5 text-[var(--text-primary)]">
                                  {AGENT_LABEL[agent]}
                                </span>
                                {agent === recommendedAgent && (
                                  <Badge size="xs">
                                    {t('newChat.modelSelector.unified.recommended')}
                                  </Badge>
                                )}
                              </div>
                              {protocol && (
                                <p
                                  id={protocolId}
                                  className="mt-0.5 text-11 leading-4 text-[var(--text-tertiary)]"
                                >
                                  {canEditProtocol && supported && (!model?.catalogPresetId || model.userModelConfig?.interfaceId ||
                                    model.userModelConfig?.api || model.userModelConfig?.piApi || model.userModelConfig?.route?.wireProtocol) ? (
                                    (() => {
                                      const field = withCurrentOption(
                                        model?.availableInterfaces?.length ? model.userModelConfig?.interfaceId ?? ((model.userModelConfig?.api || model.userModelConfig?.piApi || model.userModelConfig?.route) ? model.selectedInterface?.profileId : 'auto') : protocol.outbound,
                                        model?.availableInterfaces?.length ? [
                                          { value: 'auto', label: t('settings.providers.models.advanced.protocol.automatic') },
                                          ...model.availableInterfaces.map(item => ({ value: item.profileId, label: protocolLabel(item.api) ?? item.api })),
                                        ] : MODEL_PROTOCOL_OPTIONS.map(([api, label]) => ({ value: api, label })),
                                        protocolLabel(protocol.outbound) ?? protocol.outbound ?? '',
                                      );
                                      return (
                                        <Select data-settings-search-action="Choose the wire protocol this engine uses for the model"
                                          label={`${AGENT_LABEL[agent]} · ${t('settings.providers.custom.fields.wireProtocol')}`}
                                          size="compact"
                                          width="sm"
                                          className="mt-1"
                                          value={field.value}
                                          options={field.options}
                                          disabled={protocolSaving}
                                          triggerAdornment={field.value === 'auto' ? (
                                            <span className="shrink-0 text-[var(--text-tertiary)]">{protocolLabel(protocol.outbound)}</span>
                                          ) : undefined}
                                          onValueChange={value => void setModelApi(agent, value)}
                                        />
                                      );
                                    })()
                                  ) : protocolLabel(protocol.outbound)}
                                  {compatibility && <>
                                    <span className="hidden min-[400px]:inline"> · </span>
                                    <span className="block min-[400px]:inline"><ModelCompatibilityNotice /></span>
                                  </>}
                                </p>
                              )}
                            </div>
                            <span
                              className="min-w-0 max-w-[80px] truncate text-right text-11 text-[var(--text-tertiary)]"
                              title={supported ? notes.join(' · ') : undefined}
                            >
                              {supported ? (
                                notes.join(' · ')
                              ) : (
                                <Tip
                                  text={t('settings.providers.models.advanced.engineNotConfigured')}
                                >
                                  <button
                                    type="button"
                                    data-settings-search-action="Explain why this engine is unavailable for the model"
                                    aria-label={`${AGENT_LABEL[agent]} · ${t('settings.providers.models.advanced.engineNotConfigured')}`}
                                    className="inline-flex rounded-full p-1"
                                  >
                                    <CircleHelp size={13} aria-hidden />
                                  </button>
                                </Tip>
                              )}
                            </span>
                            <span className="inline-flex shrink-0 rounded-full border border-transparent p-0.5">
                              <Switch
                                data-setting-id={providersSettings.modelEngines.id}
                                aria-describedby={protocol ? protocolId : undefined}
                                data-compatibility={compatibility || undefined}
                                checked={
                                  selectionAvailable && supported
                                    ? isModelEnabled(agent, provider.id, model!)
                                    : false
                                }
                                disabled={!supported || paymentRequired || !selectionAvailable}
                                onCheckedChange={async (next) => {
                                  if (!model || !selectionAvailable) return;
                                  if (
                                    (groupRow?.aliasRows
                                      ? await setModelVisibilities(provider.id, memberTargets.filter((m) => m.agent === agent), next)
                                      : await setModelVisibility(agent, provider.id, model.id, next)) === false
                                  ) {
                                    toast.error(
                                      t('settings.providers.models.visibilityWriteFailed'),
                                    );
                                  }
                                }}
                                aria-label={`${localizedModelName(primaryModel.name, t)} · ${AGENT_LABEL[agent]}`}
                              />
                            </span>
                          </div>
                        );
                      })}
                      {boundModelId && <BoundByokEngineSupport provider={provider} modelId={boundModelId} locked={boundModelLocked} />}
                      {visibilityCustomized && !paymentRequired && selectionAvailable && (
                        <ResetGroupButton
                          onClick={async () => {
                            if (!await resetModelVisibilities(provider.id, visibilityTargets))
                              toast.error(t('settings.providers.models.visibilityWriteFailed'));
                          }}
                          className="mt-2"
                          label={t('settings.providers.models.advanced.restoreDefault')}
                        />
                      )}
                    </Section>
                  )}

                  {conversational && shownEfforts.length > 0 && !(showReasoning && reasoningToggle) && (
                    <Section
                      title={t('settings.providers.models.advanced.defaultEffort')}
                      hint={t('settings.providers.models.advanced.defaultEffortHint')}
                    >
                      <SegmentedControl
                        data-settings-search-action="Choose the default reasoning effort for this model"
                        className="mt-1"
                        fullWidth
                        style={shownEfforts.length > 4 ? {
                          display: 'grid',
                          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                          borderRadius: 'var(--radius-xl)',
                        } : undefined}
                        optionClassName={shownEfforts.length > 4 ? '!min-w-0 px-1' : undefined}
                        aria-label={t('settings.providers.models.advanced.defaultEffort')}
                        value={shownEfforts.find((effort) => effort === currentEffort) ?? null}
                        onValueChange={applyEffort}
                        disabled={paymentRequired}
                        options={shownEfforts.map((effort) => ({
                          value: effort,
                          label: t(`effortLevels.${effort}`),
                          disabled: !efforts.includes(effort),
                        }))}
                      />
                      {mixedEfforts.length > 0 && (
                        <p className="mt-1.5 text-12 text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.effortMixed')}
                        </p>
                      )}
                      {chatAgents.some(
                        (a) =>
                          rememberedEffort(a, row.byAgent[a]!.id) !== undefined,
                      ) && (
                        <ResetGroupButton
                          disabled={paymentRequired}
                          onClick={() => {
                            if (groupRow?.aliasRows) {
                              if (!editProviderModelMemoryBatch(memberTargets.map((target) => ({ kind: 'clear-effort' as const,
                                agent: target.agent, providerId: provider.id, model: target.modelId })))) toast.error(t('settings.providers.models.visibilityWriteFailed'));
                              return;
                            }
                            for (const a of chatAgents)
                              clearProviderModelEffort(a, provider.id, row.byAgent[a]!.id);
                          }}
                          className="mt-2"
                          label={t('settings.providers.models.advanced.restoreDefault')}
                        />
                      )}
                    </Section>
                  )}

                  {conversational && (() => {
                    const presetDefaultWindow = catalogDefaultWindow > 0 ? catalogDefaultWindow : defaultWindow;
                    const contextLimitPresets = !supportsMillionContext && presetDefaultWindow > 0 && routeWindow > 0
                      ? buildContextWindowBudgetOptions({ defaultWindow: presetDefaultWindow, maxWindow: routeWindow })
                      : [];
                    const isGptContextHint = /^(?:(?:openai-codex|codex|openai|chatgpt)\/)?gpt-/.test(primaryModel.id)
                      && provider.source !== 'user'
                      && ['openai', 'xd'].includes(provider.id);
                    const isClaudeContextHint = !isGptContextHint
                      && presetDefaultWindow > 0
                      && routeWindow > presetDefaultWindow
                      && (primaryModel.group === 'anthropic' || /^(?:anthropic\/)?claude-/i.test(primaryModel.id));
                    return (
                    <Section
                      id={providersSettings.modelContextLimit.targetId}
                      title={t(providersSettings.modelContextLimit.titleKey)}
                      hint={t(
                        supportsMillionContext
                          ? 'settings.providers.models.advanced.contextLimitLocalMillionHint'
                          : isGptContextHint
                            ? 'settings.providers.models.advanced.contextLimitGptHint'
                            : isClaudeContextHint
                              ? 'settings.providers.models.advanced.contextLimitClaudeHint'
                              : 'settings.providers.models.advanced.contextLimitHint',
                      )}
                    >
                      {contextTarget && (
                        <div className="contents" onBlur={(event) => {
                          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                          commitCtxDraft();
                        }}>
                          {localConfigurationBlocked && <p className="text-12 text-[var(--text-secondary)]">{t('settings.providers.llamacpp.ownedElsewhere')}</p>}
                          {supportsMillionContext && (
                            <div className="mt-2 flex gap-2">
                              {[{ label: '256K', tokens: 262144 }, { label: '1M', tokens: 1_000_000 }].map((preset) => (
                                <Button key={preset.tokens} data-setting-id={providersSettings.modelContextLimit.id} variant={effectiveLimit === preset.tokens ? 'primary' : 'secondary'} compact
                                  aria-pressed={effectiveLimit === preset.tokens}
                                  disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                                  onClick={() => {
                                    ctxDirtyRef.current = false;
                                    setCtxDraft(String(preset.tokens));
                                    void ctx.setLimit(preset.tokens);
                                  }}
                                >{preset.label}</Button>
                              ))}
                            </div>
                          )}
                          {contextLimitPresets.length > 1 && (
                            <div className="mb-2 mt-1 flex flex-wrap gap-2" data-context-limit-presets>
                              {contextLimitPresets.map((preset) => {
                                const isDefaultPreset = preset.kind === 'default';
                                const isActive = !ctx.mixed && effectiveLimit === preset.tokens;
                                const sizeLabel = formatPresetTokens(preset.tokens);
                                const label = isDefaultPreset
                                  ? `${sizeLabel} · ${t('settings.providers.models.advanced.compaction.defaultBadge')}`
                                  : sizeLabel;
                                return (
                                  <Button
                                    key={`${preset.kind}-${preset.tokens}`}
                                    variant={isActive ? 'primary' : 'secondary'}
                                    compact
                                    aria-pressed={isActive}
                                    data-context-limit-preset={preset.tokens}
                                    data-setting-id={providersSettings.modelContextLimit.id}
                                    disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                                    onClick={() => {
                                      if (isDefaultPreset) {
                                        if (ctx.isCustomized || ctx.mixed || ctxDirtyRef.current) resetCtx();
                                        return;
                                      }
                                      ctxDirtyRef.current = false;
                                      setCtxDraft(String(preset.tokens));
                                      void ctx.setLimit(preset.tokens);
                                    }}
                                  >
                                    {label}
                                  </Button>
                                );
                              })}
                            </div>
                          )}
                          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                            <span
                              className={cn(
                                'inline-flex h-7 items-center gap-1 rounded-full border px-2',
                                overRouteWindow
                                  ? 'border-[var(--warning-fg)]'
                                  : 'border-[var(--settings-theme-card-border)]',
                              )}
                            >
                              <input
                                data-setting-id={providersSettings.modelContextLimit.id}
                                value={ctxDraft}
                                onChange={(event) => {
                                  ctxDirtyRef.current = true;
                                  setCtxDraft(event.target.value);
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault();
                                    commitCtxDraft();
                                    event.currentTarget.blur();
                                  }
                                }}
                                aria-invalid={ctxInvalid || undefined}
                                inputMode="text"
                                maxLength={32}
                                disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                                aria-label={t(
                                  'settings.providers.models.advanced.contextLimitAria',
                                )}
                                className="w-28 bg-transparent text-center text-13 tabular-nums text-[var(--text-primary)] outline-none"
                              />
                              <span className="text-11 text-[var(--text-tertiary)]">tokens</span>
                            </span>
                            {ctx.isCustomized && (
                              <ResetGroupButton data-settings-search-action="Restore the default context limit for this model"
                                onClick={resetCtx}
                                disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                                className="shrink-0"
                                label={t('settings.providers.models.advanced.restoreDefault')}
                              />
                            )}
                            <span
                              className={cn(
                                'whitespace-nowrap text-11 tabular-nums text-[var(--text-tertiary)]',
                                ctx.isCustomized && 'basis-full',
                              )}
                            >
                              {planDetails && displayedLimit === null ? '-' : t('settings.providers.models.advanced.contextLimitRoute', {
                                tokens: formatExactTokens(
                                  !ctxInvalid ? (displayedLimit ?? 0) : (effectiveLimit ?? 0),
                                  locale,
                                ),
                              })}
                            </span>
                          </div>
                          {(ctxInvalid || ctx.error || ctx.mixed) && (
                            <p role="status" className="mt-1.5 text-12 text-[var(--warning-fg)]">
                              {t(
                                `settings.providers.models.advanced.${ctxInvalid ? 'contextInvalid' : ctx.error ? 'contextWriteFailed' : 'contextMixed'}`,
                                { min: formatExactTokens(minimumContextK * 1000, locale), max: formatExactTokens(maximumContext, locale) },
                              )}
                            </p>
                          )}
                          {overRouteWindow && (
                            <p className="mt-1.5 flex items-start gap-1.5 text-11 leading-[1.5] text-[var(--warning-fg)]">
                              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                              {t('settings.providers.models.advanced.contextLimitOverWindow')}
                            </p>
                          )}
                        </div>
                      )}
                      {ctx.compaction && (
                        <ModelCompactionSettings policy={ctx.compaction}
                          disabled={paymentRequired || localConfigurationBlocked}
                          onChange={ctx.setCompaction} />
                      )}
                    </Section>
                    );
                  })()}

                  <Section title={t('settings.providers.models.advanced.spec')}>
                    <Row label={t('settings.providers.models.advanced.contextWindow')}>
                      {routeWindow > 0 ? (
                        <>
                          {formatExactTokens(routeWindow, locale)}
                          <span className="ml-1 text-11 text-[var(--text-tertiary)]">
                            {t('settings.providers.models.advanced.tokensApprox', {
                              approx: approxTokens(routeWindow),
                            })}
                          </span>
                        </>
                      ) : (
                        <span className="text-[var(--text-tertiary)]">
                          {planDetails ? '-' : t('settings.providers.models.advanced.catalogMissing')}
                        </span>
                      )}
                    </Row>
                    {(planDetails || primaryModel.maxOutput !== undefined) && (
                      <Row label={t('settings.providers.models.advanced.maxOutput')}>
                        {planDetails
                          ? planDetails.maxOutput === undefined ? '-' : formatExactTokens(planDetails.maxOutput, locale)
                          : formatExactTokens(primaryModel.maxOutput!, locale)}
                      </Row>
                    )}
                  </Section>
                </div>
                <div className={modelAdvancedLayoutClasses.right}>
                  <Section
                    title={t('settings.providers.models.advanced.capability')}
                    hint={t('settings.providers.models.advanced.capabilityHint')}
                  >
                    {imageModel && (
                      <>
                        <Row label={t('settings.providers.models.advanced.imageCapability.label')}>
                          <Select data-settings-search-action="Declare the image capability of the Images connection model"
                            label={t('settings.providers.models.advanced.imageCapability.label')}
                            size="compact"
                            width="sm"
                            value={imageCapability}
                            disabled={imageCapabilitySaving || !selectionAvailable || paymentRequired}
                            onValueChange={value => void setImageCapability(value)}
                            options={(['default', 'generate', 'edit'] as const).map(value => ({
                              value, label: t(`settings.providers.models.advanced.imageCapability.${value}`),
                            }))}
                          />
                        </Row>
                        <p className="text-12 leading-5 text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.imageCapability.hint', { agent: AGENT_LABEL[imageAgent!] })}
                        </p>
                      </>
                    )}
                    {videoModel && (
                      <>
                        <Row label={t('settings.providers.models.advanced.videoCapability.label')}>
                          <Select data-settings-search-action="Declare the video capability of the video connection model"
                            label={t('settings.providers.models.advanced.videoCapability.label')}
                            size="compact"
                            width="sm"
                            value={videoCapability}
                            disabled={imageCapabilitySaving || !selectionAvailable || paymentRequired}
                            onValueChange={value => void setImageCapability(value, 'video')}
                            options={(['default', 'generate', 'edit'] as const).map(value => ({
                              value, label: t(`settings.providers.models.advanced.videoCapability.${value}`),
                            }))}
                          />
                        </Row>
                        <p className="text-12 leading-5 text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.videoCapability.hint', { agent: AGENT_LABEL[videoAgent!] })}
                        </p>
                      </>
                    )}
                    <Row label={t('settings.providers.models.advanced.imageInput')}>
                      {conversational && !isOrganizationManagedProvider(provider) ? (
                        (() => {
                          const choiceValue = (supported: boolean) => imageDefaultsMatch(supported) ? 'default' : String(supported);
                          const staleOverride = imageInputOverride.value !== null && imageDefaultsMatch(imageInputOverride.value);
                          const field = withCurrentOption(
                            imageInputMixed || imageInputOverride.mixed || imageInputValue === null || staleOverride
                              ? null : choiceValue(imageInputValue),
                            [true, false].map((supported) => {
                              const label = t(`settings.providers.models.advanced.${supported ? 'supported' : 'unsupported'}`);
                              return {
                                value: choiceValue(supported),
                                label: imageDefaultsMatch(supported)
                                  ? t('settings.providers.models.advanced.imageInputDefault', { value: label }) : label,
                              };
                            }),
                            imageInputMixed
                              ? t('settings.providers.models.advanced.imageInputMixed')
                              : imageInputValue === null
                                ? t('settings.providers.models.advanced.undeclared')
                                : t(`settings.providers.models.advanced.${imageInputValue ? 'supported' : 'unsupported'}`),
                          );
                          return (
                            <Select data-settings-search-action="Override whether this model accepts image input"
                              label={t('settings.providers.models.advanced.imageInput')}
                              size="compact"
                              width="sm"
                              value={field.value}
                              options={field.options}
                              disabled={imageInputOverride.loading || imageInputOverride.unavailable || localConfigurationBlocked}
                              onValueChange={(value) => void imageInputOverride.setValue(
                                value === 'default' ? null : value === 'true',
                              )}
                            />
                          );
                        })()
                      ) : <span
                        title={
                          capabilityModel.modalities || capabilityModel.supportsImageInput !== undefined
                            ? t('settings.providers.models.advanced.catalogCapabilities')
                            : t(`settings.providers.models.advanced.visionSource.${vision}`)
                        }
                      >
                        <CapabilityValue
                          state={
                            vision === 'vision' ? true : vision === 'no-vision' ? false : undefined
                          }
                          label={t(`settings.providers.models.advanced.vision.${vision}`)}
                        />
                      </span>}
                    </Row>
                    {imageInputOverride.error && (
                      <p role="alert" className="text-12 leading-5 text-[var(--error-fg)]">
                        {t('settings.providers.custom.toast.saveFailed')}
                      </p>
                    )}
                    {showReasoning && (() => {
                      const label = t('newChat.modelSelector.effortLabel');
                      const field = withCurrentOption(reasoningMixed ? null : reasoningMode, [
                        { value: 'auto', label: reasoningToggle
                          ? t('settings.providers.models.advanced.reasoningToggle')
                          : t('settings.providers.connection.modelTypeAutomatic') },
                        ...(canSpecify ? ['low-medium-high', 'low-high'].map(value => ({
                          value,
                          label: t('settings.providers.models.advanced.reasoningManual', {
                            levels: value.split('-').map(level => t(`effortLevels.${level}`)).join(' / '),
                          }),
                        })) : []),
                        ...(canOmit ? [{ value: 'omit', label: t('settings.providers.models.advanced.reasoningOmit') }] : []),
                      ], t('settings.providers.models.advanced.imageInputMixed'));
                      const hint = reasoningMixed ? null : reasoningMode === 'omit'
                        ? t('settings.providers.models.advanced.reasoningOmitHint')
                        : reasoningMode !== 'auto' ? t('settings.providers.models.advanced.reasoningManualHint')
                        : canSpecify
                          ? t('settings.providers.models.advanced.reasoningUnknownHint') : null;
                      return (
                        <>
                          <Row label={label}>
                            {canOmit || reasoningMixed || reasoningMode !== 'auto' ? (
                              <Select data-settings-search-action="Set supported reasoning levels for this custom model"
                                label={label}
                                size="compact"
                                width="sm"
                                value={field.value}
                                options={field.options}
                                disabled={reasoningSaving || localConfigurationBlocked || paymentRequired}
                                onValueChange={(value) => void saveReasoning(value)}
                              />
                            ) : <CapabilityValue state={false} label={t('settings.providers.models.advanced.unsupported')} />}
                          </Row>
                          {hint && <p className="text-12 leading-[1.667] text-[var(--text-secondary)]">{hint}</p>}
                        </>
                      );
                    })()}
                    {(planDetails || displayModalities) &&
                      (['input', 'output'] as const).map((direction) => (
                        <Row
                          key={direction}
                          label={t(`settings.providers.models.advanced.${direction}Modalities`)}
                        >
                          {displayModalities?.[direction].map((modality) =>
                              ['text', 'image', 'audio', 'video', 'file'].includes(modality)
                                ? t(`settings.providers.models.advanced.modalities.${modality}`)
                                : modality,
                            )
                            .join(' · ') || (planDetails ? '-' : t('settings.providers.models.advanced.undeclared'))}
                        </Row>
                      ))}
                    <Row label={t('settings.providers.models.advanced.thinking')}>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            id="settings-search-settings-providers-models-thinking-override"
                            data-settings-search-action="Declare which thinking effort tiers this model supports"
                            disabled={
                              thinking.saving ||
                              thinking.unavailable ||
                              provider.id === 'xd' ||
                              isOrganizationManagedProvider(provider)
                            }
                            aria-label={t('settings.providers.models.advanced.thinkingOverride.label')}
                            title={
                              (primaryModel.efforts?.length ?? 0) > 0
                                ? t('settings.providers.models.advanced.catalogCapabilities')
                                : t('settings.providers.models.advanced.thinkingOverride.sourceHint')
                            }
                            className="inline-flex items-center gap-1 rounded-full px-2 py-1 hover:bg-[var(--surface-hover)]"
                          >
                            <CapabilityValue
                              state={(primaryModel.efforts?.length ?? 0) > 0}
                              label={
                                (primaryModel.efforts?.length ?? 0) > 0
                                  ? t('settings.providers.models.advanced.thinkingCapability.on')
                                  : t('settings.providers.models.advanced.thinkingCapability.off')
                              }
                            />
                            <span className="text-11 text-[var(--text-tertiary)]">
                              {thinking.isCustomized
                                ? t('settings.providers.models.advanced.thinkingOverride.declared')
                                : t('settings.providers.models.advanced.thinkingOverride.inherit')}
                            </span>
                            <ChevronDown size={12} className="inline" aria-hidden />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent className="z-[10003]" align="end">
                          <DropdownMenuItem onSelect={() => void setThinkingTiers(null)}>
                            {t('settings.providers.models.advanced.thinkingOverride.inherit')}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          {THINKING_TIER_CHOICES.map((tier) => {
                            const active = thinking.value?.includes(tier) ?? false;
                            return (
                              <DropdownMenuCheckboxItem
                                key={tier}
                                checked={active}
                                onSelect={(event) => {
                                  event.preventDefault();
                                  const next = active
                                    ? (thinking.value ?? []).filter((item) => item !== tier)
                                    : THINKING_TIER_CHOICES.filter((item) =>
                                        item === tier || (thinking.value ?? []).includes(item),
                                      );
                                  void setThinkingTiers(next.length > 0 ? next : []);
                                }}
                              >
                                {t(`effortLevels.${tier}`)}
                              </DropdownMenuCheckboxItem>
                            );
                          })}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </Row>
                    <Row label="Fast" muted>
                      {fastMixed ? <div className="flex flex-col items-end gap-1">
                        {engineFastSupport.map(({ agent, state }) => (
                          <span key={agent} className="inline-flex items-center gap-1.5">
                            {AGENT_LABEL[agent]}
                            <CapabilityValue state={state} label={t(
                              `settings.providers.models.advanced.${state === true ? 'supported' : state === false ? 'unsupported' : 'undeclared'}`,
                            )} />
                          </span>
                        ))}
                      </div> : <CapabilityValue
                        state={fastSupport}
                        label={t(
                          `settings.providers.models.advanced.${fastSupport === true ? 'supported' : fastSupport === false ? 'unsupported' : 'undeclared'}`,
                        )}
                      />}
                    </Row>
                    <Row label={t('newChat.modelSelector.speed.ultrafast')} muted>
                      <CapabilityValue
                        state={ultrafastDeclaredUnavailable ? false : ultrafastSupport}
                        label={ultrafastDeclaredUnavailable
                          ? t('settings.providers.models.advanced.ultrafastDeclaredUnavailable')
                          : t(`settings.providers.models.advanced.${ultrafastSupport === true ? 'supported' : ultrafastSupport === false ? 'unsupported' : 'undeclared'}`)}
                      />
                    </Row>
                  </Section>

                  {provider.id !== 'xd' && !isOrganizationManagedProvider(provider) && !paymentRequired && priceRow ? (
                    <ModelPriceOverrideDialog provider={provider} row={priceRow} open={open} onOpenChange={onOpenChange}
                      presentation="inline" subscriptionPricing={(agent) => {
                        const model = priceRow.byAgent[agent];
                        return model ? !!subscriptionPlanModelDetails(provider, agent, model) : false;
                      }} referenceDetails={(agent) => {
                        const model = priceRow.byAgent[agent];
                        return model ? referencePricing(model, agent) : null;
                      }}
                      onPendingChange={(pending) => { pricePendingRef.current = pending; }} />
                  ) : referencePricing(primaryModel, primaryAgent)}
                  <Section title={t('settings.providers.models.advanced.identity')}>
                    {primaryModel.interfaceUnavailable && openAiSpecializedModelDefaults(primaryModel.id,
                      primaryModel.route?.baseUrl ?? provider.routing?.[primaryAgent]?.upstream)?.mode === 'web_search' && (
                      <p className="mb-2 text-12 leading-relaxed text-[var(--text-secondary)]">
                        {t('settings.providers.models.advanced.searchModelUnavailable')}
                      </p>
                    )}
                    {description && (
                      <p className="mb-2 text-12 leading-relaxed text-[var(--text-secondary)]">{description}</p>
                    )}
                    <Row label={t('settings.providers.models.advanced.modelId')}>
                      <code className="select-text break-all text-12">{primaryModel.id}</code>
                    </Row>
                    {modelBrand(primaryModel) && (
                      <Row label={t('settings.providers.models.management.brand')} muted>
                        {localizedBrandName(modelBrand(primaryModel)!, t)}
                      </Row>
                    )}
                    {!planDetails && primaryModel.status && primaryModel.status !== 'active' && (
                      <Row label={t('settings.providers.models.advanced.status')} muted>
                        {t(`settings.providers.models.advanced.lifecycle.${primaryModel.status}`)}
                      </Row>
                    )}
                  </Section>
                </div>
              </div>
            </div>

            {!paymentRequired && (
              <ModelAdvancedFooter>
                {enableDisableButton(groupRow ?? row)}
                {isLocalOllama && onDeleteLocal && (
                  <Button
                    variant="secondary"
                    size="md"
                    tone="danger"
                    compact
                    type="button"
                    data-settings-search-action="Delete the displayed local model"
                    onClick={() => { if (!pricePendingRef.current) onDeleteLocal(row); }}
                  >
                    <Trash2 size={13} />
                    {t('settings.providers.local.deleteModel')}
                  </Button>
                )}
              </ModelAdvancedFooter>
            )}
          </ModelAdvancedContent>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
