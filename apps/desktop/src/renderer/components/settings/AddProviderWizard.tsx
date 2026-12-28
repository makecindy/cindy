import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../shared/piGoogleAiUltra';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { ANTIGRAVITY_MARK_DATA_URL, isAntigravityPluginId, isAntigravityPluginName } from '@cindy/maker-shared/branding';
import { useFirstRunGuideConnectionDialog } from '@/features/first-run-guide/firstRunGuideStore';
import { isBuiltinApiKeyProviderId } from '../../../shared/providerSecrets';
import { BUNDLED_CATALOG, openAiSpecializedModelDefaults, providerSetupLink, providerPresetOAuth, providerPresetOAuthRuntimes, buildUserProvider, isMimoTokenPlanPreset, providerOAuthContract, githubCopilotOAuth, githubCopilotEnterpriseRuntimes, normalizeGitHubEnterpriseDomain } from '@cindy/model-providers';
import { bindProviderPresetRuntime, providerEndpointBindings, bindProviderEndpoint, findBaseModel, isChatEligible } from '@cindy/model-providers';

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { useDialogExit } from '@/hooks/useDialogExit';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Check, Info } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { customProviderPartialSaveMessage, providerViewToCustomProviderConfig, type RuntimeKeys } from '@/lib/customProviders';
import { GEMINI_API_PRESET_ID, newGeminiConnectionId } from '../../../shared/geminiApiConnection';
import { cloudScopedProviderId, isCloudSetupUnknownError, localProviderSetup, useProviderSetupSource } from './providerSetupSource';
import { isWizardOAuthChoice, isWizardApiKeyChoice, presetChoiceMeta, builtinChoiceMeta, type ProviderSearchTarget } from './providerSearch';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';
import { configuredPresetAgents } from '../../../shared/piRuntimeInitialization';
import { presetConnectionRuntime } from '../../../shared/presetConnectionRuntime';
import { presetCandidateRoute, presetModelCandidate, presetRouteHasInterfaceProfiles, presetSupplementalModels } from '../../../shared/providerModelCandidates';
import { uniqueCustomProviderId } from '@/lib/customProviderId';
import { subscriptionAccountErrorKey } from './subscriptionAccountErrors';
import {
  isLocalRuntimeBetaProviderId,
  LOCAL_ADVANCED_PRESET_IDS,
  LOCAL_CONNECT_PRESET_IDS,
  MANAGED_LMSTUDIO_PROVIDER_ID,
  MANAGED_OLLAMA_PROVIDER_ID,
} from '../../../shared/localModelRuntime';
import { extractIpcError } from '@/utils/ipcError';
import { pickWizardRecommend, type WizardRecommend } from './wizardRecommend';
import { localCliDisplayName, type LocalCliDetection } from '../../../shared/localCliDetect';
import { useProviderOAuthDeviceCode } from '@/hooks/useProviderOAuthDeviceCode';
import { isSubscriptionProvider } from '../../../shared/subscriptionAccounts';
import { SubscriptionSignInChoices, type SubscriptionSignInTarget } from './SubscriptionSignInChoices';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { OfficialModelPlugin } from '../../../shared/pluginMarket';
import { OfficialModelPluginStep } from './OfficialModelPluginStep';
import {
  GOOGLE_GEMINI_SUBSCRIPTION_NAME,
  GoogleGeminiSubscriptionStep,
  type GoogleSubscriptionPathMode,
} from './GoogleGeminiSubscriptionStep';
import { GoogleGeminiApiPlanHintCard } from './GoogleAiPlanBanner';
import { useOfficialModelPlugins } from './useOfficialModelPlugins';
import { cardIcon, ProviderRow } from './ProviderRow';
import { LocalOllamaInstall, offersManagedOllamaInstall } from './LocalOllamaInstall';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../shared/llamaCpp';
import { OAuthBrowserLink, OAuthDeviceCodeCard } from './OAuthDeviceCodeCard';
import { SettingsTextInput } from './SettingsTextInput';
import { modelsAfterProviderEndpointEdit } from '@/lib/customProviderEndpointEdit';
import { parseContextTokenInput } from '../../../shared/modelContextLimit';
import {
  MAX_CONTEXT_WINDOW_BUDGET,
  MIN_CONTEXT_WINDOW_BUDGET,
} from '../../../shared/sessionContextWindowBudget';
import type { DetectedProviderDraft } from '../../../shared/providerDetection';
import { hasGlmFlashDiscovery, isGlmPresetRoute } from '../../../shared/glmRealtimeDiscovery';
import { SpeechModelChoices } from './SpeechModelChoices';
import {
  isRealtimeModel,
  isSpeechModel,
  realtimeReferenceModels,
  SPEECH_API_PRESETS,
  speechModelRetirementNoticeKey,
  speechReferenceModels,
  speechSetupTarget,
  withSpeechApiPresets,
} from '../../../shared/speechProviderSetup';

import {
  isOpenRouterApiBaseUrl,
  isOpenRouterModelsUrl,
  isOpenHubsModelsUrl,
  isLoopbackProviderUrl,
  isProviderRequestPath,
  presetDisplayName,
  sortPresetsForRegion,
} from '@cindy/model-providers';
import type {
  AgentKind,
  ModelRegistry,
  CustomProviderConfig,
  ProviderModelDiscoverySource,
  ProviderModelRouteConfig,
  ProviderRuntimeModelConfig,
  ProviderPreset,
  ProviderView,
} from '@cindy/model-providers';

export type WizardEntry = ProviderSearchTarget;

interface AddProviderWizardProps {
  detected?: DetectedProviderDraft;
  onReturnCustom?: (draft: DetectedProviderDraft) => void;
  providers: ProviderView[];
  entry?: WizardEntry;
  showOfficialModelPlugins?: boolean;
  onOpenPluginPage?: (ghostInstanceId?: string) => void;
  onEntryUnavailable?: (reason?: 'target-unavailable' | 'connection-failed') => void;
  onOpenCustomForm: () => void;
  onClose: () => void;
  onDone: (providerId?: string) => void;
}

type Selection =
  | { kind: 'oauth'; provider: ProviderView }
  | { kind: 'preset'; preset: ProviderPreset; recommendationPreset?: ProviderPreset; fromGoogleSubscription?: boolean }
  | { kind: 'builtinApiKey'; provider: ProviderView }
  | { kind: 'ollama-onboarding' }
  | {
      kind: 'google-gemini-subscription';
      owner: ReturnType<typeof getDataOwnerGeneration>;
      knownPlugin?: OfficialModelPlugin;
      initialMode?: GoogleSubscriptionPathMode;
    };

type PresetBaseUrls = Partial<Record<AgentKind, string>>;

const AGENT_LABEL: Record<AgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

function presetRuntimeBaseUrl(
  preset: ProviderPreset,
  agent: AgentKind,
  edited: PresetBaseUrls,
): string {
  const runtime = preset.runtimes[agent];
  if (!runtime) return '';
  if (!runtime.baseUrlEditable) return runtime.baseUrl;
  if (edited[agent] !== undefined) return edited[agent]!.trim();
  for (const [sourceAgent, endpoint] of Object.entries(edited)) {
    const source = preset.runtimes[sourceAgent as AgentKind];
    if (!source || !endpoint) continue;
    if (source.baseUrl === runtime.baseUrl) return endpoint.trim();
    const bindings = providerEndpointBindings(source.baseUrl, endpoint.trim());
    if (bindings && source.baseUrl.includes('{')) {
      return bindProviderEndpoint(runtime.baseUrl, bindings, endpoint.trim());
    }
  }
  return runtime.baseUrl;
}

function isValidEditablePresetBaseUrl(value: string, template?: string): boolean {
  if (/[{}]/.test(value) || parseSafePresetHttpUrl(value) === null) return false;
  if (!template?.includes('{')) return true;
  return providerEndpointBindings(template, value) !== null;
}

function parseSafePresetHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password)
      return null;
    return url;
  } catch {
    return null;
  }
}

function isAllowedDiscoveryWireProtocol(
  agent: AgentKind,
  value: unknown,
): value is ProviderModelRouteConfig['wireProtocol'] {
  const supported =
    value === 'anthropic-messages' || value === 'openai-responses' || value === 'openai-chat' || value === 'google-generative-ai';
  return supported;
}

function isDiscoverySourceValidForRuntime(
  agent: AgentKind,
  runtimeBaseUrl: string,
  source: ProviderModelDiscoverySource,
): boolean {
  const runtimeUrl = parseSafePresetHttpUrl(runtimeBaseUrl);
  const sourceUrl = parseSafePresetHttpUrl(source.baseUrl);
  if (
    !runtimeUrl ||
    !sourceUrl ||
    sourceUrl.origin !== runtimeUrl.origin ||
    !isAllowedDiscoveryWireProtocol(agent, source.wireProtocol)
  )
    return false;
  if (source.modelsUrl !== undefined) {
    const modelsUrl = parseSafePresetHttpUrl(source.modelsUrl);
    if (!modelsUrl || modelsUrl.origin !== sourceUrl.origin) return false;
  }
  return source.requestPath === undefined || isProviderRequestPath(source.requestPath);
}

const ANTHROPIC_API_MODELS = [
  { id: 'claude-opus-5', defaultEnabled: true, name: 'Claude Opus 5', contextWindow: 1_000_000 },
  { id: 'claude-sonnet-5', defaultEnabled: true, name: 'Claude Sonnet 5', contextWindow: 1_000_000 },
  { id: 'claude-haiku-4-5', defaultEnabled: true, name: 'Claude Haiku 4.5', contextWindow: 200_000 },
];
const OPENAI_API_MODELS = [
  { id: 'gpt-5.5', defaultEnabled: true, name: 'GPT-5.5' },
  { id: 'gpt-5.4-mini', defaultEnabled: true, name: 'GPT-5.4 mini' },
];
const XAI_API_MODELS = [
  { id: 'grok-4.6', defaultEnabled: true, name: 'Grok 4.6', contextWindow: 500_000 },
  { id: 'grok-4.5', defaultEnabled: true, name: 'Grok 4.5', contextWindow: 500_000 },
  { id: 'grok-4.3', defaultEnabled: true, name: 'Grok 4.3', contextWindow: 1_000_000 },
];

export const OFFICIAL_API_PRESETS: Record<string, ProviderPreset> = {
  anthropic: {
    id: 'anthropic-api',
    name: 'Anthropic API',
    docsUrl: 'https://console.anthropic.com/settings/keys',
    runtimes: {
      'claude-code': {
        baseUrl: 'https://api.anthropic.com',
        models: ANTHROPIC_API_MODELS,
      },
      codex: {
        wireProtocol: 'anthropic-messages',
        baseUrl: 'https://api.anthropic.com',
        models: ANTHROPIC_API_MODELS,
      },
      pi: {
        wireProtocol: 'anthropic-messages',
        baseUrl: 'https://api.anthropic.com',
        models: ANTHROPIC_API_MODELS,
      },
    },
  },
  openai: {
    id: 'openai-api',
    name: 'OpenAI API',
    docsUrl: 'https://platform.openai.com/api-keys',
    runtimes: {
      codex: {
        baseUrl: 'https://api.openai.com/v1',
        models: OPENAI_API_MODELS,
      },
      pi: {
        baseUrl: 'https://api.openai.com/v1',
        wireProtocol: 'openai-responses',
        models: OPENAI_API_MODELS,
      },
    },
  },
  xai: {
    id: 'xai-api',
    name: 'xAI API',
    docsUrl: 'https://console.x.ai',
    runtimes: {
      codex: {
        baseUrl: 'https://api.x.ai/v1',
        wireProtocol: 'openai-chat',
        models: XAI_API_MODELS,
      },
      pi: {
        baseUrl: 'https://api.x.ai/v1',
        wireProtocol: 'openai-chat',
        models: XAI_API_MODELS,
      },
    },
  },
};

function InfoLine({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2 text-12" style={{ color: 'var(--text-tertiary)' }}>
      <Info size={13} className="mt-px shrink-0" />
      <span>{text}</span>
    </div>
  );
}

function GroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <span
      className="block px-2 pb-1.5 pt-3 text-11 font-medium uppercase"
      style={{ color: 'var(--text-tertiary)', letterSpacing: '0.5px' }}
    >
      {children}
    </span>
  );
}

function builtinChoice(choice: SubscriptionSignInTarget, providerId: string): boolean {
  return choice.target === 'default' || choice.into === providerId;
}

function acceptsManualContextWindow(
  id: string,
  mode: string | undefined,
  registry: ModelRegistry | undefined,
): boolean {
  const resolvedMode = mode
    ?? findBaseModel(registry ?? BUNDLED_CATALOG.modelRegistry, id)?.defaults.mode
    ?? findBaseModel(BUNDLED_CATALOG.modelRegistry, id)?.defaults.mode;
  return isChatEligible({ id, mode: resolvedMode });
}

export function AddProviderWizard({
  detected,
  onReturnCustom,
  providers,
  entry,
  onEntryUnavailable,
  showOfficialModelPlugins,
  onOpenPluginPage,
  onOpenCustomForm: openCustomForm,
  onClose: notifyClosed,
  onDone: notifyDone,
}: AddProviderWizardProps) {
  const { t, i18n } = useTranslation();
  const setupSource = useProviderSetupSource();
  const api = setupSource ?? localProviderSetup;
  const dialog = useDialogExit();
  const panelRef = useRef<HTMLDivElement>(null);
  const { complete: completeGuideConnection, cancel: cancelGuideConnection } = useFirstRunGuideConnectionDialog();
  const onClose = useCallback(() => dialog.close(() => {
    cancelGuideConnection();
    notifyClosed();
  }), [cancelGuideConnection, dialog.close, notifyClosed]);
  const onDone = useCallback((id?: string) => dialog.close(() => {
    completeGuideConnection();
    notifyDone(id);
  }), [completeGuideConnection, dialog.close, notifyDone]);
  const onOpenCustomForm = useCallback(() => dialog.close(openCustomForm), [dialog.close, openCustomForm]);

  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [presetsLoadState, setPresetsLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const presetEntryConsumedRef = useRef<string | null>(null);
  const consumePresetEntry = useCallback(() => {
    if (entry?.kind === 'preset') presetEntryConsumedRef.current = entry.presetId;
  }, [entry]);
  const [pluginStep, setPluginStep] = useState<{ item: OfficialModelPlugin; owner: ReturnType<typeof getDataOwnerGeneration> }>();
  const [query, setQuery] = useState('');
  const supportsGoogleGeminiSubscription = Boolean(showOfficialModelPlugins && !setupSource);
  const directGoogleGeminiEntry = entry?.kind === 'google-gemini-subscription' && supportsGoogleGeminiSubscription;
  const entryProvider =
    entry?.kind === 'builtin' ? providers.find((x) => x.id === entry.providerId) : undefined;
  const [sel, setSel] = useState<Selection | null>(() => {
    if (detected) return { kind: 'preset', preset: detected.preset };
    if (directGoogleGeminiEntry) {
      return { kind: 'google-gemini-subscription', owner: getDataOwnerGeneration() };
    }
    if (!entryProvider) return null;
    return entryProvider.auth?.method === 'apiKey'
      ? { kind: 'builtinApiKey', provider: entryProvider }
      : { kind: 'oauth', provider: entryProvider };
  });
  const [name, setName] = useState(detected?.config.name || (detected ? presetDisplayName(detected.preset, i18n.language) : ''));
  const [apiKey, setApiKey] = useState(detected?.apiKey ?? '');
  const [presetBaseUrls, setPresetBaseUrls] = useState<PresetBaseUrls>({});
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const oauthDraftRef = useRef<CustomProviderConfig | null>(null);
  const oauthAttemptRef = useRef(0);
  const [ollamaCanInstall, setOllamaCanInstall] = useState(() =>
    api.localRuntimes && offersManagedOllamaInstall(window.electronAPI.platform),
  );
  const [loggingIn, setLoggingIn] = useState(false);
  const [xaiDeviceLogin, setXaiDeviceLogin] = useState(false);
  const [copilotHost, setCopilotHost] = useState<'github' | 'enterprise'>('github');
  const [copilotEnterpriseInput, setCopilotEnterpriseInput] = useState('');
  const copilotDomainFieldId = useId();
  const manualContextFieldId = useId();
  const copilotSetup = sel?.kind === 'oauth' && !!sel.provider.auth.oauth && providerOAuthContract(sel.provider.auth.oauth) === 'copilot'
    && presets.some(p => p.id === sel.provider.id && providerPresetOAuth(p.id));
  const copilotEnterpriseDomain = copilotSetup && copilotHost === 'enterprise'
    ? normalizeGitHubEnterpriseDomain(copilotEnterpriseInput) : undefined;
  const copilotEnterpriseMissing = copilotSetup && copilotHost === 'enterprise' && !copilotEnterpriseDomain;
  const genericOAuthProviderId =
    sel?.kind === 'oauth' && (sel.provider.auth.oauth || sel.provider.id === PI_GOOGLE_AI_ULTRA_PROVIDER) ? sel.provider.id : null;
  const genericDeviceFlow =
    sel?.kind === 'oauth' && sel.provider.auth.oauth?.flow === 'device-code';
  const accountLoginRef = useRef<{ providerId: string; ownerId: string } | null>(null);
  const {
    deviceCode: genericDeviceCode,
    browserUrl,
    clearDeviceCode: clearGenericDeviceCode,
    beginOwnedLogin: beginGenericOwnedLogin,
    cancelOwnedLogin: cancelGenericOwnedLogin,
  } = useProviderOAuthDeviceCode(setupSource ? null : genericOAuthProviderId, {
    observeProgress: !setupSource && (genericDeviceFlow || (sel?.kind === 'oauth' && ['openai', 'xai', PI_GOOGLE_AI_ULTRA_PROVIDER].includes(sel.provider.id))),
    browserLoginRef: accountLoginRef,
  });
  const [step, setStep] = useState<1 | 2 | 3>(entryProvider || detected || directGoogleGeminiEntry ? 2 : 1);
  const [fetchState, setFetchState] = useState<
    | { status: 'idle' }
    | { status: 'fetching' }
    | { status: 'done'; failed: boolean; empty: boolean }
  >({ status: 'idle' });
  const [manualModelIds, setManualModelIds] = useState<Partial<Record<AgentKind, string>>>({});
  const [manualContextWindows, setManualContextWindows] = useState<Partial<Record<AgentKind, string>>>({});
  const [manualContextErrors, setManualContextErrors] = useState<Partial<Record<AgentKind, string>>>({});
  const [localProbe, setLocalProbe] = useState<{
    ready: boolean;
    appInstalled: boolean;
    modelCount: number;
    memoryGb: number;
    detectedLocalPresetIds: string[];
  }>({
    ready: false,
    appInstalled: false,
    modelCount: 0,
    memoryGb: 0,
    detectedLocalPresetIds: [],
  });
  const [cliDetections, setCliDetections] = useState<LocalCliDetection[]>([]);
  const [picks, setPicks] = useState<
    Map<
      string,
      {
        name: string;
        checked: boolean;
        recommended: boolean;
        explicitSelection?: boolean;
        speechReference?: boolean;
        manualSpeech?: boolean;
        realtime?: boolean;
        realtimeReference?: boolean;
        agents: AgentKind[];
        contextWindows?: Partial<Record<AgentKind, number>>;
        manualContextWindows?: Partial<Record<AgentKind, number>>;
        discoveredCosts?: Partial<Record<AgentKind, import("@cindy/model-providers").ModelCost>>;
        discoveredSources?: Partial<Record<AgentKind, import('@cindy/model-providers').DiscoveredModelSource>>;
        discoverySnapshotIds?: Partial<Record<AgentKind, string>>;
        opaqueModelIds?: Partial<Record<AgentKind, true>>;
        discoveredMetadata?: Partial<
          Record<AgentKind, import('@cindy/model-providers').ModelMetadata>
        >;
        routes?: Partial<Record<AgentKind, ProviderModelRouteConfig>>;
        interfaceIds?: Partial<Record<AgentKind, string>>;
      }
    >
  >(new Map());

  const [modelRegistry, setModelRegistry] = useState<ModelRegistry>();
  const manualModelAcceptsContextWindow = useCallback(
    (agent: AgentKind, id: string): boolean => {
      const existing = picks.get(id);
      const presetModel = sel?.kind === 'preset'
        ? sel.preset.runtimes[agent]?.models.find(model => model.id === id)
        : undefined;
      const detectedModel = detected?.config.runtimes[agent]?.models.find(model => model.id === id);
      const catalogModel = detected?.catalog?.models?.find(model => model.id === id);
      const mode = existing?.discoveredMetadata?.[agent]?.mode
        ?? presetModel?.mode
        ?? detectedModel?.mode
        ?? detectedModel?.discoveredMetadata?.mode
        ?? catalogModel?.discoveredMetadata?.mode;
      return acceptsManualContextWindow(id, mode, modelRegistry);
    },
    [picks, sel, detected, modelRegistry],
  );

  useEffect(() => {
    let cancelled = false;
    void api
      .listProviderPresets()
      .then((r) => {
        if (!cancelled) {
          setModelRegistry(r.modelRegistry);
          setPresets(withSpeechApiPresets(r.presets));
          setPresetsLoadState('ready');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setModelRegistry(BUNDLED_CATALOG.modelRegistry);
          setPresets(withSpeechApiPresets(BUNDLED_CATALOG.presets ?? []));
          setPresetsLoadState('failed');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!api.localRuntimes) {
      setLocalProbe((current) => ({ ...current, ready: true }));
      return;
    }
    void window.electronAPI.maker
      .localModelList()
      .then((result) => {
        if (cancelled) return;
        setLocalProbe({
          ready: true,
          appInstalled: result.status.appInstalled,
          modelCount: result.models.length,
          memoryGb: result.memoryGb ?? 0,
          detectedLocalPresetIds: result.detectedLocalPresetIds ?? [],
        });
      })
      .catch(() => {
        if (!cancelled) setLocalProbe((current) => ({ ...current, ready: true }));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api
      .scanLocalCli()
      .then((result) => {
        if (!cancelled) setCliDetections(result.detections);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const oauthChoices = useMemo(
    () =>
      providers.filter(isWizardOAuthChoice),
    [providers],
  );
  const builtinApiKeyChoices = useMemo(
    () =>
      providers.filter(p => isWizardApiKeyChoice(p) &&
        (p.id !== 'gemini' || !presets.some(preset => preset.id === GEMINI_API_PRESET_ID))),
    [providers, presets],
  );
  const sortedPresets = useMemo(
    () => sortPresetsForRegion(presets, CURRENT_CINDY_REGION),
    [presets],
  );
  const q = query.trim().toLowerCase();
  const activePluginStep = pluginStep && isDataOwnerGenerationCurrent(pluginStep.owner) ? pluginStep : undefined;
  const officialPlugins = useOfficialModelPlugins(step === 1 && !activePluginStep && !!showOfficialModelPlugins, i18n.language);
  const knownAntigravityPlugin = useMemo(
    () => officialPlugins.items.find(item => isAntigravityPluginId(item.ghostId) || isAntigravityPluginName(item.name)),
    [officialPlugins.items],
  );
  const googleGeminiSearchHaystack = `${GOOGLE_GEMINI_SUBSCRIPTION_NAME} google ai ultra pro credits antigravity agy ${t('settings.providers.wizard.metaOAuthOrApi')} ${t('settings.providers.wizard.metaOAuth')}`.toLowerCase();
  const showGoogleGeminiSubscription = supportsGoogleGeminiSubscription
    && (!q || q.split(/\s+/).every(token => googleGeminiSearchHaystack.includes(token)));
  const matchingPlugins = officialPlugins.items.filter(item => {
    if (supportsGoogleGeminiSubscription && (isAntigravityPluginId(item.ghostId) || isAntigravityPluginName(item.name))) {
      return false;
    }
    return !q || [item.name, item.ghostId, item.description].some(value => value?.toLowerCase().includes(q));
  });
  const filteredOauth = q
    ? oauthChoices.filter(p => p.name.toLowerCase().includes(q)
      || (p.id === PI_GOOGLE_AI_ULTRA_PROVIDER && (p.models.pi ?? []).some(model => model.name.toLowerCase().includes(q))))
    : oauthChoices;
  const isLocalPresetId = (id: string) =>
    (LOCAL_CONNECT_PRESET_IDS as readonly string[]).includes(id) ||
    (LOCAL_ADVANCED_PRESET_IDS as readonly string[]).includes(id);
  const filteredPresets = (
    q
      ? sortedPresets.filter(
          (p) =>
            presetDisplayName(p, i18n.language).toLowerCase().includes(q) ||
            p.name.toLowerCase().includes(q) ||
            (p.nameEn?.toLowerCase().includes(q) ?? false) ||
            (p.nameZhTW?.toLowerCase().includes(q) ?? false),
        )
      : sortedPresets
  ).filter((p) => !isLocalPresetId(p.id));
  const localConnectPresets = sortedPresets.filter((p) =>
    (LOCAL_CONNECT_PRESET_IDS as readonly string[]).includes(p.id),
  );
  const localAdvancedPresets = sortedPresets.filter((p) =>
    (LOCAL_ADVANCED_PRESET_IDS as readonly string[]).includes(p.id),
  );
  const filteredLocalConnect = q
    ? localConnectPresets.filter((p) => p.name.toLowerCase().includes(q))
    : localConnectPresets;
  const filteredLocalAdvanced = q
    ? localAdvancedPresets.filter((p) => p.name.toLowerCase().includes(q))
    : localAdvancedPresets;
  const filteredLocalPresets = [...filteredLocalConnect, ...filteredLocalAdvanced];

  const ollamaAlreadyAdded = providers.some((p) => p.id === MANAGED_OLLAMA_PROVIDER_ID);
  const oauthChoiceIds = new Set(oauthChoices.map((p) => p.id));
  const connectedProviderIds = providers.filter((p) => p.connected).map((p) => p.id);
  const cliCandidates = cliDetections
    .filter((detection) => detection.installed && oauthChoiceIds.has(detection.providerId))
    .map((detection) => ({
      providerId: detection.providerId,
      loggedIn: detection.loggedIn,
      cli: detection.cli,
    }));
  const recommendations = localProbe.ready
    ? pickWizardRecommend({
        ollamaAlreadyAdded,
        ollamaAppInstalled: localProbe.appInstalled,
        installedLocalModelCount: localProbe.modelCount,
        memoryGb: localProbe.memoryGb,
        connectedProviderIds,
        cliCandidates,
        fallbackOauthProviderId: oauthChoices[0]?.id ?? null,
      }).filter((item) => api.localRuntimes || item.kind !== 'ollama')
    : [];
  const recommendedOauthIds = new Set(
    recommendations
      .filter((item): item is Extract<WizardRecommend, { kind: 'oauth' }> => item.kind === 'oauth')
      .map((item) => item.providerId),
  );
  const recommendsOllama = recommendations.some((item) => item.kind === 'ollama');
  const ollamaMatchesQuery =
    !q || t('settings.providers.local.title').toLowerCase().includes(q) || 'ollama'.includes(q);
  const showOllamaInList =
    api.localRuntimes &&
    !ollamaAlreadyAdded &&
    ollamaMatchesQuery &&
    (Boolean(q) || (localProbe.ready && !recommendsOllama));
  const showLlamaCppInList = api.localRuntimes && (!q || 'llama.cpp'.includes(q)) && !providers.some(p => p.id === MANAGED_LLAMACPP_PROVIDER_ID);
  const listedOauth = q
    ? filteredOauth
    : filteredOauth.filter((p) => !recommendedOauthIds.has(p.id));
  const detectedLocalPresets = filteredLocalPresets.filter((preset) =>
    localProbe.detectedLocalPresetIds.includes(preset.id),
  );
  const undetectedLocalPresets = filteredLocalPresets.filter((preset) => {
    if (localProbe.detectedLocalPresetIds.includes(preset.id)) return false;
    if (preset.id === 'lmstudio' && providers.some((p) => p.id === MANAGED_LMSTUDIO_PROVIDER_ID)) {
      return false;
    }
    return true;
  });
  const listedLocalPresets = q ? filteredLocalPresets : undetectedLocalPresets;

  const fetchSeqRef = useRef(0);

  useEffect(() => () => {
    oauthAttemptRef.current += 1;
    if (savingRef.current) return;
    const draft = oauthDraftRef.current;
    oauthDraftRef.current = null;
    if (draft) void api.deleteCustomProvider(draft.id).catch(() => undefined);
  }, []);

  const pickOauth = useCallback((provider: ProviderView) => {
    if (savingRef.current) return;
    consumePresetEntry();
    const draft = oauthDraftRef.current;
    oauthDraftRef.current = null;
    if (draft) void api.deleteCustomProvider(draft.id).catch(() => undefined);
    fetchSeqRef.current += 1;
    setManualModelIds({});
    setManualContextWindows({});
    setManualContextErrors({});
    setSel({ kind: 'oauth', provider });
    setCopilotHost('github');
    setCopilotEnterpriseInput('');
    setApiKey('');
    setStep(2);
  }, [consumePresetEntry]);
  const pickGoogleGeminiSubscription = useCallback((initialMode: GoogleSubscriptionPathMode = 'antigravity') => {
    if (savingRef.current) return;
    consumePresetEntry();
    const draft = oauthDraftRef.current;
    oauthDraftRef.current = null;
    if (draft) void api.deleteCustomProvider(draft.id).catch(() => undefined);
    fetchSeqRef.current += 1;
    setManualModelIds({});
    setManualContextWindows({});
    setManualContextErrors({});
    setSel({
      kind: 'google-gemini-subscription',
      owner: getDataOwnerGeneration(),
      knownPlugin: knownAntigravityPlugin,
      initialMode,
    });
    setApiKey('');
    setStep(2);
  }, [consumePresetEntry, knownAntigravityPlugin]);
  const pickBuiltinApiKey = useCallback((provider: ProviderView) => {
    if (savingRef.current) return;
    consumePresetEntry();
    const draft = oauthDraftRef.current;
    oauthDraftRef.current = null;
    if (draft) void api.deleteCustomProvider(draft.id).catch(() => undefined);
    fetchSeqRef.current += 1;
    setManualModelIds({});
    setManualContextWindows({});
    setManualContextErrors({});
    setSel({ kind: 'builtinApiKey', provider });
    setApiKey('');
    setStep(2);
  }, [consumePresetEntry]);
  const connectLlamaCpp = useCallback(async () => {
    if (savingRef.current) return;
    consumePresetEntry();
    if (providers.some(p => p.id === MANAGED_LLAMACPP_PROVIDER_ID)) {
      onDone(MANAGED_LLAMACPP_PROVIDER_ID);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await window.electronAPI.maker.llamaCppEnsure();
      await onDone(MANAGED_LLAMACPP_PROVIDER_ID);
    } catch {
      toast.error(t('settings.providers.llamacpp.failed'));
      if (entry?.kind === 'llamacpp') onEntryUnavailable?.('connection-failed');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [onDone, providers, t, entry, onEntryUnavailable, consumePresetEntry]);

  const pickPreset = useCallback(
    (preset: ProviderPreset, useApiKey = false, fromGoogleSubscription = false) => {
      if (savingRef.current) return;
      consumePresetEntry();
      const oauth = providerPresetOAuth(preset.id);
      if (oauth && !useApiKey) {
        pickOauth({ ...buildUserProvider({
          id: preset.id, name: preset.name,
          auth: { method: 'oauth', oauth },
          runtimes: providerPresetOAuthRuntimes(preset),
        }), connected: false } as ProviderView);
        return;
      }
      const draft = oauthDraftRef.current;
      oauthDraftRef.current = null;
      if (draft) void api.deleteCustomProvider(draft.id).catch(() => undefined);
      if (
        preset.id === 'lmstudio' &&
        providers.some((p) => p.id === MANAGED_LMSTUDIO_PROVIDER_ID)
      ) {
        onDone(MANAGED_LMSTUDIO_PROVIDER_ID);
        return;
      }
      fetchSeqRef.current += 1;
      setManualModelIds({});
      setManualContextWindows({});
      setManualContextErrors({});
      setSel({ kind: 'preset', preset, ...(fromGoogleSubscription ? { fromGoogleSubscription: true } : {}) });
      setName(presetDisplayName(preset, i18n.language));
      setApiKey('');
      setPresetBaseUrls({});
      setStep(2);
    },
    [i18n.language, onDone, providers, pickOauth, consumePresetEntry],
  );

  const connectOllama = useCallback(async () => {
    if (savingRef.current) return;
    consumePresetEntry();
    savingRef.current = true;
    setSaving(true);
    try {
      let status = await window.electronAPI.maker.localModelStatus();
      if (status.kind === 'stopped' && status.appInstalled) {
        status = await window.electronAPI.maker.localModelStart();
      }
      if (status.kind === 'absent') {
        setOllamaCanInstall(
          offersManagedOllamaInstall(window.electronAPI.platform, status.canInstallRuntime),
        );
        setSel({ kind: 'ollama-onboarding' });
        setStep(2);
        return;
      }
      if (status.kind === 'port-conflict') {
        toast.error(t('settings.providers.local.conflict'));
        if (entry?.kind === 'ollama') onEntryUnavailable?.('connection-failed');
        return;
      }
      if (status.kind !== 'ready') {
        toast.error(t(`settings.providers.local.status.${status.kind}`));
        if (entry?.kind === 'ollama') onEntryUnavailable?.('connection-failed');
        return;
      }
      await window.electronAPI.maker.localModelEnsure();
      await onDone(MANAGED_OLLAMA_PROVIDER_ID);
    } catch (error) {
      const code = extractIpcError(error)?.code;
      toast.error(
        code === 'PRECONDITION_FAILED'
          ? t('settings.providers.local.notReady')
          : t('settings.providers.local.connectFailed'),
      );
      if (entry?.kind === 'ollama') onEntryUnavailable?.('connection-failed');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [onDone, t, entry, onEntryUnavailable, consumePresetEntry]);

  useEffect(() => {
    if (entry?.kind === 'builtin' && !providers.some(p => p.id === entry.providerId)) onEntryUnavailable?.();
    if (entry?.kind === 'google-gemini-subscription' && !supportsGoogleGeminiSubscription) onEntryUnavailable?.();
  }, [entry, providers, supportsGoogleGeminiSubscription, onEntryUnavailable]);

  const llamaCppEntryConsumed = useRef(false);
  useEffect(() => {
    if (entry?.kind !== 'llamacpp' || llamaCppEntryConsumed.current) return;
    llamaCppEntryConsumed.current = true;
    void connectLlamaCpp();
  }, [entry, connectLlamaCpp]);

  const ollamaEntryConsumed = useRef(false);
  useEffect(() => {
    if (entry?.kind !== 'ollama' || ollamaEntryConsumed.current) return;
    ollamaEntryConsumed.current = true;
    void connectOllama();
  }, [entry, connectOllama]);

  useEffect(() => {
    if (entry?.kind !== 'preset' || presetEntryConsumedRef.current === entry.presetId) return;
    if (presetsLoadState === 'loading') return;
    presetEntryConsumedRef.current = entry.presetId;
    const preset = presets.find((p) => p.id === entry.presetId) ?? [...Object.values(OFFICIAL_API_PRESETS), ...SPEECH_API_PRESETS].find(p => p.id === entry.presetId);
    if (preset) pickPreset(preset, entry.speechOnly === true);
    else onEntryUnavailable?.();
  }, [entry, presets, presetsLoadState, pickPreset, onEntryUnavailable]);

  const localLoginRef = useRef<{ cancel: () => void } | null>(null);
  const pendingOAuthRef = useRef<{ brand: string; domain?: string; id: string; created: boolean; owner: ReturnType<typeof getDataOwnerGeneration>; scope?: string } | null>(null);
  const pendingCreateRef = useRef<{ id: string; owner: ReturnType<typeof getDataOwnerGeneration>; scope?: string } | null>(null);
  const pendingOAuthResetRef = useRef(0);
  useEffect(() => {
    pendingOAuthResetRef.current += 1;
    pendingOAuthRef.current = null;
    pendingCreateRef.current = null;
  }, [sel, setupSource?.scopeKey]);
  const sourceAccountLogin = async (kind: 'claude' | 'codex') => {
    setLoggingIn(true);
    const login = { cancel: () => setupSource?.cancelLocalAccountLogin?.() };
    localLoginRef.current = login;
    try {
      const result = await setupSource!.localAccountLogin!(kind);
      if (localLoginRef.current !== login) return;
      if (result.ok) onDone(kind === 'claude' ? 'anthropic' : 'openai');
      else if (result.reason !== 'login_cancelled')
        toast.error(t(kind === 'claude' ? 'settings.connections.claude.toast.loginFailed' : 'settings.providers.openai.localUnavailable'));
    } catch (error) {
      if (localLoginRef.current === login && !isCloudSetupUnknownError(error))
        toast.error(t(kind === 'claude' ? 'settings.connections.claude.toast.loginFailed' : 'settings.providers.openai.localUnavailable'));
    } finally {
      if (localLoginRef.current === login) {
        localLoginRef.current = null;
        setLoggingIn(false);
      }
    }
  };
  useEffect(() => () => {
    const localLogin = localLoginRef.current;
    localLoginRef.current = null;
    localLogin?.cancel();
    const login = accountLoginRef.current;
    accountLoginRef.current = null;
    if (login) void api.providerOAuthCancel(login.providerId, { ownerId: login.ownerId, releaseOwner: true });
  }, []);

  const connectSubscription = useCallback(async (choice: SubscriptionSignInTarget) => {
    const providerId = sel?.kind === 'oauth' ? sel.provider.id : undefined;
    if (!isSubscriptionProvider(providerId) || localLoginRef.current) return;
    if (setupSource?.localAccountLogin) return void sourceAccountLogin(providerId === 'anthropic' ? 'claude' : 'codex');
    setLoggingIn(true);
    const loginKey = crypto.randomUUID();
    const login = { cancel: () => { void window.electronAPI.subscriptionAccounts.command({ action: 'cancel', providerId, loginKey }).catch(() => {}); } };
    localLoginRef.current = login;
    try {
      const builtin = builtinChoice(choice, providerId);
      const view = await window.electronAPI.subscriptionAccounts.command(
        builtin
          ? { action: 'connect', providerId, target: choice.target, loginKey }
          : choice.target === 'new' && choice.into !== null
            ? { action: 'add', providerId: choice.into, loginKey }
            : { action: 'create', providerId, loginKey },
      );
      if (localLoginRef.current !== login) return;
      toast.success(t('settings.providers.wizard.authorizedToast', { name: sel?.kind === 'oauth' ? sel.provider.name : providerId }));
      onDone(builtin ? providerId : view.providerId || providerId);
    } catch (error) {
      const key = subscriptionAccountErrorKey(error);
      if (localLoginRef.current === login && key)
        toast.error(t(
          extractIpcError(error)?.code === 'INVALID_PARAMS' && !builtinChoice(choice, providerId)
            ? 'subscriptionAccounts.placement.needsUpdate'
            : key,
        ));
    } finally {
      if (localLoginRef.current === login) {
        localLoginRef.current = null;
        setLoggingIn(false);
      }
    }
  }, [sel, onDone, t]);

  const handleAuthorize = useCallback(
    async (method: 'browser' | 'device' | 'local' = 'browser') => {
      const selected = sel?.kind === 'oauth' ? sel.provider : undefined;
      if (!selected || (method === 'local' && (setupSource || selected.id !== PI_GOOGLE_AI_ULTRA_PROVIDER))) return;
      const attempt = ++oauthAttemptRef.current;
      const pendingResetAtStart = pendingOAuthResetRef.current;
      let id = selected.id;
      const preset = presets.find(p => p.id === id && providerPresetOAuth(p.id));
      if (copilotEnterpriseMissing) return;
      const enterpriseDomain = preset ? copilotEnterpriseDomain : undefined;
      clearGenericDeviceCode();
      setLoggingIn(true);
      setXaiDeviceLogin(selected.id === 'xai' && method === 'device');
      let failureReason: string | undefined;
      let keepEntry = false;
      let reusedEntry = false;
      let signedIn: typeof pendingOAuthRef.current = null;
      try {
        let ok = false;
        if (id === 'openai' || id === 'anthropic' || id === 'xai' || preset) {
          const brand = id;
          const native = brand === 'openai' ? 'codex' as const : brand === 'anthropic' ? 'claude' as const : 'xai' as const;
          const savedOAuth = pendingOAuthRef.current;
          const reused = savedOAuth && savedOAuth.brand === brand && savedOAuth.domain === enterpriseDomain
            && isDataOwnerGenerationCurrent(savedOAuth.owner) && savedOAuth.scope === setupSource?.scopeKey
            ? savedOAuth
            : null;
          reusedEntry = reused !== null;
          id = reused?.id ?? `${brand}-${crypto.randomUUID().slice(0, 8)}`;
          const login = { providerId: id, ownerId: crypto.randomUUID() };
          accountLoginRef.current = login;
          let created = reused !== null && (reused.created || providers.some((p) => p.id === reused.id));
          let outcomeUnknown = false;
          try {
            if (!created) {
              await api.createCustomProvider({ id, name: enterpriseDomain ? `${selected.name} (${enterpriseDomain})` : selected.name,
                auth: enterpriseDomain ? { method: 'oauth', oauth: githubCopilotOAuth(enterpriseDomain) }
                  : preset ? { method: 'oauth', oauth: providerPresetOAuth(preset.id)! } : { method: 'oauth', native },
                runtimes: preset ? enterpriseDomain ? githubCopilotEnterpriseRuntimes(providerPresetOAuthRuntimes(preset), enterpriseDomain)
                  : providerPresetOAuthRuntimes(preset) : brand === 'anthropic'
                  ? { 'claude-code': { baseUrl: 'https://api.anthropic.com', wireProtocol: 'anthropic-messages', models: [] } }
                  : { codex: { baseUrl: brand === 'openai' ? 'https://chatgpt.com/backend-api/codex' : 'https://api.x.ai/v1', wireProtocol: 'openai-responses', models: [] } },
              }, {});
              created = true;
            }
            if (accountLoginRef.current !== login) return;
            const result = await api.providerOAuthLogin(id, {
              ownerId: login.ownerId,
              ...(brand === 'xai' ? { method } : {}),
            });
            if (accountLoginRef.current !== login || result.reason === 'login_cancelled') return;
            failureReason = result.reason;
            ok = result.ok;
          } catch (error) {
            if (isCloudSetupUnknownError(error) && accountLoginRef.current === login) {
              outcomeUnknown = true;
              pendingOAuthRef.current = { brand, domain: enterpriseDomain, id, created, owner: getDataOwnerGeneration(), scope: setupSource?.scopeKey };
            }
            throw error;
          } finally {
            if (accountLoginRef.current === login) {
              accountLoginRef.current = null;
              clearGenericDeviceCode();
            }
            if (created && !ok && !outcomeUnknown) {
              if (pendingOAuthRef.current?.id === id) pendingOAuthRef.current = null;
              keepEntry = reused !== null && await api.readProvider(id).then((view) => view?.connected === true, () => true);
              if (!keepEntry) await api.deleteCustomProvider(id);
              else if (pendingResetAtStart === pendingOAuthResetRef.current)
                pendingOAuthRef.current ??= reused && { ...reused, created: true };
            }
          }
          if (ok) {
            if (preset) signedIn = { brand, domain: enterpriseDomain, id, created: true, owner: getDataOwnerGeneration(), scope: setupSource?.scopeKey };
            pendingOAuthRef.current = reusedEntry ? signedIn : null;
          }
        } else {
          const ownedLogin = beginGenericOwnedLogin();
          try {
            const r = await api.providerOAuthLogin(id, {
              ownerId: ownedLogin.ownerId,
              ...(method === 'local' ? { method } : {}),
            });
            if (oauthAttemptRef.current !== attempt) return;
            ok = r.ok;
            failureReason = r.reason;
            if (r.reason === 'pi_local_login_unavailable') {
              setCliDetections(previous => previous.filter(item => item.cli !== 'pi-cli'));
            }
            if (!r.ok && r.reason === 'login_cancelled') return;
          } finally {
            ownedLogin.finish();
          }
        }
        if (ok && preset) {
          const connected = await api.readProvider(id);
          if (oauthAttemptRef.current !== attempt) {
            if (!reusedEntry) await api.deleteCustomProvider(id);
            else if (pendingResetAtStart === pendingOAuthResetRef.current) pendingOAuthRef.current ??= signedIn;
            return;
          }
          if (!connected) { signedIn = null; await api.deleteCustomProvider(id); throw new Error('provider_not_found_after_login'); }
          const config = providerViewToCustomProviderConfig(connected);
          oauthDraftRef.current = config;
          const choices: typeof picks = new Map();
          const recommendedIds = new Set(Object.values(preset.runtimes).flatMap(rt =>
            rt?.models.filter(m => m.defaultEnabled !== false).map(m => m.id) ?? []));
          for (const agent of connected.agents) for (const model of connected.models[agent] ?? []) {
            const recommended = recommendedIds.has(model.id);
            const existing = choices.get(model.id);
            choices.set(model.id, { name: model.name, checked: recommended, recommended,
              agents: [...(existing?.agents ?? []), agent],
              discoveredMetadata: { ...existing?.discoveredMetadata, [agent]: model.discoveredMetadata },
              discoveredSources: { ...existing?.discoveredSources, [agent]: model.discoveredSource },
              discoverySnapshotIds: { ...existing?.discoverySnapshotIds, [agent]: model.discoveredSource?.snapshotId },
              opaqueModelIds: { ...existing?.opaqueModelIds, [agent]: model.opaqueModelId },
              discoveredCosts: { ...existing?.discoveredCosts,
                [agent]: model.userModelConfig?.discoveredCost ?? model.discoveredCost },
            });
          }
          setSel({ kind: 'preset', preset: { ...preset, runtimes: config.runtimes }, recommendationPreset: preset });
          setName(config.name);
          setPresetBaseUrls(Object.fromEntries(Object.entries(config.runtimes).map(([a, rt]) => [a, rt!.baseUrl])));
          setPicks(choices);
          setFetchState({ status: 'done', failed: false, empty: choices.size === 0 });
          setStep(3);
          return;
        }
        if (ok) {
          toast.success(
            t('settings.providers.wizard.authorizedToast', { name: selected.name }),
          );
          onDone(id);
        } else {
          toast.error(failureReason === 'copilot_not_entitled'
            ? t('settings.providers.wizard.copilot.notEntitled')
            : failureReason === 'pi_local_login_unavailable'
              ? t('settings.providers.localAccount.piUnavailable')
              : t('settings.providers.wizard.authorizeFailed', { name: selected.name }));
        }
      } catch (error) {
        if (signedIn && !reusedEntry && oauthAttemptRef.current !== attempt) {
          await api.deleteCustomProvider(id).catch(() => undefined);
          return;
        }
        const keep = keepEntry || signedIn !== null;
        if (signedIn && pendingResetAtStart === pendingOAuthResetRef.current) pendingOAuthRef.current ??= signedIn;
        if (!isCloudSetupUnknownError(error)) {
          if (!keep && pendingOAuthRef.current?.id === id) pendingOAuthRef.current = null;
          if (preset && id !== preset.id && !oauthDraftRef.current && !keep) await api.deleteCustomProvider(id).catch(() => undefined);
          toast.error(t('settings.providers.wizard.authorizeFailed', { name: selected.name }));
        }
      } finally {
        if (oauthAttemptRef.current === attempt && !accountLoginRef.current && !localLoginRef.current) {
          setLoggingIn(false);
          setXaiDeviceLogin(false);
        }
      }
    },
    [sel, presets, providers, copilotEnterpriseMissing, copilotEnterpriseDomain, clearGenericDeviceCode, beginGenericOwnedLogin, onDone, setupSource, t],
  );

  const cancelAuthorize = useCallback(() => {
    oauthAttemptRef.current += 1;
    const localLogin = localLoginRef.current;
    localLoginRef.current = null;
    localLogin?.cancel();
    if (!sel || sel.kind !== 'oauth') return;
    if (accountLoginRef.current) {
      const login = accountLoginRef.current;
      accountLoginRef.current = null;
      if (login) void api.providerOAuthCancel(login.providerId, { ownerId: login.ownerId, releaseOwner: true });
    }
    else cancelGenericOwnedLogin();
    clearGenericDeviceCode();
    setLoggingIn(false);
    setXaiDeviceLogin(false);
  }, [sel, clearGenericDeviceCode, cancelGenericOwnedLogin]);

  const handleClose = useCallback(() => {
    if (savingRef.current) return;
    if (loggingIn) cancelAuthorize();
    onClose();
  }, [loggingIn, cancelAuthorize, onClose]);

  const startFetch = useCallback(async () => {
    if (presetsLoadState === 'loading' || !sel || sel.kind !== 'preset') return;
    const preset = sel.preset;
    const agents = configuredPresetAgents(preset);
    const editableBaseUrlsValid = agents.every((agent) => {
      const rt = preset.runtimes[agent];
      return (
        !rt?.baseUrlEditable ||
        isValidEditablePresetBaseUrl(presetRuntimeBaseUrl(preset, agent, presetBaseUrls), rt.baseUrl)
      );
    });
    if (!editableBaseUrlsValid) return;
    const initial: typeof picks = new Map();

    for (const agent of agents) {
      for (const m of preset.runtimes[agent]?.models ?? []) {
        if (isRealtimeModel(m, modelRegistry)) continue;
        const existing = initial.get(m.id);
        if (existing) {
          if (!existing.agents.includes(agent)) existing.agents.push(agent);
          if (m.defaultEnabled !== false) {
            existing.checked = true;
            existing.recommended = true;
          }
          if (m.route && !existing.routes?.[agent]) {
            existing.routes = { ...existing.routes, [agent]: m.route };
          }
          existing.discoveredSources = { ...existing.discoveredSources, [agent]: m.discoveredSource };
          existing.discoverySnapshotIds = { ...existing.discoverySnapshotIds, [agent]: m.discoverySnapshotId };
          existing.opaqueModelIds = { ...existing.opaqueModelIds, [agent]: m.opaqueModelId };
        } else {
          initial.set(m.id, {
            name: m.name,
            checked: m.defaultEnabled !== false,
            recommended: m.defaultEnabled !== false,
            agents: [agent],
            discoveredSources: { [agent]: m.discoveredSource },
            discoverySnapshotIds: { [agent]: m.discoverySnapshotId },
            opaqueModelIds: { [agent]: m.opaqueModelId },
            ...(m.route ? { routes: { [agent]: m.route } } : {}),
          });
        }
      }
    }
    for (const agent of agents) {
      const runtime = preset.runtimes[agent]!;
      if (runtime.requestPath) continue;
      const baseUrl = presetRuntimeBaseUrl(preset, agent, presetBaseUrls);
      for (const model of presetSupplementalModels(preset, agent, modelRegistry, baseUrl)) {
        if (isRealtimeModel(model, modelRegistry)) continue;
        const existing = initial.get(model.id);
        if (existing) {
          if (!existing.agents.includes(agent)) existing.agents.push(agent);
        } else {
          initial.set(model.id, { name: model.name, checked: false, recommended: false, agents: [agent] });
        }
        const candidate = initial.get(model.id)!;
        if (model.route) candidate.routes = { ...candidate.routes, [agent]: model.route };
        if (model.interfaceId) candidate.interfaceIds = { ...candidate.interfaceIds, [agent]: model.interfaceId };
      }
    }
    const speechTarget = !oauthDraftRef.current && speechSetupTarget(Object.fromEntries(
      agents.map(agent => [agent, { ...preset.runtimes[agent]!, baseUrl: presetRuntimeBaseUrl(preset, agent, presetBaseUrls) }]),
    ));
    if (speechTarget) {
      if (entry?.kind === 'preset' && entry.speechOnly) {
        for (const value of initial.values()) value.checked = false;
      }
      const targetBaseUrl = presetRuntimeBaseUrl(preset, speechTarget.agent, presetBaseUrls);
      for (const model of speechReferenceModels(targetBaseUrl)) {
        if (initial.has(model.id)) continue;
        initial.set(model.id, { name: model.name, checked: model.defaultEnabled !== false,
          recommended: model.defaultEnabled !== false, agents: [speechTarget.agent], speechReference: true });
      }
      for (const model of realtimeReferenceModels(targetBaseUrl)) {
        if (initial.has(model.id)) continue;
        initial.set(model.id, { name: model.name, checked: false,
          recommended: false, agents: [speechTarget.agent], realtimeReference: true });
      }
    }
    if (detected) {
      const selectedIds = new Set(agents.flatMap(agent => detected.config.runtimes[agent]?.models.map(m => m.id) ?? []));
      for (const [id, value] of initial) initial.set(id, { ...value, checked: selectedIds.has(id), recommended: false });
      for (const agent of agents) for (const m of detected.config.runtimes[agent]?.models ?? []) {
        const existing = initial.get(m.id);
        initial.set(m.id, { ...existing, name: m.name, checked: true, recommended: false,
          agents: [...new Set([...(existing?.agents ?? []), agent])],
          discoveredMetadata: { ...existing?.discoveredMetadata, [agent]: m.discoveredMetadata },
          discoveredSources: { ...existing?.discoveredSources, [agent]: m.discoveredSource },
          discoverySnapshotIds: { ...existing?.discoverySnapshotIds, [agent]: m.discoverySnapshotId },
          opaqueModelIds: { ...existing?.opaqueModelIds, [agent]: m.opaqueModelId },
          ...(m.discoveredCost ? { discoveredCosts: { ...existing?.discoveredCosts, [agent]: m.discoveredCost } } : {}),
          ...(m.route ? { routes: { ...existing?.routes, [agent]: m.route } } : {}),
        });
      }
    }
    setPicks(previous => detected && previous.size ? previous : initial);
    setStep(3);
    setFetchState({ status: 'fetching' });
    const seq = ++fetchSeqRef.current;
    const discoveryAgentsByUrl = new Map<string, AgentKind[]>();
    for (const agent of agents) {
      const modelsUrl = preset.runtimes[agent]?.modelsUrl;
      if (!modelsUrl) continue;
      discoveryAgentsByUrl.set(modelsUrl, [...(discoveryAgentsByUrl.get(modelsUrl) ?? []), agent]);
    }
    const splitDiscoveryUrls = new Set(
      [...discoveryAgentsByUrl.entries()]
        .filter(([, owners]) => {
          if (owners.length < 2) return false;
          const modelSets = new Set(
            owners.map((agent) =>
              (preset.runtimes[agent]?.models ?? [])
                .map((model) => model.id)
                .sort()
                .join('\u0000'),
            ),
          );
          return modelSets.size > 1;
        })
        .map(([modelsUrl]) => modelsUrl),
    );
    const glmRefreshBatch = preset.id === 'zhipu-glm-cn' ? crypto.randomUUID() : undefined;
    const sharedProtocolUrls = new Set([...discoveryAgentsByUrl.entries()]
      .filter(([, owners]) => new Set(owners.map(agent => presetCandidateRoute(preset, agent).wireProtocol)).size > 1)
      .map(([url]) => url));
    const results = await Promise.all(
      agents.flatMap((agent) => {
        const originalRuntime = preset.runtimes[agent];
        const rt = originalRuntime ? bindProviderPresetRuntime(originalRuntime, presetRuntimeBaseUrl(preset, agent, presetBaseUrls)) : undefined;
        if (!rt) {
          return [];
        }
        const runtimeBaseUrl = preset.id === 'sub2api' ? rt.baseUrl : presetRuntimeBaseUrl(preset, agent, presetBaseUrls);
        const sources: {
          baseUrl: string;
          modelsUrl: string | null;
          wireProtocol?: ProviderModelRouteConfig['wireProtocol'];
          route?: ProviderModelRouteConfig;
        }[] = [
          {
            baseUrl: runtimeBaseUrl,
            modelsUrl: rt.modelsUrl ?? null,
            ...(rt.wireProtocol ? { wireProtocol: rt.wireProtocol } : {}),
          },
          ...(rt.modelDiscovery ?? [])
            .filter((source) => isDiscoverySourceValidForRuntime(agent, runtimeBaseUrl, source))
            .map((source) => ({
              baseUrl: source.baseUrl,
              modelsUrl: source.modelsUrl ?? null,
              wireProtocol: source.wireProtocol,
              route: {
                baseUrl: source.baseUrl,
                wireProtocol: source.wireProtocol,
                ...(source.requestPath ? { requestPath: source.requestPath } : {}),
              },
            })),
        ];
        return sources.map(async (source) => {
          try {
            const openHubsInventory = preset.id === 'openhubs' && !source.route
              && /^https:\/\/openhubs\.zhidemai\.com(?:\/v1)?\/?$/.test(source.baseUrl)
              && !!source.modelsUrl && isOpenHubsModelsUrl(source.modelsUrl);
            const glmProbe = !source.route && isGlmPresetRoute(source.baseUrl, preset.id);
            const reuseDetection = !glmProbe && detected?.catalog?.ok && agent === detected.agent
              && apiKey === detected.apiKey && source.baseUrl === detected.preset.runtimes[agent]?.baseUrl
              && !source.route && preset.id !== 'sub2api' && !source.modelsUrl?.includes('client_version=');
            const r = reuseDetection ? detected!.catalog! : await api.fetchProviderModels({
              ...(glmProbe ? { catalogPresetId: preset.id, refreshBatch: glmRefreshBatch }
                : preset.id === 'zhipu-coding-plan-cn' || preset.id === 'sub2api' ? { catalogPresetId: preset.id } : {}),
              ...(detected ? { redirect: 'error' as const } : {}),
              agent,
              baseUrl: source.baseUrl,
              authMethod: preset.authMethod ?? 'apiKey',
              modelsUrl: source.modelsUrl,
              ...(openHubsInventory ? { allowEmpty: true } : {}),
              apiKey: apiKey.trim() || null,
              ...(source.wireProtocol ? { wireProtocol: source.wireProtocol } : {}),
              ...(rt.headers ? { headers: rt.headers } : {}),
            });
            return {
              agent,
              modelsUrl: source.modelsUrl,
              completeInventory: openHubsInventory || (r.complete !== false && isOpenRouterApiBaseUrl(source.baseUrl)
                && (!source.modelsUrl || isOpenRouterModelsUrl(source.modelsUrl))),
              route: source.route,
              ok: !!(r.ok && r.models),
              models: r.models ?? [],
            };
          } catch {
            return {
              agent,
              modelsUrl: source.modelsUrl,
              completeInventory: false,
              route: source.route,
              ok: false,
              models: [] as import('@cindy/model-providers').DiscoveredModel[],
            };
          }
        });
      }),
    );
    for (const result of results) {
      if (result.ok || result.route) continue;
      const runtime = preset.runtimes[result.agent];
      const sibling = results.find(other => other.ok && !other.route && other.modelsUrl === result.modelsUrl
        && presetRuntimeBaseUrl(preset, other.agent, presetBaseUrls) === presetRuntimeBaseUrl(preset, result.agent, presetBaseUrls)
        && preset.runtimes[other.agent]?.wireProtocol === runtime?.wireProtocol
        && JSON.stringify(preset.runtimes[other.agent]?.headers ?? {}) === JSON.stringify(runtime?.headers ?? {}));
      if (sibling) { result.models = sibling.models; result.ok = true; }
    }
    if (seq !== fetchSeqRef.current) return;
    const defaultDiscoveredModels = new Set(
      results
        .filter((result) => !result.route)
        .flatMap((result) => result.models.map((model) => `${result.agent}\u0000${model.id}`)),
    );
    setPicks((prev) => {
      const next = new Map(prev);
      const complete = results.filter(result => result.ok && result.completeInventory);
      if (complete.length === results.length && results.length === agents.length) {
        const available = new Set(complete.flatMap(result => result.models.map(model => model.id)));
        const userModels = new Set(Object.values(detected?.config.runtimes ?? {}).flatMap(runtime => runtime?.models.map(model => model.id) ?? []));
        for (const [id] of next) if (!available.has(id) && !userModels.has(id)) next.delete(id);
      }
      const confirmedRoutes = new Set<string>();
      for (const { agent, models, modelsUrl, route } of results) {
        const preservePresetOwnership = !!modelsUrl && splitDiscoveryUrls.has(modelsUrl);
        const runtimeRoute = presetCandidateRoute(preset, agent, presetRuntimeBaseUrl(preset, agent, presetBaseUrls));
        const hasInterfaceProfiles = presetRouteHasInterfaceProfiles(preset, modelRegistry, runtimeRoute);
        for (const m of models) {
          const existing = next.get(m.id);
          const candidate: ProviderRuntimeModelConfig | undefined = isGlmPresetRoute(runtimeRoute.baseUrl, preset.id) && hasGlmFlashDiscovery(m)
            ? { id: m.id, name: m.name } : presetModelCandidate(preset, agent, m, modelRegistry,
            runtimeRoute,
            route, preservePresetOwnership || (!!hasInterfaceProfiles && !!modelsUrl && sharedProtocolUrls.has(modelsUrl)));
          if (!candidate && !existing?.agents.includes(agent)) continue;
          if (existing) {
            const mergedAgents =
              candidate && !existing.agents.includes(agent)
                ? [...existing.agents, agent]
                : existing.agents;
            const backfillWindow =
              existing.contextWindows?.[agent] === undefined && m.contextWindow !== undefined;
            const presetOwnsModel =
              preset.runtimes[agent]?.models.some((model) => model.id === m.id) === true;
            const discoveryKey = `${agent}\u0000${m.id}`;
            const configuredRoute = detected?.config.runtimes[agent]?.models.find(model => model.id === m.id)?.route;
            const updateRouting = !!candidate && !presetOwnsModel && !configuredRoute
              && !confirmedRoutes.has(discoveryKey)
              && (!route || !defaultDiscoveredModels.has(discoveryKey));
            if (updateRouting) confirmedRoutes.add(discoveryKey);
            if (
              mergedAgents !== existing.agents ||
              backfillWindow ||
              updateRouting ||
              existing.name !== m.name ||
              m.discoveredSource || m.discoverySnapshotId || m.opaqueModelId ||
              existing.discoveredSources?.[agent] || existing.discoverySnapshotIds?.[agent] ||
              m.discoveredCost || existing.discoveredCosts?.[agent] ||
              m.discoveredMetadata || existing.speechReference || existing.realtimeReference
            ) {
              const nextDiscoveredCosts = { ...existing.discoveredCosts };
              if (m.discoveredCost) nextDiscoveredCosts[agent] = m.discoveredCost;
              else delete nextDiscoveredCosts[agent];
              const hasDiscoveredCosts = Object.keys(nextDiscoveredCosts).length > 0;
              next.set(m.id, {
                ...existing,
                speechReference: false,
                realtimeReference: false,
                ...((existing.speechReference && m.discoveredMetadata?.mode && m.discoveredMetadata.mode !== 'audio_speech') ||
                (existing.realtimeReference && m.discoveredMetadata?.mode && m.discoveredMetadata.mode !== 'realtime')
                  ? { checked: false, recommended: false } : {}),
                name: m.name,
                discoveredSources: { ...existing.discoveredSources, [agent]: m.discoveredSource },
                discoverySnapshotIds: { ...existing.discoverySnapshotIds, [agent]: m.discoverySnapshotId },
                opaqueModelIds: { ...existing.opaqueModelIds, [agent]: m.opaqueModelId || existing.opaqueModelIds?.[agent] },
                discoveredCosts: hasDiscoveredCosts ? nextDiscoveredCosts : undefined,
                agents: mergedAgents,
                discoveredMetadata: {
                  ...existing.discoveredMetadata,
                  [agent]: m.discoveredMetadata ?? {
                    name: m.name,
                    ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
                  },
                },
                ...(backfillWindow
                  ? { contextWindows: { ...existing.contextWindows, [agent]: m.contextWindow } }
                  : {}),
                ...(updateRouting ? {
                  routes: { ...existing.routes, [agent]: candidate?.route },
                  interfaceIds: { ...existing.interfaceIds, [agent]: candidate?.interfaceId },
                } : {}),
              });
            }
          } else {
            confirmedRoutes.add(`${agent}\u0000${m.id}`);
            next.set(m.id, {
              name: m.name,
              discoveredSources: { [agent]: m.discoveredSource },
              discoverySnapshotIds: { [agent]: m.discoverySnapshotId },
              opaqueModelIds: { [agent]: m.opaqueModelId },
              ...(m.discoveredCost ? { discoveredCosts: { [agent]: m.discoveredCost } } : {}),
              checked: false,
              recommended: false,
              agents: [agent],
              discoveredMetadata: {
                [agent]: m.discoveredMetadata ?? {
                  name: m.name,
                  ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
                },
              },
              ...(m.contextWindow !== undefined
                ? { contextWindows: { [agent]: m.contextWindow } }
                : {}),
              ...(candidate?.route ? { routes: { [agent]: candidate.route } } : {}),
              ...(candidate?.interfaceId ? { interfaceIds: { [agent]: candidate.interfaceId } } : {}),
            });
          }
        }
      }
      const hasLiveRealtime = results.some(
        (result) => result.ok && result.models.some((m) => isRealtimeModel(m, modelRegistry)),
      );
      if (hasLiveRealtime) {
        for (const [id, entry] of next) {
          if (entry.realtimeReference) next.delete(id);
        }
      }
      return next;
    });
    setFetchState({
      status: 'done',
      failed: !results.some((r) => r.ok),
      empty: !results.some((r) => r.models.length > 0),
    });
  }, [sel, apiKey, presetBaseUrls, detected, entry, modelRegistry, presetsLoadState]);

  const addManualModel = useCallback(
    (agent: AgentKind) => {
      if (!sel || sel.kind !== 'preset' || !sel.preset.runtimes[agent]) return;
      const id = manualModelIds[agent]?.trim() ?? '';
      if (!id) return;
      const acceptsContextWindow = manualModelAcceptsContextWindow(agent, id);
      const trimmedContext = acceptsContextWindow ? manualContextWindows[agent]?.trim() ?? '' : '';
      let parsedContextWindow: number | undefined;
      if (trimmedContext !== '') {
        const parsed = parseContextTokenInput(trimmedContext);
        if (
          parsed === null ||
          parsed < MIN_CONTEXT_WINDOW_BUDGET ||
          parsed > MAX_CONTEXT_WINDOW_BUDGET
        ) {
          setManualContextErrors((prev) => ({
            ...prev,
            [agent]: t('settings.providers.models.advanced.contextInvalid', {
              min: MIN_CONTEXT_WINDOW_BUDGET.toLocaleString(i18n.language),
              max: MAX_CONTEXT_WINDOW_BUDGET.toLocaleString(i18n.language),
            }),
          }));
          return;
        }
        parsedContextWindow = parsed;
      }
      setManualContextErrors((prev) => ({ ...prev, [agent]: '' }));
      setPicks((prev) => {
        const next = new Map(prev);
        const existing = next.get(id);
        const manualWindows = parsedContextWindow !== undefined
          ? { ...existing?.manualContextWindows, [agent]: parsedContextWindow }
          : existing?.manualContextWindows;
        next.set(
          id,
          existing
            ? {
                ...existing,
                checked: true,
                agents: existing.agents.includes(agent)
                  ? existing.agents
                  : [...existing.agents, agent],
                ...(manualWindows ? { manualContextWindows: manualWindows } : {}),
              }
            : {
                name: id,
                checked: true,
                recommended: false,
                agents: [agent],
                ...(manualWindows ? { manualContextWindows: manualWindows } : {}),
              },
        );
        return next;
      });
      setManualModelIds((prev) => ({ ...prev, [agent]: '' }));
      setManualContextWindows((prev) => ({ ...prev, [agent]: '' }));
    },
    [sel, manualModelIds, manualContextWindows, manualModelAcceptsContextWindow, t, i18n.language],
  );

  const handleSaveBuiltinApiKey = useCallback(async () => {
    if (savingRef.current || !sel || sel.kind !== 'builtinApiKey') return;
    const id = sel.provider.id;
    if (!isBuiltinApiKeyProviderId(id)) {
      toast.error(t('settings.providers.wizard.authorizeFailed', { name: sel.provider.name }));
      return;
    }
    const key = apiKey.trim();
    if (!key) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await api.builtinApiKeyStore(id, key);
      toast.success(t('settings.providers.wizard.authorizedToast', { name: sel.provider.name }));
      onDone(id);
    } catch (error) {
      if (!isCloudSetupUnknownError(error))
        toast.error(t('settings.providers.wizard.authorizeFailed', { name: sel.provider.name }));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [sel, apiKey, onDone, t]);

  const bindGeminiImages = sel?.kind === 'preset' && sel.preset.id === GEMINI_API_PRESET_ID && !detected && !(entry?.kind === 'preset' && entry.speechOnly);
  const handleFinish = useCallback(async () => {
    if (savingRef.current || !sel || sel.kind !== 'preset') return;
    const preset = sel.preset;
    const recommendationPreset = sel.recommendationPreset ?? preset;
    const recommendedModelIds = new Set(configuredPresetAgents(recommendationPreset).flatMap(agent =>
      recommendationPreset.runtimes[agent]!.models.filter(model => model.defaultEnabled !== false).map(model => model.id),
    ));
    const selected = [...picks.entries()]
      .filter(([, value]) => (!value.speechReference && !value.realtimeReference) || value.checked)
      .map(([id, v]) => ({
        id,
        checked: v.checked,
        useRecommendation: v.recommended && !v.explicitSelection && recommendedModelIds.has(id),
        name: v.name,
        agents: v.agents,
        contextWindows: v.contextWindows,
        manualContextWindows: v.manualContextWindows,
        discoveredMetadata: v.discoveredMetadata,
        discoveredCosts: v.discoveredCosts,
        discoveredSources: v.discoveredSources,
        discoverySnapshotIds: v.discoverySnapshotIds,
        opaqueModelIds: v.opaqueModelIds,
        routes: v.routes,
        interfaceIds: v.interfaceIds,
        manualSpeech: v.manualSpeech,
        realtime: v.realtime,
      }));
    if (!bindGeminiImages && !selected.some(model => model.checked)) {
      toast.error(t('settings.providers.wizard.noModelSelected'));
      return;
    }
    const oauthDraft = oauthDraftRef.current;
    oauthDraftRef.current = null;
    savingRef.current = true;
    setSaving(true);
    let attemptedCreateId: string | null = null;
    try {
      const existing = new Set(providers.map((p) => p.id));
      const savedCreate = pendingCreateRef.current;
      const reusedId = !oauthDraft && savedCreate && isDataOwnerGenerationCurrent(savedCreate.owner) && savedCreate.scope === setupSource?.scopeKey ? savedCreate.id : null;
      const id = bindGeminiImages ? reusedId ?? newGeminiConnectionId() : oauthDraft?.id ?? reusedId ?? (
        preset.id === 'lmstudio' && !detected
          ? MANAGED_LMSTUDIO_PROVIDER_ID
          : cloudScopedProviderId(uniqueCustomProviderId(
              name.trim() || presetDisplayName(preset, i18n.language),
              existing,
            ), setupSource?.scopeKey));
      if (!oauthDraft) attemptedCreateId = id;
      if (!detected && preset.id === 'lmstudio' && existing.has(MANAGED_LMSTUDIO_PROVIDER_ID)) {
        onDone(MANAGED_LMSTUDIO_PROVIDER_ID);
        return;
      }
      const runtimes: CustomProviderConfig['runtimes'] = { ...detected?.config.runtimes };
      const keys: RuntimeKeys = { ...detected?.keys };
      for (const agent of configuredPresetAgents(preset)) {
        const originalRuntime = preset.runtimes[agent];
        const rt = originalRuntime ? bindProviderPresetRuntime(originalRuntime, presetRuntimeBaseUrl(preset, agent, presetBaseUrls)) : undefined;
        if (!rt) continue;
        const agentModels = selected
          .filter((m) => m.agents.includes(agent))
          .map((m) => {
            const presetModel = rt.models.find((candidate) => candidate.id === m.id);
            const enabled = m.checked && (!m.useRecommendation || (
              recommendationPreset.runtimes[agent]?.models.some(
                (candidate) => candidate.id === m.id && candidate.defaultEnabled !== false,
              ) === true
            ));
            const discoveredMetadata = m.discoveredMetadata?.[agent] ?? {};
            const { defaultEnabled: _oldEnabled, discoveredCost: _oldCost, ...draftModel }: Partial<ProviderRuntimeModelConfig> =
              detected?.config.runtimes[agent]?.models.find(model => model.id === m.id) ?? {};
            return {
              ...draftModel,
              ...(!draftModel.interfaceId && !draftModel.api && !draftModel.piApi && !draftModel.route
                && m.interfaceIds?.[agent] ? { interfaceId: m.interfaceIds[agent] } : {}),
              id: m.id,
              name: m.name,
              ...(m.manualContextWindows?.[agent] !== undefined
                ? { contextWindow: m.manualContextWindows[agent] }
                : {}),
              ...(!enabled ? { defaultEnabled: false } : {}),
              discoveredMetadata,
              discoveredSource: m.discoveredSources?.[agent],
              discoverySnapshotId: m.discoverySnapshotIds?.[agent],
              opaqueModelId: m.opaqueModelIds?.[agent],
              ...(m.discoveredCosts?.[agent] ? { discoveredCost: m.discoveredCosts[agent] } : {}),
              ...(m.realtime ? { mode: 'realtime' as const, modalities: { input: ['audio', 'text'], output: ['audio', 'text'] } } : m.manualSpeech ? { mode: 'audio_speech' as const } : presetModel?.mode ? { mode: presetModel.mode } : {}),
              ...(presetModel?.modalities ? { modalities: { input: [...presetModel.modalities.input], output: [...presetModel.modalities.output] } } : {}),
              ...(presetModel?.officialDocs ? { officialDocs: presetModel.officialDocs } : {}),
              ...(!presetModel && m.routes?.[agent]
                ? { route: m.routes[agent] }
                : {}),
            };
          });
        if (agentModels.length === 0 && !bindGeminiImages) continue;
        runtimes[agent] = {
          ...presetConnectionRuntime(preset, agent, agentModels, rt.baseUrl),
          ...(detected?.config.runtimes[agent]?.imageApi ? { imageApi: detected.config.runtimes[agent]!.imageApi } : {}),
          ...(detected?.config.runtimes[agent]?.videoApi ? { videoApi: detected.config.runtimes[agent]!.videoApi } : {}),
          ...(rt.modelsUrl ? { modelsUrl: rt.modelsUrl } : {}),
        };
        if (detected) runtimes[agent]!.models = runtimes[agent]!.models.map(model => {
          const original = detected.config.runtimes[agent]?.models.find(m => m.id === model.id);
          if (!original) return model;
          const manualContextWindow = selected.find(candidate => candidate.id === model.id)
            ?.manualContextWindows?.[agent];
          const { defaultEnabled: _enabled, discoveredMetadata: _metadata, discoveredCost: _cost,
            discoveredSource: _source, discoverySnapshotId: _snapshot, opaqueModelId: _opaque, ...explicit } = original;
          const preserved = {
            ...model,
            ...explicit,
            ...(manualContextWindow !== undefined ? { contextWindow: manualContextWindow } : {}),
          };
          return rt.baseUrl === detected.preset.runtimes[agent]?.baseUrl ? preserved
            : modelsAfterProviderEndpointEdit([preserved], detected.config.runtimes[agent]?.baseUrl, rt.baseUrl)[0];
        });
        if (preset.authMethod !== 'none') {
          const k = apiKey.trim();
          if (k) keys[agent] = k;
        }
      }
      if (Object.keys(runtimes).length === 0) {
        toast.error(t('settings.providers.wizard.noModelSelected'));
        if (oauthDraft) oauthDraftRef.current = oauthDraft;
        return;
      }
      const config: CustomProviderConfig = {
        ...(oauthDraft ?? {}),
        id,
        name: name.trim() || presetDisplayName(preset, i18n.language),
        ...(preset.authMethod === 'none' ? { auth: { method: 'none' as const } } : {}),
        runtimes,
      };
      if (bindGeminiImages && !(reusedId !== null && existing.has(reusedId))) {
        const result = await api.createCustomProvider(config, keys, { bindGeminiImages: true });
        if (!result.ok) throw new Error('Gemini connection was not saved');
      } else {
        await (oauthDraft || (reusedId !== null && existing.has(reusedId))
          ? api.updateCustomProvider
          : api.createCustomProvider)(config, keys);
      }
      pendingCreateRef.current = null;
      toast.success(
        t('settings.providers.wizard.createdToast', {
          name: name.trim() || presetDisplayName(preset, i18n.language),
        }),
      );
      onDone(id);
    } catch (error) {
      if (oauthDraft) oauthDraftRef.current = oauthDraft;
      if (isCloudSetupUnknownError(error)) {
        if (attemptedCreateId) pendingCreateRef.current = { id: attemptedCreateId, owner: getDataOwnerGeneration(), scope: setupSource?.scopeKey };
      } else {
        toast.error(customProviderPartialSaveMessage(error, t) ?? t('settings.providers.wizard.createFailed'));
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [sel, picks, name, apiKey, presetBaseUrls, providers, onDone, t, i18n.language, detected, bindGeminiImages, setupSource?.scopeKey]);

  const totalSteps = sel == null || sel.kind === 'preset' || (sel.kind === 'oauth' && providerPresetOAuth(sel.provider.id)) ? 3 : 2;
  const stepLabels = [
    t('settings.providers.wizard.stepPick'),
    t('settings.providers.wizard.stepConnect'),
    ...(totalSteps === 3 ? [t('settings.providers.wizard.stepModels')] : []),
  ];

  const presetAgents = sel?.kind === 'preset' ? configuredPresetAgents(sel.preset) : [];
  const manualFallbackAcceptsContextWindow = (agent: AgentKind) => {
    const id = manualModelIds[agent]?.trim() ?? '';
    return id === '' || manualModelAcceptsContextWindow(agent, id);
  };
  const presetSingleAgentNote =
    sel?.kind === 'preset' && presetAgents.length === 1 && sel.preset.id !== 'elevenlabs-api'
      ? t('settings.providers.wizard.onlyAgentNote', { agent: AGENT_LABEL[presetAgents[0]] })
      : null;
  const oauthSingleAgentNote =
    sel?.kind === 'oauth' && sel.provider.agents.length === 1
      ? t('settings.providers.wizard.onlyAgentNote', {
          agent: AGENT_LABEL[sel.provider.agents[0]],
        })
      : null;

  const speechTarget = sel?.kind === 'preset' && !oauthDraftRef.current
    ? speechSetupTarget(Object.fromEntries(presetAgents.map(agent => [agent, {
        ...sel.preset.runtimes[agent]!, baseUrl: presetRuntimeBaseUrl(sel.preset, agent, presetBaseUrls),
      }]))) : undefined;
  const speechPicks = [...picks.entries()].filter(([id, value]) => value.manualSpeech || value.agents.some(agent =>
    isSpeechModel({ id, discoveredMetadata: value.discoveredMetadata?.[agent], mode: sel?.kind === 'preset' ? sel.preset.runtimes[agent]?.models.find(model => model.id === id)?.mode : undefined })));
  const speechIds = new Set(speechPicks.map(([id]) => id));
  const glmPreset = sel?.kind === 'preset' && sel.preset.id === 'zhipu-glm-cn';
  const realtimePicks = [...picks.entries()].filter(([id, value]) => glmPreset
    ? value.agents.some(agent => hasGlmFlashDiscovery({ id, name: value.name, discoveredMetadata: value.discoveredMetadata?.[agent] }))
    : value.realtime || value.agents.some(agent =>
      isRealtimeModel({ id, discoveredMetadata: value.discoveredMetadata?.[agent] }, modelRegistry)));
  const realtimeIds = new Set(realtimePicks.map(([id]) => id));
  const generalPicks = [...picks.entries()].filter(([id]) => !speechIds.has(id) && !realtimeIds.has(id));
  const specializedDefaults = (id: string, agent: AgentKind) => sel?.kind === 'preset'
    ? openAiSpecializedModelDefaults(id, detected?.config.runtimes[agent]?.models.find(m => m.id === id)?.route?.baseUrl
      ?? picks.get(id)?.routes?.[agent]?.baseUrl ?? presetRuntimeBaseUrl(sel.preset, agent, presetBaseUrls))
    : undefined;
  const pickSections = [
    { mode: 'audio_transcription', heading: 'newChat.modelSelector.category.stt', rows: [] as typeof generalPicks },
    { mode: 'realtime', heading: 'newChat.modelSelector.category.realtime', rows: [] as typeof generalPicks },
    { mode: undefined, heading: 'settings.providers.speechSetup.otherModels', rows: [] as typeof generalPicks },
  ];
  for (const pick of generalPicks) {
    const value = pick[1];
    const section = pickSections.find(({ mode }) => mode && value.agents.some(agent =>
      (value.discoveredMetadata?.[agent]?.mode ?? specializedDefaults(pick[0], agent)?.mode) === mode));
    (section ?? pickSections[2]!).rows.push(pick);
  }
  const visibleSections = pickSections.filter(section => section.rows.length > 0);
  const setAllGeneralPicks = (rows: typeof generalPicks, checked: boolean) => setPicks(previous => {
    const next = new Map(previous);
    for (const [id] of rows) {
      const value = next.get(id);
      if (value && (value.checked !== checked || checked)) next.set(id, { ...value, checked, explicitSelection: true });
    }
    return next;
  });
  const togglePick = (id: string) => setPicks(previous => {
    const next = new Map(previous); const value = next.get(id);
    if (value) next.set(id, { ...value, checked: !value.checked, explicitSelection: true });
    return next;
  });
  const checkedCount = [...picks.values()].filter((v) => v.checked).length;
  const presetHasRecommendedModels =
    sel?.kind === 'preset' &&
    presetAgents.some((agent) => (sel.preset.runtimes[agent]?.models.length ?? 0) > 0);
  const showManualModelFallback =
    sel?.kind === 'preset' &&
    fetchState.status === 'done' &&
    (fetchState.failed || fetchState.empty) &&
    !presetHasRecommendedModels &&
    !(entry?.kind === 'preset' && entry.speechOnly) &&
    speechTarget?.service !== 'elevenlabs';
  const presetNeedsApiKey = sel?.kind === 'preset' && sel.preset.authMethod !== 'none';
  const presetBaseUrlsValid =
    sel?.kind === 'preset' &&
    presetAgents.every((agent) => {
      const runtime = sel.preset.runtimes[agent];
      if (!runtime) return false;
      const value = presetRuntimeBaseUrl(sel.preset, agent, presetBaseUrls);
      if (sel.preset.authMethod === 'none') {
        return (
          isLoopbackProviderUrl(value) &&
          (!runtime.modelsUrl?.trim() || isLoopbackProviderUrl(runtime.modelsUrl.trim()))
        );
      }
      return !runtime.baseUrlEditable || isValidEditablePresetBaseUrl(value, runtime.baseUrl);
    });
  const presetCanContinue =
    sel?.kind === 'preset' &&
    presetsLoadState !== 'loading' &&
    presetBaseUrlsValid &&
    (!presetNeedsApiKey || apiKey.trim().length > 0 || (detected?.catalog?.ok === true && apiKey === detected.apiKey
      && presetRuntimeBaseUrl(sel.preset, detected.agent, presetBaseUrls) === detected.preset.runtimes[detected.agent]?.baseUrl));

  const searchTargetFocused = useRef(false);
  useEffect(() => {
    if (!onEntryUnavailable || step !== 2 || searchTargetFocused.current) return;
    const frame = requestAnimationFrame(() => {
      const target = panelRef.current?.querySelector<HTMLElement>('input:not([disabled]), button:not([disabled])');
      if (target) { target.focus(); searchTargetFocused.current = true; }
    });
    return () => cancelAnimationFrame(frame);
  }, [onEntryUnavailable, step]);

  const wizardTitle = sel
              ? t('settings.providers.wizard.titleWith', {
                  name:
                    sel.kind === 'preset'
                      ? presetDisplayName(sel.preset, i18n.language)
                      : sel.kind === 'ollama-onboarding'
                        ? t('settings.providers.local.title')
                        : sel.kind === 'google-gemini-subscription'
                          ? GOOGLE_GEMINI_SUBSCRIPTION_NAME
                          : sel.provider.name,
                })
              : t('settings.providers.wizard.title');

  return (
    <Dialog.Root open={dialog.open} onOpenChange={(open) => { if (!open) handleClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE} />
      <Dialog.Content
        ref={panelRef}
        aria-describedby={undefined}
        onPointerDownOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          dialog.onOpenAutoFocus();
          event.preventDefault();
          const input = panelRef.current?.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled])');
          (input ?? panelRef.current?.querySelector<HTMLElement>('button:not([disabled])'))?.focus();
        }}
        onCloseAutoFocus={dialog.onCloseAutoFocus}
        onEscapeKeyDown={(event) => {
          if (savingRef.current || event.isComposing || event.keyCode === 229) event.preventDefault();
        }}
        style={WINDOW_NO_DRAG_STYLE}
        className="modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[min(640px,85vh)] w-[min(600px,calc(100vw-32px))] flex-col overflow-hidden outline-none"
      >
        {activePluginStep ? (
          <OfficialModelPluginStep item={activePluginStep.item} owner={activePluginStep.owner}
            onBack={() => setPluginStep(undefined)} onDone={(providerId) => onDone(providerId)} />
        ) : <>
        <div className="flex items-center justify-between gap-4 px-4 pb-3 pt-4">
          <Dialog.Title asChild><h3
            className="min-w-0 break-words text-16 font-medium"
            title={wizardTitle}
            style={{ color: 'var(--settings-section-title)' }}
          >
            {wizardTitle}
          </h3></Dialog.Title>
          {step === 1 ? (
            <button data-settings-search-action="Open the custom provider connection form"
              type="button"
              disabled={saving}
              onClick={() => { if (!savingRef.current) onOpenCustomForm(); }}
              className="min-h-6 shrink-0 rounded-full py-1 text-11 font-medium text-[var(--accent-emphasis)] underline underline-offset-4 transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              {t('settings.providers.wizard.customAction')}
            </button>
          ) : (
          <div className="flex shrink-0 items-center gap-4">
            {stepLabels.map((label, i) => {
              const n = i + 1;
              const isCur = n === step || (n === totalSteps && step > totalSteps);
              const isDone = n < step;
              return (
                <span
                  key={label}
                  className="flex items-center gap-1.5 text-12"
                  style={{
                    color: isCur ? 'var(--settings-section-title)' : 'var(--text-tertiary)',
                  }}
                >
                  <span
                    className="flex h-[18px] w-[18px] items-center justify-center rounded-full border text-10 font-medium"
                    style={
                      isCur
                        ? {
                            backgroundColor: 'var(--accent-cta-bg)',
                            color: 'var(--surface-on-card)',
                            borderColor: 'var(--accent-cta-bg)',
                          }
                        : isDone
                          ? {
                              backgroundColor: 'var(--surface-chip)',
                              borderColor: 'var(--surface-chip)',
                              color: 'var(--text-secondary)',
                            }
                          : { borderColor: 'var(--border-default)' }
                    }
                  >
                    {isDone ? <Check size={10} /> : n}
                  </span>
                  <span className={cn(isCur && 'font-medium')}>{label}</span>
                </span>
              );
            })}
          </div>
          )}
        </div>

        <div
          className={cn(
            'min-h-[320px] flex-1',
            step === 1
              ? 'flex min-h-0 flex-col overflow-hidden'
              : 'overflow-y-auto border-y px-4 py-4',
          )}
          style={{ borderColor: 'var(--border-default)' }}
        >
          {step === 1 && (
            <>
              <div className="px-4 pb-3 pt-1">
                <SearchInput
                  value={query}
                  onChange={setQuery}
                  ariaLabel={t('settings.providers.wizard.searchPlaceholder')}
                  placeholder={t('settings.providers.wizard.searchPlaceholder')}
                />
              </div>

              <div
                className="min-h-0 flex-1 overflow-y-auto border-y px-2 pb-2"
                style={{ borderColor: 'var(--border-default)' }}
              >
                {!q && recommendations.length > 0 && (
                  <>
                    <GroupLabel>{t('settings.providers.wizard.groupRecommend')}</GroupLabel>
                    {recommendations.map((item) => {
                      if (item.kind === 'ollama') {
                        return (
                          <ProviderRow
                            key="ollama"
                            icon={cardIcon({ providerId: 'ollama', name: 'Ollama' })}
                            name={t('settings.providers.local.title')}
                            meta={t(`settings.providers.wizard.recommendReason.${item.reason}`)}
                            beta
                            onClick={() => void connectOllama()}
                          />
                        );
                      }
                      const provider = oauthChoices.find((choice) => choice.id === item.providerId);
                      if (!provider) return null;
                      const reasonMeta =
                        item.reason === 'subscription'
                          ? t('settings.providers.wizard.recommendReason.subscription')
                          : t(
                              item.reason === 'cli-logged-in'
                                ? 'settings.providers.detect.hintLoggedIn'
                                : 'settings.providers.detect.hintInstalled',
                              { cli: localCliDisplayName(item.cli) },
                            );
                      return (
                        <ProviderRow
                          key={provider.id}
                          icon={cardIcon({
                            providerId: provider.id,
                            name: provider.name,
                          })}
                          name={provider.name}
                          meta={reasonMeta}
                          onClick={() => pickOauth(provider)}
                        />
                      );
                    })}
                  </>
                )}
                {!q && detectedLocalPresets.length > 0 && (
                  <>
                    <GroupLabel>{t('settings.providers.wizard.groupDetectedLocal')}</GroupLabel>
                    {detectedLocalPresets.map((p) => (
                      <ProviderRow
                        key={p.id}
                        icon={cardIcon({
                          providerId: p.id,
                          name: presetDisplayName(p, i18n.language),
                        })}
                        name={presetDisplayName(p, i18n.language)}
                        meta={t('settings.providers.wizard.metaLocalConnect')}
                        beta={isLocalRuntimeBetaProviderId(p.id)}
                        onClick={() => pickPreset(p)}
                      />
                    ))}
                  </>
                )}
                {(listedOauth.length > 0 || showGoogleGeminiSubscription) && (
                  <>
                    <GroupLabel>{t('settings.providers.wizard.groupSubscription')}</GroupLabel>
                    {listedOauth.map((p) => (
                      <ProviderRow
                        key={p.id}
                        icon={cardIcon({ providerId: p.id, name: p.name })}
                        name={p.name}
                        meta={t(`settings.providers.${builtinChoiceMeta(p, !!OFFICIAL_API_PRESETS[p.id])}`)}
                        onClick={() => pickOauth(p)}
                      />
                    ))}
                    {showGoogleGeminiSubscription && (
                      <ProviderRow
                        key="google-gemini-subscription"
                        icon={cardIcon({ providerId: GEMINI_API_PRESET_ID, name: GOOGLE_GEMINI_SUBSCRIPTION_NAME })}
                        name={GOOGLE_GEMINI_SUBSCRIPTION_NAME}
                        meta={t(
                          presets.some((preset) => preset.id === GEMINI_API_PRESET_ID)
                            ? 'settings.providers.wizard.metaOAuthOrApi'
                            : 'settings.providers.wizard.metaOAuth',
                        )}
                        onClick={() => pickGoogleGeminiSubscription('antigravity')}
                      />
                    )}
                  </>
                )}

                {(filteredPresets.length > 0 ||
                  builtinApiKeyChoices.length > 0 ||
                  showOllamaInList || showLlamaCppInList) && (
                  <>
                    <GroupLabel>{t('settings.providers.wizard.groupApiKey')}</GroupLabel>
                    {showOllamaInList && (
                      <ProviderRow
                        icon={cardIcon({ providerId: 'ollama', name: 'Ollama' })}
                        name={t('settings.providers.local.title')}
                        meta={t('settings.providers.local.subtitle')}
                        beta
                        onClick={() => void connectOllama()}
                      />
                    )}
                {showLlamaCppInList && (
                  <ProviderRow
                    icon={cardIcon({ providerId: 'llamacpp', name: 'llama.cpp' })}
                    name={t('settings.providers.llamacpp.title')}
                    meta={t('settings.providers.llamacpp.subtitle')}
                    beta
                    busy={saving}
                    onClick={() => void connectLlamaCpp()}
                  />
                )}
                    {builtinApiKeyChoices
                      .filter((p) => !q || p.name.toLowerCase().includes(q))
                      .map((p) => (
                        <ProviderRow
                          key={p.id}
                          icon={cardIcon({ providerId: p.id, name: p.name })}
                          name={p.name}
                          meta={t('settings.providers.wizard.metaApiKey')}
                          onClick={() => pickBuiltinApiKey(p)}
                        />
                      ))}
                    {filteredPresets.map((p) => {
                      const meta = presetChoiceMeta(p);
                      return (
                        <ProviderRow
                          key={p.id}
                          icon={cardIcon({
                            providerId: p.id,
                            name: presetDisplayName(p, i18n.language),
                          })}
                          name={presetDisplayName(p, i18n.language)}
                          meta={t(`settings.providers.${meta.metaKey}`, meta.metaValues)}
                          beta={isLocalRuntimeBetaProviderId(p.id)}
                          onClick={() => pickPreset(p)}
                        />
                      );
                    })}
                  </>
                )}
                {showOfficialModelPlugins && (matchingPlugins.length > 0 || officialPlugins.failed || officialPlugins.hasMore || officialPlugins.loading) && (
                  <>
                    <GroupLabel>{t('settings.providers.wizard.officialModelPlugins')}</GroupLabel>
                    {matchingPlugins.map(item => (
                      <ProviderRow
                        key={item.pluginId}
                        icon={isAntigravityPluginId(item.ghostId) || isAntigravityPluginName(item.name)
                          ? <PluginEngineIcon size={15} iconDataUrl={ANTIGRAVITY_MARK_DATA_URL} />
                          : cardIcon({ name: item.name })}
                        name={item.name}
                        meta={t('settings.providers.wizard.configurePlugin')}
                        onClick={() => setPluginStep({ item, owner: getDataOwnerGeneration() })}
                      />
                    ))}
                  </>
                )}
                {officialPlugins.loading && <p role="status" className="px-3 py-2 text-13 text-[var(--text-secondary)]">{t('settings.providers.wizard.pluginLoading')}</p>}
                {officialPlugins.hasMore && (
                  <Button variant="secondary" data-settings-search-action="Load the next page of official model plugins" onClick={officialPlugins.loadMore}>
                    {t('settings.ghosts.contribution.loadMore')}
                  </Button>
                )}
                {officialPlugins.failed && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2">
                    <span role="status">{t('settings.ghosts.market.unavailable')}</span>
                    <Button variant="secondary" data-settings-search-action="Retry loading the official model plugin catalog" onClick={officialPlugins.retry}>
                      {t('settings.providers.wizard.retryPlugin')}
                    </Button>
                  </div>
                )}
                {listedLocalPresets.length > 0 && (
                  <>
                    <GroupLabel>{t('settings.providers.wizard.moreLocal')}</GroupLabel>
                    {listedLocalPresets.map((p) => {
                      const meta = presetChoiceMeta(p);
                      return (
                        <ProviderRow
                          key={p.id}
                          icon={cardIcon({
                            providerId: p.id,
                            name: presetDisplayName(p, i18n.language),
                          })}
                          name={presetDisplayName(p, i18n.language)}
                          meta={t(`settings.providers.${meta.metaKey}`, meta.metaValues)}
                          beta={isLocalRuntimeBetaProviderId(p.id)}
                          onClick={() => pickPreset(p)}
                        />
                      );
                    })}
                  </>
                )}
              </div>

            </>
          )}

          {step === 2 && sel?.kind === 'ollama-onboarding' && (
            <div className="flex flex-col gap-4">
              <span
                className="text-14 font-medium"
                style={{ color: 'var(--settings-section-title)' }}
              >
                {t('settings.providers.local.onboardingTitle')}
              </span>
              <LocalOllamaInstall canInstall={ollamaCanInstall} onReady={() => connectOllama()} />
            </div>
          )}
          {step === 2 && sel?.kind === 'google-gemini-subscription' && (
            <GoogleGeminiSubscriptionStep
              owner={sel.owner}
              knownPlugin={sel.knownPlugin}
              initialMode={sel.initialMode}
              onUseApiKey={
                presets.some((preset) => preset.id === GEMINI_API_PRESET_ID)
                  ? () => {
                      const geminiPreset = presets.find((preset) => preset.id === GEMINI_API_PRESET_ID);
                      if (geminiPreset) pickPreset(geminiPreset, true, true);
                    }
                  : undefined
              }
              onOpenPluginPage={onOpenPluginPage}
              onDone={(providerId) => onDone(providerId)}
            />
          )}
          {step === 2 && sel?.kind === 'oauth' && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-3">
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                  style={{
                    backgroundColor: 'var(--settings-integration-avatar-bg)',
                    border: '1px solid var(--settings-integration-avatar-border)',
                    color: 'var(--settings-integration-avatar-icon)',
                  }}
                >
                  {cardIcon({ providerId: sel.provider.id, name: sel.provider.name })}
                </span>
                <div className="flex min-w-0 flex-col">
                  <span
                    className="text-14 font-medium"
                    style={{ color: 'var(--settings-section-title)' }}
                  >
                    {sel.provider.name}
                  </span>
                  <span className="text-12" style={{ color: 'var(--text-tertiary)' }}>
                    {t(
                      sel.provider.auth.oauth?.flow === 'device-code'
                        ? 'settings.providers.wizard.deviceOAuthDesc'
                        : 'settings.providers.wizard.oauthDesc',
                    )}
                  </span>
                </div>
              </div>
              {copilotSetup && (
                <div className="flex flex-col gap-2">
                  <SegmentedControl
                    data-settings-search-action="Choose whether GitHub Copilot signs in on GitHub.com or a company GitHub Enterprise"
                    aria-label={t('settings.providers.wizard.copilot.hostLabel')}
                    value={copilotHost}
                    onValueChange={setCopilotHost}
                    disabled={loggingIn}
                    options={[
                      { value: 'github', label: 'GitHub.com' },
                      { value: 'enterprise', label: 'GitHub Enterprise' },
                    ]}
                  />
                  {copilotHost === 'enterprise' && (
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor={copilotDomainFieldId} className="text-12 font-medium" style={{ color: 'var(--text-secondary)' }}>
                        {t('settings.providers.wizard.copilot.enterpriseDomain')}
                      </label>
                      <SettingsTextInput
                        data-settings-search-action="Enter the company GitHub Enterprise domain for GitHub Copilot sign-in"
                        id={copilotDomainFieldId}
                        aria-describedby={`${copilotDomainFieldId}-note`}
                        value={copilotEnterpriseInput}
                        onChange={setCopilotEnterpriseInput}
                        placeholder="company.ghe.com"
                        size="md"
                        mono
                        disabled={loggingIn}
                        error={!!copilotEnterpriseInput.trim() && !copilotEnterpriseDomain}
                      />
                      <span id={`${copilotDomainFieldId}-note`} className="text-12" style={{ color: copilotEnterpriseInput.trim() && !copilotEnterpriseDomain ? 'var(--error-fg)' : 'var(--text-tertiary)' }}>
                        {copilotEnterpriseInput.trim() && !copilotEnterpriseDomain
                          ? t('settings.providers.wizard.copilot.enterpriseDomainInvalid')
                          : t('settings.providers.wizard.copilot.enterpriseDomainHint')}
                      </span>
                    </div>
                  )}
                </div>
              )}
              {isSubscriptionProvider(sel.provider.id) && !setupSource && (
                <SubscriptionSignInChoices key={sel.provider.id} providerId={sel.provider.id}
                  busy={loggingIn} onConnect={target => void connectSubscription(target)} onCancel={cancelAuthorize} />
              )}
              <div className={cn('flex flex-wrap items-center gap-2', isSubscriptionProvider(sel.provider.id) && !setupSource && 'border-t border-[var(--border-default)] pt-4')}>
                {(!isSubscriptionProvider(sel.provider.id) || setupSource) && (loggingIn ? (
                  <Button variant="secondary" size="lg" type="button" onClick={cancelAuthorize}>
                    <Spinner size={13} />
                    {t('settings.providers.button.cancel')}
                  </Button>
                ) : (
                  <>
                    {setupSource?.localAccountLogin && isSubscriptionProvider(sel.provider.id) && (
                      <Button data-settings-search-action="Sign in with the setup target's own Claude Code or Codex account"
                        variant="secondary" size="lg" type="button" onClick={() => void connectSubscription({ target: 'default' })}>
                        {t(
                          sel.provider.id === 'anthropic'
                            ? 'settings.providers.localAccount.useClaude'
                            : 'settings.providers.openai.useLocalAccount',
                        )}
                      </Button>
                    )}
                    {!setupSource && sel.provider.id === PI_GOOGLE_AI_ULTRA_PROVIDER
                      && cliDetections.some(item => item.cli === 'pi-cli' && item.providerId === sel.provider.id && item.loggedIn) && (
                        <Button data-settings-search-action="Import the local Pi Google AI Ultra login into the provider draft"
                          variant="secondary" size="lg" type="button" onClick={() => void handleAuthorize('local')}>
                          {t('settings.providers.localAccount.usePi')}
                        </Button>
                      )}
                    {sel.provider.id !== 'anthropic' && (
                      <Button data-settings-search-action="Start signing in to the provider draft in this wizard"
                        variant="secondary" size="lg" type="button" disabled={copilotEnterpriseMissing} onClick={() => void handleAuthorize()}>
                        {t(
                          ['openai', 'xai'].includes(sel.provider.id)
                              ? 'settings.providers.openai.addIndependentAccount'
                              : sel.provider.auth.oauth?.flow === 'device-code'
                                ? 'settings.providers.wizard.authorizeWithDeviceCode'
                                : 'settings.providers.button.authorize',
                        )}
                      </Button>
                    )}
                    {sel.provider.id === 'xai' && (
                      <Button variant="secondary" size="lg" type="button" onClick={() => void handleAuthorize('device')}>
                        {t('settings.connections.xai.deviceLogin')}
                      </Button>
                    )}
                  </>
                ))}
                {(OFFICIAL_API_PRESETS[sel.provider.id] ?? presets.find(p => p.id === sel.provider.id)) && (
                  <Button
                    variant="secondary"
                    size="lg"
                    type="button"
                    onClick={() =>
                      pickPreset(
                        (OFFICIAL_API_PRESETS[sel.provider.id] ?? presets.find((p) => p.id === sel.provider.id))!,
                        true,
                      )
                    }
                    disabled={loggingIn}
                  >
                    {t('settings.providers.wizard.useApiKey')}
                  </Button>
                )}
              </div>
              {(genericDeviceFlow || xaiDeviceLogin) && loggingIn && (
                <OAuthDeviceCodeCard deviceCode={genericDeviceCode} />
              )}
              {loggingIn && browserUrl && <OAuthBrowserLink url={browserUrl} />}
              {loggingIn && setupSource?.loginPrompt}
              {oauthSingleAgentNote && <InfoLine text={oauthSingleAgentNote} />}
            </div>
          )}

          {step === 2 && sel?.kind === 'builtinApiKey' && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-3">
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                  style={{
                    backgroundColor: 'var(--settings-integration-avatar-bg)',
                    border: '1px solid var(--settings-integration-avatar-border)',
                    color: 'var(--settings-integration-avatar-icon)',
                  }}
                >
                  {cardIcon({ providerId: sel.provider.id, name: sel.provider.name })}
                </span>
                <div className="flex min-w-0 flex-col">
                  <span
                    className="text-14 font-semibold"
                    style={{ color: 'var(--settings-section-title)' }}
                  >
                    {sel.provider.name}
                  </span>
                  <span className="text-12" style={{ color: 'var(--text-tertiary)' }}>
                    {t('settings.providers.wizard.builtinApiKey.subtitle')}
                  </span>
                </div>
              </div>
              <InfoLine text={t('settings.providers.wizard.builtinApiKey.note')} />
              <div className="flex flex-col gap-1.5">
                <label className="text-12 font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {t('settings.providers.custom.fields.apiKey')}
                </label>
                <SettingsTextInput
                  data-settings-search-action="Enter the API key of the built-in provider draft in this wizard"
                  value={apiKey}
                  onChange={setApiKey}
                  size="md"
                  mono
                  secret
                />
              </div>
            </div>
          )}

          {step === 2 && sel?.kind === 'preset' && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label className="text-12 font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {t('settings.providers.wizard.nameLabel')}
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="h-9 rounded-full border px-4 text-13 outline-none focus:ring-2 focus:ring-[var(--focus-ring)]"
                  style={{
                    borderColor: 'var(--border-default)',
                    backgroundColor: 'var(--surface-elevated)',
                    color: 'var(--settings-section-title)',
                  }}
                />
              </div>
              {sel.preset.id === GEMINI_API_PRESET_ID ? (
                <GoogleGeminiApiPlanHintCard
                  onSwitchToAntigravity={
                    supportsGoogleGeminiSubscription
                      ? () => pickGoogleGeminiSubscription('antigravity')
                      : undefined
                  }
                />
              ) : (
                providerSetupLink(sel.preset) && (
                  <a
                    href={providerSetupLink(sel.preset)!.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-12 underline-offset-2 hover:underline"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t(`settings.providers.wizard.setupLink.${providerSetupLink(sel.preset)!.kind}`)}
                  </a>
                )
              )}
              {presetNeedsApiKey ? (
                <div className="flex flex-col gap-1.5">
                  <label className="text-12 font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('settings.providers.custom.fields.apiKey')}
                  </label>
                  <SettingsTextInput
                    data-settings-search-action="Enter the API key of the preset provider draft in this wizard"
                    value={apiKey}
                    onChange={setApiKey}
                    placeholder={
                      isMimoTokenPlanPreset(sel.preset)
                        ? 'tp-…'
                        : sel.preset.id === GEMINI_API_PRESET_ID
                          ? 'AIza…'
                          : 'sk-…'
                    }
                    size="md"
                    mono
                    secret
                  />
                  {bindGeminiImages && <InfoLine text={t('settings.providers.wizard.geminiImageKeyNote')} />}
                  {isMimoTokenPlanPreset(sel.preset) && (
                    <InfoLine text={t('settings.providers.wizard.mimoTokenPlanNote')} />
                  )}
                </div>
              ) : (
                <InfoLine text={t('settings.providers.wizard.noAuthNote')} />
              )}
              <div className="flex flex-col gap-2">
                {presetAgents.map((agent) => {
                  const rt = sel.preset.runtimes[agent];
                  if (rt?.baseUrlEditable) {
                    const value = presetRuntimeBaseUrl(sel.preset, agent, presetBaseUrls);
                    const valid = isValidEditablePresetBaseUrl(value.trim(), rt.baseUrl);
                    return (
                      <label key={agent} className="flex flex-col gap-1.5">
                        <span
                          className="text-12 font-medium"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {t('settings.providers.wizard.endpointLabel', {
                            agent: AGENT_LABEL[agent],
                          })}
                        </span>
                        <input
                          type="url"
                          value={value}
                          onChange={(event) =>
                            setPresetBaseUrls((prev) => ({
                              ...prev,
                              [agent]: event.target.value,
                            }))
                          }
                          aria-invalid={!valid}
                          className="h-9 rounded-full border px-4 font-mono text-12 outline-none focus:ring-2 focus:ring-[var(--focus-ring)]"
                          style={{
                            borderColor: valid ? 'var(--border-default)' : 'var(--error-border)',
                            backgroundColor: 'var(--surface-elevated)',
                            color: 'var(--settings-section-title)',
                          }}
                        />
                      </label>
                    );
                  }
                  return null;
                })}
              </div>
              {entry?.kind === 'preset' && entry.speechOnly && <InfoLine text={t('settings.providers.speechSetup.separateKey')} />}
              {presetSingleAgentNote && <InfoLine text={presetSingleAgentNote} />}

            </div>
          )}

          {step === 3 && sel?.kind === 'preset' && (
            <div className="flex flex-col gap-3">
              {fetchState.status === 'fetching' ? (
                <div
                  className="flex items-center justify-center gap-2 py-16 text-13"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <Spinner size={14} />
                  {t('settings.providers.wizard.fetching')}
                </div>
              ) : (
                <>
                  {fetchState.status === 'done' && fetchState.failed && (
                    <InfoLine text={t('settings.providers.wizard.fetchFailed')} />
                  )}
                  {(speechTarget || speechPicks.length > 0) && <SpeechModelChoices
                    choices={speechPicks.map(([id, value]) => {
                      const noticeKey = speechModelRetirementNoticeKey(id, speechTarget?.service);
                      return {
                        id,
                        ...value,
                        reference: value.speechReference,
                        manual: value.manualSpeech,
                        ...(noticeKey ? { notice: t(noticeKey) } : {}),
                      };
                    })}
                    onToggle={togglePick}
                    onAdd={id => {
                      const agent = speechTarget?.agent ?? speechPicks[0]?.[1].agents[0];
                      if (!agent) return;
                      setPicks(previous => {
                        if (previous.has(id) && !speechIds.has(id)) return previous;
                        const next = new Map(previous); const existing = next.get(id);
                        next.set(id, { ...existing, name: existing?.name ?? id, checked: true,
                          recommended: existing?.recommended ?? false, agents: existing?.agents ?? [agent],
                          speechReference: false, manualSpeech: true });
                        return next;
                      });
                    }} />}
                  {(speechTarget?.service === 'openai' || speechTarget?.service === 'bailian' || realtimePicks.length > 0) && <SpeechModelChoices
                    mode="realtime"
                    sessionConfirmed={glmPreset}
                    choices={realtimePicks.map(([id, value]) => ({ id, ...value, reference: value.realtimeReference, manual: value.realtime }))}
                    onToggle={togglePick}
                    onAdd={glmPreset ? undefined : id => {
                      const agent = speechTarget?.agent ?? realtimePicks[0]?.[1].agents[0];
                      if (!agent) return;
                      setPicks(previous => {
                        if (previous.has(id) && !realtimeIds.has(id)) return previous;
                        const next = new Map(previous), old = next.get(id);
                        next.set(id, { ...old, name: old?.name ?? id, checked: true, recommended: false,
                          agents: old?.agents ?? [agent], realtimeReference: false, realtime: true });
                        return next;
                      });
                    }} />}
                  {visibleSections.map(({ mode, heading, rows }) => (
                    <Fragment key={heading}>
                      {(mode || visibleSections.length > 1 || speechPicks.length > 0 || realtimePicks.length > 0) && (
                        <p className="text-13 font-medium text-[var(--text-primary)]">{t(heading)}</p>
                      )}
                    <div
                      className="flex flex-col overflow-hidden rounded-xl border"
                      style={{ borderColor: 'var(--border-default)' }}
                    >
                      <div className="flex items-center gap-3 px-3.5 py-2.5">
                        <Button data-settings-search-action="Select all ordinary models in the preset provider draft" variant="secondary" size="xs" tone="quiet" compact type="button" onClick={() => setAllGeneralPicks(rows, true)}>
                          {t('settings.providers.custom.fetch.selectAll')}
                        </Button>
                        <Button data-settings-search-action="Clear all ordinary model selections in the preset provider draft" variant="secondary" size="xs" tone="quiet" compact type="button" onClick={() => setAllGeneralPicks(rows, false)}>
                          {t('settings.providers.custom.fetch.clearAll')}
                        </Button>
                      </div>
                      {rows.map(([id, v]) => (
                        <label
                          key={id}
                          className="flex cursor-pointer items-center gap-2.5 border-t px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--settings-menu-bg-hover)]"
                          style={{ borderColor: 'var(--border-default)' }}
                        >
                          <Checkbox
                            data-settings-search-action="Choose whether this discovered model is added to the new provider"
                            checked={v.checked}
                            onChange={() => togglePick(id)}
                          />
                          <span
                            className="min-w-0 flex-1 truncate text-13"
                            style={{ color: 'var(--settings-section-title)' }}
                          >
                            {v.name}
                            {v.agents.every(agent => specializedDefaults(id, agent)?.mode === 'web_search') && (
                              <span className="block whitespace-normal text-12 text-[var(--text-secondary)]">
                                {t('settings.providers.models.advanced.searchModelUnavailable')}
                              </span>
                            )}
                          </span>
                          {presetAgents.length > 1 && v.agents.length === 1 && (
                            <span
                              className="shrink-0 text-12"
                              style={{ color: 'var(--text-tertiary)' }}
                            >
                              {t('settings.providers.models.capabilityNote', {
                                agent:
                                  AGENT_LABEL[
                                    v.agents[0] === 'claude-code' ? 'codex' : 'claude-code'
                                  ],
                              })}
                            </span>
                          )}
                          {v.recommended && (
                            <Badge>
                              {t('settings.providers.wizard.recommended')}
                            </Badge>
                          )}
                        </label>
                      ))}
                    </div>
                    </Fragment>
                  ))}
                  {showManualModelFallback && (
                    <div
                      className="flex flex-col gap-3 rounded-xl border p-3.5"
                      style={{ borderColor: 'var(--border-default)' }}
                    >
                      <InfoLine text={t('settings.providers.wizard.manualModelHint')} />
                      {presetAgents.some(manualFallbackAcceptsContextWindow) && (
                        <InfoLine text={t('settings.providers.connection.manualContextWindowUnverifiedHint')} />
                      )}
                      {presetAgents.map((agent) => {
                        const contextError = manualContextErrors[agent];
                        const contextInputId = `${manualContextFieldId}-${agent}`;
                        const showContextWindow = manualFallbackAcceptsContextWindow(agent);
                        return (
                        <div key={agent} className="flex flex-col gap-2">
                        <label className="flex flex-col gap-1.5">
                          <span
                            className="text-12 font-medium"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {t('settings.providers.wizard.manualModelLabel', {
                              agent: AGENT_LABEL[agent],
                            })}
                          </span>
                          <span className="flex items-center gap-2">
                            <input
                              type="text"
                              data-settings-search-action="Enter a model ID to add manually to the preset provider draft in this wizard"
                              value={manualModelIds[agent] ?? ''}
                              onChange={(event) =>
                                setManualModelIds((prev) => ({
                                  ...prev,
                                  [agent]: event.target.value,
                                }))
                              }
                              onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                                if (event.key !== 'Enter') return;
                                event.preventDefault();
                                addManualModel(agent);
                              }}
                              placeholder={t('settings.providers.wizard.manualModelPlaceholder')}
                              className="h-9 min-w-0 flex-1 rounded-full border px-4 font-mono text-12 outline-none focus:ring-2 focus:ring-[var(--focus-ring)]"
                              style={{
                                borderColor: 'var(--border-default)',
                                backgroundColor: 'var(--surface-elevated)',
                                color: 'var(--settings-section-title)',
                              }}
                            />
                            <Button
                              variant="secondary"
                              size="lg"
                              type="button"
                              onClick={() => addManualModel(agent)}
                              disabled={!manualModelIds[agent]?.trim()}
                              compact
                            >
                              {t('settings.providers.wizard.addManualModel')}
                            </Button>
                          </span>
                        </label>
                        {showContextWindow && (
                        <div className="flex flex-col gap-1.5">
                          <label
                            htmlFor={contextInputId}
                            className="text-12 font-medium"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {t('settings.providers.connection.manualContextWindow')}
                          </label>
                          <input
                            id={contextInputId}
                            type="text"
                            inputMode="text"
                            maxLength={32}
                            data-settings-search-action="Enter the optional context limit for a manually added wizard model"
                            aria-invalid={contextError ? true : undefined}
                            aria-describedby={`${contextInputId}-hint`}
                            value={manualContextWindows[agent] ?? ''}
                            onChange={(event) => {
                              const value = event.target.value;
                              setManualContextWindows((prev) => ({ ...prev, [agent]: value }));
                              if (manualContextErrors[agent]) {
                                setManualContextErrors((prev) => ({ ...prev, [agent]: '' }));
                              }
                            }}
                            onKeyDown={(event) => {
                              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                              if (event.key !== 'Enter') return;
                              event.preventDefault();
                              addManualModel(agent);
                            }}
                            className="h-9 min-w-0 rounded-full border px-4 text-12 outline-none focus:ring-2 focus:ring-[var(--focus-ring)]"
                            style={{
                              borderColor: contextError ? 'var(--error-fg)' : 'var(--border-default)',
                              backgroundColor: 'var(--surface-elevated)',
                              color: 'var(--settings-section-title)',
                            }}
                          />
                          <span
                            id={`${contextInputId}-hint`}
                            className="text-11 leading-snug"
                            style={{ color: 'var(--text-tertiary)' }}
                          >
                            {t('settings.providers.connection.manualContextWindowHint')}
                          </span>
                          {contextError && (
                            <span role="alert" className="text-11 leading-snug" style={{ color: 'var(--error-fg)' }}>
                              {contextError}
                            </span>
                          )}
                        </div>
                        )}
                        </div>
                        );
                      })}
                    </div>
                  )}
                  {(generalPicks.length > 0 || showManualModelFallback) && (
                    <p className="text-11 leading-snug" style={{ color: 'var(--text-tertiary)' }}>
                      {t('settings.providers.wizard.modelsHint')}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between px-4 pb-4 pt-2">
          <button
            type="button"
            data-settings-search-action="Return to the previous wizard step or custom provider form"
            onClick={() => {
              if (savingRef.current) return;
              if (step === 2 && detected && onReturnCustom && sel?.kind === 'preset') {
                fetchSeqRef.current += 1;
                const agent = detected.agent;
                const editedBase = presetRuntimeBaseUrl(sel.preset, agent, presetBaseUrls);
                const previous = detected.config.runtimes[agent]!;
                const baseUrl = editedBase === detected.preset.runtimes[agent]?.baseUrl ? previous.baseUrl : editedBase;
                const runtimes = { ...detected.config.runtimes };
                const keys = { ...detected.keys };
                for (const target of Object.keys(runtimes) as AgentKind[]) {
                  const original = runtimes[target]!;
                  const followsAddress = original.baseUrl === previous.baseUrl;
                  const bound = sel.preset.runtimes[target];
                  if (!bound) continue;
                  const targetInput = bound ? presetRuntimeBaseUrl(sel.preset, target, presetBaseUrls) : undefined;
                  const targetBase = targetInput && targetInput !== bound?.baseUrl ? targetInput
                    : followsAddress ? baseUrl : original.baseUrl;
                  const models = bound && picks.size ? [...picks]
                    .filter(([, model]) => model.checked && model.agents.includes(target))
                    .map(([id, model]) => {
                      const saved = original.models.find(row => row.id === id);
                      const { defaultEnabled: _oldEnabled, discoveredCost: _oldCost, ...selectedModel }: Partial<ProviderRuntimeModelConfig> = saved ?? {};
                      return { ...(!selectedModel.interfaceId && !selectedModel.api && !selectedModel.piApi && !selectedModel.route
                        && model.interfaceIds?.[target] ? { interfaceId: model.interfaceIds[target] } : {}),
                        ...selectedModel, id, name: model.name,
                        ...(model.manualContextWindows?.[target] !== undefined
                          ? { contextWindow: model.manualContextWindows[target] }
                          : {}),
                        discoveredMetadata: model.discoveredMetadata?.[target] ?? saved?.discoveredMetadata,
                        discoveredSource: model.discoveredSources?.[target],
                        discoverySnapshotId: model.discoverySnapshotIds?.[target],
                        opaqueModelId: model.opaqueModelIds?.[target] || saved?.opaqueModelId,
                        ...(model.discoveredCosts?.[target] ? { discoveredCost: model.discoveredCosts[target] } : {}),
                        ...(saved?.route ?? model.routes?.[target] ? { route: saved?.route ?? model.routes?.[target] } : {}),
                      };
                    }) : original.models;
                  runtimes[target] = { ...original, baseUrl: targetBase,
                    ...(models.some(model => model.interfaceId) ? { catalogPresetId: original.catalogPresetId ?? sel.preset.id } : {}),
                    models: modelsAfterProviderEndpointEdit(models, original.baseUrl, targetBase),
                  };
                  if (target === agent || keys[target] === detected.apiKey) keys[target] = apiKey;
                }
                onReturnCustom({ ...detected, apiKey,
                  catalog: apiKey === detected.apiKey && editedBase === detected.preset.runtimes[agent]?.baseUrl ? detected.catalog : undefined,
                  keys, config: { ...detected.config, name, runtimes } });
                return;
              }
              if (step === 3) {
                if (oauthDraftRef.current && sel?.kind === 'preset') {
                  pickPreset(presets.find(p => p.id === sel.preset.id) ?? sel.preset);
                } else setStep(2);
              }
              else if (step === 2 && sel?.kind === 'preset' && sel.fromGoogleSubscription && supportsGoogleGeminiSubscription) {
                pickGoogleGeminiSubscription('api-credits');
              }
              else if (step === 2 && sel?.kind === 'preset' && providerPresetOAuth(sel.preset.id)) {
                pickPreset(sel.preset);
              }
              else if (step === 2) {
                if (loggingIn) cancelAuthorize();
                fetchSeqRef.current += 1;
                setSel(null);
                setStep(1);
              }
            }}
            className={cn(
              'text-13 font-medium transition-opacity hover:opacity-80',
              step === 1 && 'invisible',
            )}
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('settings.providers.wizard.back')}
          </button>
          <div className="flex items-center gap-2.5">
            <Button variant="secondary" size="lg" type="button" onClick={handleClose} disabled={saving}>
              {t('settings.providers.wizard.cancel')}
            </Button>
            {sel?.kind === 'builtinApiKey' && step === 2 && (
              <Button
                variant="cta"
                size="lg"
                loading={saving}
                type="button"
                onClick={() => void handleSaveBuiltinApiKey()}
                disabled={saving || apiKey.trim().length === 0}
              >
                {t('settings.providers.wizard.finish')}
              </Button>
            )}
            {sel?.kind === 'preset' && step === 2 && (
              <Button
                variant="cta"
                size="lg"
                type="button"
                onClick={() => void startFetch()}
                disabled={!presetCanContinue}
              >
                {t('settings.providers.wizard.next')}
              </Button>
            )}
            {sel?.kind === 'preset' && step === 3 && (
              <Button
                variant="cta"
                size="lg"
                loading={saving}
                type="button"
                data-settings-search-action="Save the provider connection configured in this wizard"
                onClick={() => void handleFinish()}
                disabled={saving || fetchState.status === 'fetching' || (!bindGeminiImages && checkedCount === 0)}
              >
                {t('settings.providers.wizard.finish')}
              </Button>
            )}
          </div>
        </div>
        </>}
      </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
